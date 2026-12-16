/**
 * Extract & Absorb lifecycle for Multi-Repo Products (ADR 0085 §2.6).
 *
 * When existing registered Projects (which may already have live per-Project
 * Supervisors, pending `supervisorQueued` mailbox items, or `supervisor-handoff.md`
 * files) are grouped into a Product or added as a new Member:
 *   1. Enforces fail-closed busy check across all involved Supervisors.
 *   2. Extracts `<= 4096B` continuity handover from absorbed Supervisors
 *      (with deterministic `Substitute handover` fallback).
 *   3. Migrates pending `supervisorQueued` mail into
 *      `<productDir>/supervisor-mailbox.jsonl` (annotated with `fromProject`,
 *      deduplicated, and acked in member `mailbox.jsonl`).
 *   4. Migrates `supervisor`, `workspaceId`, `releasedSupervisors`, and
 *      `supervisor` lane overrides to `<productDir>/product.json` & `lanes.json`.
 *   5. Archives absorbed non-primary Supervisors without touching any member's
 *      Lead, Peers, worktrees/, or `ledger.jsonl`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FactoryError } from "./core/errors.ts";
import { readLedgerEvents } from "./core/ledger-read.ts";
import { projectLanesPath } from "./core/lanes.ts";
import {
  ackLeadMail,
  deliverLeadMail,
  enqueueLeadMail,
  readLeadMailbox,
  readMailboxEvents,
  requeueLeadMail,
  type LeadMailItem,
} from "./core/mailbox.ts";
import {
  productDir,
  productHandoffPath,
  productLanesPath,
  productMailboxPath,
  type ProductRegistration,
  type ReleasedSupervisorRecord,
} from "./core/products.ts";
import {
  projectNotebookPath,
  projectStateDir,
  readProjectRegistration,
  writeProjectRegistration,
} from "./core/project.ts";
import { atomicJson, readOptionalJson } from "./core/json-store.ts";
import { withProjectIngressLock } from "./core/project-ingress-lock.ts";
import { clearPluginArchiveMarker, clearRevivableSeat, markPluginArchiveMarker } from "./core/revivable-seats.ts";
import { stopAgentViaCli, type DaemonReply } from "./daemon-cli.ts";
import { capHandoffText, normalizeHandoffPaths, validHandoffText } from "./handoff-text.ts";
import { seatCandidates } from "./seats.ts";
import { buildSubstituteHandover, extractCleanTimelineText, readHandoverGit, readNotebook, renderOpenTaskEvidence } from "./substitute-handover.ts";
import { renderSupervisorHandoffExtractionPrompt, SUPERVISOR_HANDOFF_MAX_BYTES } from "./supervisor-handoff.ts";
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from "./surface-rpc.ts";
import { refetchTurnTimeline } from "./turn-timeline.ts";
import { foldTasks, renderLedgerLine } from "./view.ts";

export interface ExtractAndAbsorbInput {
  stateDir: string;
  home?: string;
  productSlug: string;
  primaryProject: string;
  /** Non-primary members whose Supervisors/mailboxes are being absorbed. */
  absorbedMembers: readonly string[];
  /** True during `createProduct` so Primary's own mail/handoff/lane/binding migrate into `<productDir>`. */
  includePrimaryMigration: boolean;
  /** Existing Product registration when adding a member to an existing Product. */
  existingProduct?: ProductRegistration;
  daemon: SurfaceDaemonApi;
  stopAgent?: (agentId: string, home?: string) => Promise<DaemonReply>;
  markPluginArchive?: (agentId: string) => void;
  clearPluginArchive?: (agentId: string) => void;
  extractHandover?: (agent: SurfaceAgentSnapshot, memberSlug: string) => Promise<string | null | undefined>;
  extractionTimeoutMs?: number;
  onLog?: (message: string) => void;
}

export interface AbsorbedSupervisorSummary {
  memberSlug: string;
  agentId?: string;
  source: "extracted" | "substitute" | "disk" | "none";
  migratedMailCount: number;
  archived: boolean;
}

export interface ExtractAndAbsorbResult {
  retainedSupervisorId?: string;
  retainedWorkspaceId?: string;
  releasedSupervisors?: ReleasedSupervisorRecord[];
  migratedMailCount: number;
  handoffWritten: boolean;
  absorbed: AbsorbedSupervisorSummary[];
  archivedAgentIds: string[];
}

export function isSupervisorAgentBusy(agent: SurfaceAgentSnapshot): boolean {
  const status = agent.status;
  if (
    status === "running" ||
    status === "initializing" ||
    status === "working" ||
    status === "starting"
  ) {
    return true;
  }
  return agent.requiresAttention === true && agent.attentionReason === "permission";
}

const heldSortedProjectLocks = new AsyncLocalStorage<ReadonlySet<string>>();

/** Acquires `withProjectIngressLock` sequentially in sorted `localeCompare` order. */
export async function withSortedProjectIngressLocks<T>(
  stateDir: string,
  slugs: readonly string[],
  job: () => Promise<T>,
): Promise<T> {
  const held = heldSortedProjectLocks.getStore();
  const uniqueSorted = [...new Set(slugs)]
    .filter((slug) => !(held?.has(join(stateDir, slug)) ?? false))
    .sort((a, b) => a.localeCompare(b));
  if (uniqueSorted.length === 0) return job();
  const runAt = (index: number, nextHeld: Set<string>): Promise<T> => {
    const slug = uniqueSorted[index];
    if (slug === undefined) return heldSortedProjectLocks.run(nextHeld, job);
    return withProjectIngressLock(stateDir, slug, () => {
      const updated = new Set(nextHeld);
      updated.add(join(stateDir, slug));
      return runAt(index + 1, updated);
    });
  };
  return runAt(0, new Set(held ?? []));
}

function readDiskSupervisorHandover(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function buildMemberSubstituteHandover(input: {
  stateDir: string;
  memberSlug: string;
  memberRoot: string;
  timelineText: string;
  queuedSupervisorMail: readonly LeadMailItem[];
}): string {
  let events: ReturnType<typeof readLedgerEvents> extends infer R ? (R extends { events: infer E } ? E : never) : never = [];
  try {
    const read = readLedgerEvents(join(projectStateDir(input.stateDir, input.memberSlug), "ledger.jsonl"));
    events = "events" in read && read.events !== undefined ? read.events : [];
  } catch {
    events = [];
  }
  const digestEvents = events.filter(
    (evt) => !(evt.event === "git_blocked" && (!("task" in evt) || typeof evt.task !== "string")),
  );
  const mailSummary =
    input.queuedSupervisorMail.length > 0
      ? `\n\nPending Supervisor Mail (${input.queuedSupervisorMail.length}):\n${input.queuedSupervisorMail
          .slice(-5)
          .map((item) => `- [${item.kind}] ${item.text.slice(0, 240)}`)
          .join("\n")}`
      : "";
  const tasksEvidence = renderOpenTaskEvidence(foldTasks(events));
  return buildSubstituteHandover({
    digest: digestEvents.slice(-20).map(renderLedgerLine).join("\n"),
    notebook: readNotebook(projectNotebookPath(input.stateDir, input.memberSlug)),
    git: readHandoverGit(input.memberRoot),
    tasks: `${tasksEvidence || "(none)"}${mailSummary}`,
    timeline: input.timelineText || "(outgoing Supervisor unavailable)",
    maxBytes: SUPERVISOR_HANDOFF_MAX_BYTES,
    omitKickoffDuplicates: true,
  });
}

async function extractAbsorbedHandover(input: {
  stateDir: string;
  memberSlug: string;
  memberRoot: string;
  agent: SurfaceAgentSnapshot | undefined;
  queuedSupervisorMail: readonly LeadMailItem[];
  daemon: SurfaceDaemonApi;
  extractHandover?: (agent: SurfaceAgentSnapshot, memberSlug: string) => Promise<string | null | undefined>;
  extractionTimeoutMs?: number;
}): Promise<{ text: string; source: "extracted" | "substitute" | "disk" | "none" }> {
  const { stateDir, memberSlug, memberRoot, agent, daemon } = input;
  const diskPath = join(projectStateDir(stateDir, memberSlug), "supervisor-handoff.md");
  const diskText = readDiskSupervisorHandover(diskPath);

  if (agent === undefined) {
    if (diskText !== "") {
      return { text: capHandoffText(normalizeHandoffPaths(diskText, [memberRoot]), SUPERVISOR_HANDOFF_MAX_BYTES), source: "disk" };
    }
    if (input.queuedSupervisorMail.length > 0) {
      return {
        text: buildMemberSubstituteHandover({
          stateDir,
          memberSlug,
          memberRoot,
          timelineText: "(no live Supervisor seat)",
          queuedSupervisorMail: input.queuedSupervisorMail,
        }),
        source: "substitute",
      };
    }
    return { text: "", source: "none" };
  }

  let extracted: string | null | undefined;
  let timelineEntries: readonly unknown[] = [];

  if (agent.status !== "error") {
    if (input.extractHandover !== undefined) {
      try {
        extracted = await input.extractHandover(agent, memberSlug);
      } catch {
        extracted = null;
      }
    } else {
      let priorAssistantCount = 0;
      try {
        const before = await refetchTurnTimeline(daemon.agents.ref(agent.id).timeline, null);
        priorAssistantCount = before.filter((e) => (e.item ?? e).type === "assistant_message").length;
      } catch {
        priorAssistantCount = 0;
      }
      try {
        await daemon.agents.ref(agent.id).send(renderSupervisorHandoffExtractionPrompt());
        const timeoutMs = input.extractionTimeoutMs ?? 5_000;
        const deadline = Date.now() + timeoutMs;
        let snapshot = agent;
        try {
          const list = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
          snapshot = list.entries.find((e) => e.agent.id === agent.id)?.agent ?? agent;
        } catch {
          // ignore list miss
        }
        while (
          (snapshot.status === "running" || snapshot.status === "initializing") &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          try {
            const list = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
            const next = list.entries.find((e) => e.agent.id === agent.id)?.agent;
            if (next === undefined) break;
            snapshot = next;
          } catch {
            break;
          }
        }
        const after = await refetchTurnTimeline(daemon.agents.ref(agent.id).timeline, null);
        timelineEntries = after;
        const assistantMsgs = after
          .map((e) => e.item ?? (e as { type?: string; text?: string }))
          .filter((item) => item.type === "assistant_message");
        const candidate = assistantMsgs.slice(priorAssistantCount).findLast((item) => validHandoffText(item.text, { role: "supervisor" }));
        if (candidate?.text) {
          extracted = candidate.text;
        }
      } catch {
        extracted = null;
      }
    }
  }

  if (validHandoffText(extracted, { role: "supervisor" })) {
    return {
      text: capHandoffText(normalizeHandoffPaths(extracted, [memberRoot]), SUPERVISOR_HANDOFF_MAX_BYTES),
      source: "extracted",
    };
  }

  if (timelineEntries.length === 0) {
    try {
      timelineEntries = await refetchTurnTimeline(daemon.agents.ref(agent.id).timeline, null);
    } catch {
      timelineEntries = [];
    }
  }
  const cleanTimeline = extractCleanTimelineText(timelineEntries, { maxEntries: 20 });
  if (diskText !== "" && cleanTimeline === "" && input.queuedSupervisorMail.length === 0) {
    return { text: capHandoffText(normalizeHandoffPaths(diskText, [memberRoot]), SUPERVISOR_HANDOFF_MAX_BYTES), source: "disk" };
  }
  return {
    text: buildMemberSubstituteHandover({
      stateDir,
      memberSlug,
      memberRoot,
      timelineText: cleanTimeline || "(outgoing Supervisor extraction unavailable)",
      queuedSupervisorMail: input.queuedSupervisorMail,
    }),
    source: "substitute",
  };
}

/**
 * Merges existing Product handover + Primary/absorbed member handovers into a
 * single `<= 4096` UTF-8 byte document cleanly.
 */
export function mergeBoundedHandoverText(
  sections: ReadonlyArray<{ label: string; text: string }>,
  maxBytes = SUPERVISOR_HANDOFF_MAX_BYTES,
): string {
  const nonEmpty = sections.filter((s) => s.text.trim() !== "");
  if (nonEmpty.length === 0) return "";
  if (nonEmpty.length === 1) {
    return capHandoffText(nonEmpty[0]!.text.trim(), maxBytes);
  }
  const combined = nonEmpty
    .map((s) => `## ${s.label}\n\n${s.text.trim()}`)
    .join("\n\n");
  return capHandoffText(combined, maxBytes);
}

/**
 * Migrates pending `supervisorQueued` (and un-acked `supervisorInFlight` after
 * requeueing) items from `sourceMailboxPath` into `<productDir>/supervisor-mailbox.jsonl`,
 * deduplicating by `requestId` (`migrated-mail:<mailId>`) and marking migrated
 * entries as acked in `sourceMailboxPath` so they are never double-delivered.
 */
export function migrateSupervisorMailToProduct(input: {
  stateDir: string;
  productSlug: string;
  sourceProjectSlug: string;
  sourceMailboxPath: string;
}): { migratedCount: number; migratedItems: LeadMailItem[] } {
  const targetPath = productMailboxPath(input.stateDir, input.productSlug);
  let state = readLeadMailbox(input.sourceMailboxPath);
  if (state.supervisorInFlight !== null) {
    requeueLeadMail(input.sourceMailboxPath, {
      to: "supervisor",
      deliveryId: state.supervisorInFlight.deliveryId,
      mailIds: state.supervisorInFlight.items.map((item) => item.mailId),
      reason: `migrated-to-product:${input.productSlug}`,
    });
    state = readLeadMailbox(input.sourceMailboxPath);
  }
  if (state.supervisorQueued.length === 0) {
    return { migratedCount: 0, migratedItems: [] };
  }

  const existingProductEvents = readMailboxEvents(targetPath);
  const existingMigratedIds = new Set<string>();
  const existingRequestIds = new Set<string>();
  for (const evt of existingProductEvents) {
    if (evt.type === "mail_queued") {
      existingMigratedIds.add(evt.mailId);
      if (typeof evt.requestId === "string" && evt.requestId !== "") {
        existingRequestIds.add(evt.requestId);
        if (evt.requestId.startsWith("migrated-mail:")) {
          existingMigratedIds.add(evt.requestId.slice("migrated-mail:".length));
        }
      }
    }
  }

  const migratedItems: LeadMailItem[] = [];
  for (const item of state.supervisorQueued) {
    const reqId = item.requestId ?? `migrated-mail:${item.mailId}`;
    if (!existingMigratedIds.has(item.mailId) && !existingRequestIds.has(reqId)) {
      enqueueLeadMail(targetPath, {
        requestId: reqId,
        to: "supervisor",
        from: item.from,
        kind: item.kind,
        ...(item.task !== undefined ? { task: item.task } : {}),
        ...(item.storeRelease !== undefined ? { storeRelease: item.storeRelease } : {}),
        fromProject: item.fromProject ?? input.sourceProjectSlug,
        ...(item.dispatchId !== undefined ? { dispatchId: item.dispatchId } : {}),
        ...(item.topologyRevision !== undefined ? { topologyRevision: item.topologyRevision } : {}),
        ...(item.contractDigestSummary !== undefined ? { contractDigestSummary: item.contractDigestSummary } : {}),
        text: item.text,
      });
      existingMigratedIds.add(item.mailId);
      existingRequestIds.add(reqId);
    }
    migratedItems.push(item);
  }

  const mailIds = state.supervisorQueued.map((item) => item.mailId);
  const migrationMarker = `migrated-to-product:${input.productSlug}`;
  const delivered = deliverLeadMail(input.sourceMailboxPath, {
    to: "supervisor",
    mailIds,
    toAgentId: migrationMarker,
  });
  ackLeadMail(input.sourceMailboxPath, {
    to: "supervisor",
    deliveryId: delivered.deliveryId,
    mailIds,
    byAgentId: migrationMarker,
  });

  return { migratedCount: migratedItems.length, migratedItems };
}

function migratePrimarySupervisorLane(stateDir: string, productSlug: string, primarySlug: string): void {
  const prodPath = productLanesPath(stateDir, productSlug);
  const existingProd = readOptionalJson(prodPath) as Record<string, unknown> | undefined;
  if (typeof existingProd?.supervisor === "string" && existingProd.supervisor.trim() !== "") return;
  const primaryPath = projectLanesPath(stateDir, primarySlug);
  const primaryLanes = readOptionalJson(primaryPath) as Record<string, unknown> | undefined;
  if (typeof primaryLanes?.supervisor === "string" && primaryLanes.supervisor.trim() !== "") {
    mkdirSync(dirname(prodPath), { recursive: true });
    atomicJson(prodPath, { ...(existingProd ?? {}), supervisor: primaryLanes.supervisor.trim() });
  }
}

/**
 * Executes fail-closed Extract & Absorb across involved Projects.
 * Must be called under `withProductIngressLock(stateDir, productSlug)`.
 */
export async function extractAndAbsorbSupervisors(
  input: ExtractAndAbsorbInput,
): Promise<ExtractAndAbsorbResult> {
  const involvedProjects = [...new Set([input.primaryProject, ...input.absorbedMembers])];
  return withSortedProjectIngressLocks(input.stateDir, involvedProjects, async () => {
    const page = await input.daemon.agents.list({
      filter: { includeArchived: false, includeBackground: true },
    });
    const liveAgents = page.entries.map((entry) => entry.agent).filter((a) => a.archivedAt === null);

    const candidateByMember = new Map<string, SurfaceAgentSnapshot>();
    const busyMembers: string[] = [];

    // Check existing Product Supervisor too if adding a member while Product Supervisor is mid-turn?
    // Spec §2.6: "Query daemon agents.list() for all live Supervisor agents across the involved projects
    // (primaryProject + absorbed members). If ANY live Supervisor has status working/starting/permission, abort."
    for (const memberSlug of involvedProjects) {
      const candidates = seatCandidates(liveAgents, input.stateDir, "supervisor", memberSlug);
      const liveSup = candidates[0];
      if (liveSup !== undefined) {
        candidateByMember.set(memberSlug, liveSup);
        if (isSupervisorAgentBusy(liveSup)) {
          busyMembers.push(`${memberSlug} (${liveSup.id}: ${liveSup.status})`);
        }
      }
    }
    if (input.existingProduct?.supervisor) {
      const prodSup = liveAgents.find((a) => a.id === input.existingProduct!.supervisor);
      if (prodSup !== undefined && isSupervisorAgentBusy(prodSup)) {
        // Note: existing Product Supervisor stays alive on addProductMember, only joining member is absorbed;
        // however if `includePrimaryMigration` is true, primary's supervisor is being promoted.
        if (input.includePrimaryMigration) {
          busyMembers.push(`${input.primaryProject} (${prodSup.id}: ${prodSup.status})`);
        }
      }
    }

    if (busyMembers.length > 0) {
      throw new FactoryError(
        "supervisor-busy",
        `Cannot absorb active Supervisor(s) while busy or awaiting permission: ${busyMembers.join(", ")}. Wait for the turn to finish and retry.`,
      );
    }

    // 2. Extract handovers from absorbed non-primary members BEFORE mutating state.
    const handoverSections: Array<{ label: string; text: string }> = [];
    if (input.includePrimaryMigration) {
      const primaryHandover = readDiskSupervisorHandover(
        join(projectStateDir(input.stateDir, input.primaryProject), "supervisor-handoff.md"),
      );
      if (primaryHandover !== "") {
        handoverSections.push({ label: `Primary (${input.primaryProject})`, text: primaryHandover });
      }
    } else {
      const existingProductHandover = readDiskSupervisorHandover(
        productHandoffPath(input.stateDir, input.productSlug),
      );
      if (existingProductHandover !== "") {
        handoverSections.push({ label: "Current Product Supervisor", text: existingProductHandover });
      }
    }

    const absorbedExtractions = new Map<string, { text: string; source: "extracted" | "substitute" | "disk" | "none"; agent?: SurfaceAgentSnapshot }>();
    for (const memberSlug of input.absorbedMembers) {
      if (memberSlug === input.primaryProject) continue;
      const memberReg = readProjectRegistration(input.stateDir, memberSlug);
      const memberRoot = memberReg?.root ?? "";
      const memberMailbox = join(projectStateDir(input.stateDir, memberSlug), "mailbox.jsonl");
      const mailState = readLeadMailbox(memberMailbox);
      const queuedMail = [
        ...(mailState.supervisorInFlight?.items ?? []),
        ...mailState.supervisorQueued,
      ];
      const liveSup = candidateByMember.get(memberSlug);
      const extracted = await extractAbsorbedHandover({
        stateDir: input.stateDir,
        memberSlug,
        memberRoot,
        agent: liveSup,
        queuedSupervisorMail: queuedMail,
        daemon: input.daemon,
        extractHandover: input.extractHandover,
        extractionTimeoutMs: input.extractionTimeoutMs,
      });
      absorbedExtractions.set(memberSlug, { ...extracted, agent: liveSup });
      if (extracted.text !== "") {
        handoverSections.push({ label: `Absorbed (${memberSlug})`, text: extracted.text });
      }
    }

    // 3. Migrate pending supervisorQueued mail from Primary (if creating) & absorbed members.
    mkdirSync(productDir(input.stateDir, input.productSlug), { recursive: true });
    let migratedMailCount = 0;
    const absorbedSummaries: AbsorbedSupervisorSummary[] = [];

    if (input.includePrimaryMigration) {
      const primaryMail = migrateSupervisorMailToProduct({
        stateDir: input.stateDir,
        productSlug: input.productSlug,
        sourceProjectSlug: input.primaryProject,
        sourceMailboxPath: join(projectStateDir(input.stateDir, input.primaryProject), "mailbox.jsonl"),
      });
      migratedMailCount += primaryMail.migratedCount;
    }

    for (const memberSlug of input.absorbedMembers) {
      if (memberSlug === input.primaryProject) continue;
      const mailRes = migrateSupervisorMailToProduct({
        stateDir: input.stateDir,
        productSlug: input.productSlug,
        sourceProjectSlug: memberSlug,
        sourceMailboxPath: join(projectStateDir(input.stateDir, memberSlug), "mailbox.jsonl"),
      });
      migratedMailCount += mailRes.migratedCount;
      const ext = absorbedExtractions.get(memberSlug);
      absorbedSummaries.push({
        memberSlug,
        ...(ext?.agent !== undefined ? { agentId: ext.agent.id } : {}),
        source: ext?.source ?? "none",
        migratedMailCount: mailRes.migratedCount,
        archived: false,
      });
    }

    // 4. Write merged bounded handover (<= 4096 B) to <productDir>/supervisor-handoff.md.
    const mergedHandover = mergeBoundedHandoverText(handoverSections, SUPERVISOR_HANDOFF_MAX_BYTES);
    let handoffWritten = false;
    if (mergedHandover !== "") {
      const targetHandoff = productHandoffPath(input.stateDir, input.productSlug);
      mkdirSync(dirname(targetHandoff), { recursive: true });
      writeFileSync(targetHandoff, mergedHandover);
      handoffWritten = true;
    }

    // 5. Move Primary's supervisor binding, workspaceId, releasedSupervisors, and supervisor lane.
    const primaryReg = readProjectRegistration(input.stateDir, input.primaryProject);
    const primaryLiveSup = candidateByMember.get(input.primaryProject);
    const retainedSupervisorId =
      input.existingProduct?.supervisor ??
      primaryReg?.supervisor ??
      primaryLiveSup?.id;
    const retainedWorkspaceId =
      input.existingProduct?.workspaceId ??
      primaryReg?.workspaceId ??
      primaryLiveSup?.workspaceId ??
      undefined;

    const releasedSupervisors: ReleasedSupervisorRecord[] = [
      ...(input.existingProduct?.releasedSupervisors ?? []),
    ];
    if (input.includePrimaryMigration && primaryReg?.releasedSupervisors) {
      for (const rec of primaryReg.releasedSupervisors) {
        if (!releasedSupervisors.some((r) => r.agentId === rec.agentId)) {
          releasedSupervisors.push({
            agentId: rec.agentId,
            waitingOnLeads: [rec.waitingOnLead],
            releasedAt: rec.releasedAt,
            reason: "released",
          });
        }
      }
    }

    if (input.includePrimaryMigration) {
      migratePrimarySupervisorLane(input.stateDir, input.productSlug, input.primaryProject);
    }

    // Clear supervisor & releasedSupervisors from all involved member project.json files
    // so seatCandidates / onLeadTurnEnded never double-own the Supervisor seat.
    for (const memberSlug of involvedProjects) {
      const reg = readProjectRegistration(input.stateDir, memberSlug);
      if (reg !== undefined && (reg.supervisor !== undefined || reg.releasedSupervisors !== undefined)) {
        writeProjectRegistration(input.stateDir, memberSlug, {
          root: reg.root,
          supervisor: null,
          releasedSupervisors: null,
        });
      }
      clearRevivableSeat(input.stateDir, { seatKind: "supervisor", projectSlug: memberSlug });
    }
    if (input.includePrimaryMigration || retainedSupervisorId !== undefined) {
      clearRevivableSeat(input.stateDir, { seatKind: "product-supervisor", productSlug: input.productSlug });
    }

    // 6. Update labels on retained Product Supervisor (best effort) and archive absorbed non-primary Supervisors.
    if (retainedSupervisorId !== undefined) {
      try {
        await input.daemon.agents.ref(retainedSupervisorId).update?.({
          labels: {
            seat: "supervisor",
            product: input.productSlug,
            project: input.primaryProject,
          },
        });
      } catch {
        // daemon without update() or transient error is non-fatal
      }
    }

    const archivedAgentIds: string[] = [];
    for (const summary of absorbedSummaries) {
      const agent = absorbedExtractions.get(summary.memberSlug)?.agent;
      if (agent === undefined || agent.id === retainedSupervisorId) continue;
      input.markPluginArchive?.(agent.id);
      markPluginArchiveMarker(input.stateDir, agent.id);
      try {
        await (input.stopAgent ?? stopAgentViaCli)(agent.id, input.home);
      } catch (err) {
        input.onLog?.(`product-handoff: stopAgent(${agent.id}) best-effort warning — ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        await input.daemon.agents.ref(agent.id).archive();
        archivedAgentIds.push(agent.id);
        summary.archived = true;
      } catch (err) {
        input.clearPluginArchive?.(agent.id);
        clearPluginArchiveMarker(input.stateDir, agent.id);
        input.onLog?.(`product-handoff: archive(${agent.id}) warning — ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      ...(retainedSupervisorId !== undefined ? { retainedSupervisorId } : {}),
      ...(retainedWorkspaceId !== undefined ? { retainedWorkspaceId } : {}),
      ...(releasedSupervisors.length > 0 ? { releasedSupervisors } : {}),
      migratedMailCount,
      handoffWritten,
      absorbed: absorbedSummaries,
      archivedAgentIds,
    };
  });
}
