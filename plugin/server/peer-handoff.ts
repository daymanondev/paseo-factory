/** Bounded, durable succession for task-bound Peers. All mutations run on the Project lane. */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveContractReferences, type Factory } from "./core/factory.ts";
import { materializeOverflowReferences } from "./core/worktree-policy.ts";
import { isReadOnlyPeerDisposition, type ContractSet, type LedgerEvent, type PeerDisposition } from "./core/events.ts";
import { projectStateDir, readProjectRegistration } from "./core/project.ts";
import { hasUnansweredPeerAsk, projectTask } from "./core/task-state.ts";
import { atomicJson, readOptionalJson } from "./core/json-store.ts";
import { clearPluginArchiveMarker, clearRevivablePeer, markPluginArchiveMarker } from "./core/revivable-seats.ts";
import { taskWorktreeBranch } from "./core/workspace.ts";
import type { LeadTurnEndedInput } from "./lead-mailbox.ts";
import { refetchTurnTimeline } from "./turn-timeline.ts";
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from "./surface-rpc.ts";
import { stopAgentViaCli, type DaemonReply } from "./daemon-cli.ts";
import { boundTaskPeers, peerIsRunning } from "./task-peers.ts";
import { associateTaskPeer, createTaskPeer, resolvePeerDispatchTarget, resolveSpawnWorkspaceAndParent } from "./spool.ts";
import { buildPeerContinuationPrompt } from "./core/peer-prompt.ts";
import { laneRef, readHandoffProgress, writeHandoffProgress } from "./handoff-progress.ts";
import type { HandoffRequest, HandoffReply, HandoffProgress } from "../shared/handoff.ts";
import {
  buildSubstituteHandover,
  DEFAULT_TIMELINE_ENTRIES,
  extractCleanTimelineText,
  readHandoverGit,
  readPriorHandoverExcerpt,
  renderOpenTaskEvidence,
} from "./substitute-handover.ts";
import { foldTasks, renderLedgerLine } from "./view.ts";
import {
  capHandoffText,
  EXTRACTION_PEER_CLAUSES,
  EXTRACTION_SHARED_CLAUSES,
  normalizeHandoffPaths,
  renderExtractionTaggingParagraph,
  validHandoffText,
} from "./handoff-text.ts";

import { handoffMarkTokens, PEER_CONTEXT_MARK_TOKENS, peerZeroProgressStopTokens, ZERO_PROGRESS_EARLY_STOP_RATIO } from "./handoff-limits.ts";
import { MAX_QUOTA_HANDOFFS_PER_EPISODE } from "./core/quota-routing.ts";
import type { QuotaReader } from "./quota-reader.ts";

export const PEER_HANDOFF_TOKENS = PEER_CONTEXT_MARK_TOKENS;
const MAX_PEER_HANDOFFS = 1;
const SUMMARY_BYTES = 12 * 1024;
const INTERRUPTED = "The outgoing Peer was interrupted during handoff extraction. Rely on the machine-verified worktree digest and inspect the remaining requirements and checks.";
const CEILING_SALVAGE = "The outgoing Peer reached the context mark without eligible worktree progress; automatic Peer-2 handoff was skipped. Rely on the machine-verified worktree digest and salvaged timeline below to split or narrow the follow-up wave.";

function groupEventsByTask(events: readonly LedgerEvent[]): Map<string, LedgerEvent[]> {
  const grouped = new Map<string, LedgerEvent[]>();
  for (const event of events) {
    if (!("task" in event) || typeof event.task !== "string") continue;
    let list = grouped.get(event.task);
    if (list === undefined) {
      list = [];
      grouped.set(event.task, list);
    }
    list.push(event);
  }
  return grouped;
}

export function renderPeerHandoffExtractionPrompt(input: {
  task: string;
  reason: "context-mark" | "owner" | "quota-limit";
  mark?: number;
  maxBytes?: number;
}): string {
  const maxKb = Math.round((input.maxBytes ?? SUMMARY_BYTES) / 1024);
  const triggerLine =
    input.reason === "context-mark"
      ? `Your context crossed ${(input.mark ?? PEER_HANDOFF_TOKENS).toLocaleString("en-US")} tokens. ${EXTRACTION_SHARED_CLAUSES.startNoNewPeerWork}`
      : input.reason === "quota-limit"
        ? `The current account/model quota dropped below threshold; handing off to a fresh Peer. ${EXTRACTION_SHARED_CLAUSES.startNoNewPeerWork}`
        : `The Owner requested a successor. ${EXTRACTION_SHARED_CLAUSES.startNoNewPeerWork}`;
  return [
    `# Peer handoff extraction — Task ${input.task}`,
    triggerLine,
    `${EXTRACTION_SHARED_CLAUSES.preservePeerWork} ${EXTRACTION_SHARED_CLAUSES.deliverInFinalMessage} ${EXTRACTION_SHARED_CLAUSES.deliverInOnePiece} The plugin server reads your reply and persists it automatically, capping it at ${maxKb} KB. ${EXTRACTION_SHARED_CLAUSES.fiveSectionsIntro}`,
    "1. Remaining Requirements & Failing Checks",
    "2. Dead Ends & Do-Not-Retry — approaches or fixes attempted, exact errors, and why they failed so the successor does not repeat them",
    "3. Read-First Files for Successor — repo-relative path:line pointers only (never file:// URLs; up to 10 items)",
    "4. Completed & Verified Slice",
    "5. Open Risks & Assumptions — unverified hypotheses, external dependencies, or partial state",
    renderExtractionTaggingParagraph(EXTRACTION_PEER_CLAUSES.taggingSource, EXTRACTION_PEER_CLAUSES.taggingUnverified),
    `${EXTRACTION_PEER_CLAUSES.describeCodeOnly} — ${EXTRACTION_PEER_CLAUSES.neverMentionMcpTools} ${EXTRACTION_PEER_CLAUSES.freshToolingPeer} ${EXTRACTION_PEER_CLAUSES.neverIncludeFileUrlsGit} ${EXTRACTION_PEER_CLAUSES.authoritativeGitState} ${EXTRACTION_PEER_CLAUSES.recordCompletedChecks} ${EXTRACTION_PEER_CLAUSES.boundedDeliverablePeer} ${EXTRACTION_PEER_CLAUSES.endTurnLower}`,
  ].join("\n\n");
}

interface PeerHandoffState {
  contractEpochSeq: number;
  peerHandoffCount: number;
  quotaHandoffCount?: number;
  andonCheckpointEpochSeq?: number;
  phase: "idle" | "extracting" | "retiring" | "spawning" | "blocked";
  outgoingId?: string;
  requestedAt?: number;
  localHandoffStamp?: string | null;
  worktree?: string;
  reason?: "owner" | "context-mark" | "quota-limit";
  haltReason?: "read-only-ceiling" | "zero-progress-ceiling" | "zero-progress-early-stop";
  haltTokens?: number;
  haltMark?: number;
  ownerLane?: string;
  ownerLaneExplicit?: boolean;
  toAccountSlot?: string;
  fromLane?: string;
  toLane?: string;
  handover?: "extracted" | "substitute";
  successorId?: string;
  noticeQueued?: boolean;
  forceSubstitute?: boolean;
  priorHandover?: string;
}

/**
 * Whether a Task worktree has real product progress justifying an automatic
 * Peer-2 handoff at the 200k ceiling (ADR 0069 Ticket 05).
 * Read-only dispositions (`scout`, `architect`, `reviewer`) always return `false`.
 * `engineer` returns `true` iff `git rev-list --count <base>..HEAD > 0` or
 * `git status --porcelain` shows at least one changed/added file outside `.scratch/`.
 */
export function hasRealWorktreeProgress(
  worktree: string,
  base: string | undefined,
  disposition: PeerDisposition | undefined,
): boolean {
  if (isReadOnlyPeerDisposition(disposition)) return false;
  const git = (args: string[]) =>
    spawnSync("git", args, { cwd: worktree, encoding: "utf8", timeout: 5_000, maxBuffer: 1024 * 1024 });
  if (typeof base === "string" && base.trim() !== "") {
    const revList = git(["rev-list", "--count", `${base.trim()}..HEAD`]);
    if (revList.status === 0) {
      const commitsAhead = Number.parseInt(revList.stdout.trim(), 10);
      if (Number.isFinite(commitsAhead) && commitsAhead > 0) return true;
    }
  }
  const status = git(["status", "--porcelain"]);
  if (status.status !== 0) return false;
  for (const line of status.stdout.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const rawPath = line.slice(3).trim();
    const targetPath = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop()! : rawPath;
    const unquoted = targetPath.startsWith('"') && targetPath.endsWith('"') ? targetPath.slice(1, -1) : targetPath;
    if (!unquoted || unquoted === ".scratch" || unquoted.startsWith(".scratch/")) continue;
    return true;
  }
  return false;
}

interface PeerHandoffDeps {
  factory: Factory;
  /**
   * The slug → owning Project's Factory resolver (v0.0.89, ADR 0045 §1): the
   * post-split root Factory carries no Contracts, so every Contract, worktree,
   * and spawn read goes through the OWNING Project's Factory. Absent (the
   * unwired entrances), the one `factory` stands exactly as before.
   */
  factoryFor?: (slug: string, task: string) => Factory;
  /** The Project's merged Ledger stream — its own Factory's events plus the wired Factory's bridged tasks. */
  eventsFor?: (slug: string) => readonly LedgerEvent[];
  stateDir: string;
  home?: string;
  daemon: () => SurfaceDaemonApi;
  stopAgent?: (id: string, home?: string) => Promise<DaemonReply>;
  timeoutMs: number;
  ownerTimeoutMs?: number;
  queueNotice?: (slug: string, task: string, key: string, text: string) => void;
  readTokens: (agent: SurfaceAgentSnapshot) => { usedTokens: number | null; maxTokens?: number | null };
  /**
   * The usage-rollup flush (v0.0.87, ADR 0043 §3): the outgoing Peer's final
   * cumulative usage lands in `<projectStateDir>/usage.json` BEFORE the seat
   * stops and archives — a handoff never loses the predecessor's tokens.
   */
  recordUsage?: (input: { slug: string; task: string; agent: SurfaceAgentSnapshot }) => Promise<void>;
  /** Optional pause check from PeerWatchdog: skips auto-prompts when paused by Owner. */
  isPausedByOwner?: (slug: string, task: string) => boolean;
  markPluginArchive?: (agentId: string) => void;
  clearPluginArchive?: (agentId: string) => void;
  queueBlocked: (slug: string, task: string, epoch: number, text: string) => void;
  quotaReader?: QuotaReader;
  wake: (slug: string) => Promise<void>;
  log: (text: string) => void;
}

export function createPeerHandoffRuntime(deps: PeerHandoffDeps) {
  const factoryOf = (slug: string, task: string): Factory => deps.factoryFor?.(slug, task) ?? deps.factory;
  const eventsOf = (slug: string): readonly LedgerEvent[] => deps.eventsFor?.(slug) ?? deps.factory.ledger.events;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const clear = (key: string) => { const timer = timers.get(key); if (timer) clearTimeout(timer); timers.delete(key); };
  const statePath = (slug: string, task: string) => join(projectStateDir(deps.stateDir, slug), `peer-handoff-${task}.json`);
  const summaryPath = (slug: string, task: string) => join(projectStateDir(deps.stateDir, slug), `peer-handoff-${task}.md`);
  const save = (slug: string, task: string, state: PeerHandoffState) => atomicJson(statePath(slug, task), state);
  const extractionTimeout = (state: PeerHandoffState) => state.reason === "owner" ? deps.ownerTimeoutMs ?? 90_000 : deps.timeoutMs;
  const progress = (slug: string, task: string, state: PeerHandoffState, phase: HandoffProgress["state"], failure?: string) => {
    const now = new Date().toISOString();
    const toRef = laneRef(state.toLane ?? state.ownerLane ?? "worker");
    if (state.toAccountSlot) toRef.accountSlot = state.toAccountSlot;
    writeHandoffProgress(deps.stateDir, slug, { seat: `peer:${task}`, reason: state.reason ?? "context-mark", state: phase, fromLane: laneRef(state.fromLane ?? "unknown/unknown"), toLane: toRef, handover: state.handover, failure, startedAt: new Date(state.requestedAt ?? Date.now()).toISOString(), updatedAt: now });
  };
  const arm = (slug: string, task: string, requestedAt: number, timeoutMs: number) => {
    const key = `${slug}:${task}`;
    if (timers.has(key)) return;
    const timer = setTimeout(() => {
      timers.delete(key);
      void deps.wake(slug).catch(error => deps.log(`Peer handoff timeout recovery: ${String(error)}`));
    }, Math.max(0, requestedAt + timeoutMs - Date.now()));
    timer.unref?.();
    timers.set(key, timer);
  };
  const bounded = async <T>(job: Promise<T>, timeoutMs = deps.timeoutMs): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([job, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Peer handoff operation timed out")), timeoutMs); timer.unref?.(); })]);
    } finally { if (timer) clearTimeout(timer); }
  };
  const stopPeer = async (id: string, timeoutMs = deps.timeoutMs) => {
    const result = await bounded((deps.stopAgent ?? stopAgentViaCli)(id, deps.home), timeoutMs);
    if (!result.ok) throw new Error(`cannot stop Peer ${id}: ${result.reason}`);
  };
  const eligible = (slug: string, contract: ContractSet) => {
    const events = eventsOf(slug);
    const current = projectTask(events, contract.task);
    return (
      current.contract?.seq === contract.seq &&
      !current.acceptance &&
      current.verdict !== "green" &&
      !current.attempts.some(attempt => attempt.gateOpen) &&
      !hasUnansweredPeerAsk(events, contract.task)
    );
  };
  const successorTargetFor = async (
    slug: string,
    task: string,
    ownerLane?: string,
    ownerLaneExplicit?: boolean,
  ): Promise<{ lane: string; accountSlot?: string }> => {
    const taskFactory = factoryOf(slug, task);
    const disposition = taskFactory.contractFor(task)?.disposition;
    const spawnThinking = projectTask(eventsOf(slug), task).history.findLast(
      (event): event is Extract<LedgerEvent, { event: "spawn_dispatched" }> => event.event === "spawn_dispatched",
    )?.thinking;
    if (ownerLane !== undefined && ownerLaneExplicit !== false) {
      return resolvePeerDispatchTarget({
        factory: taskFactory,
        daemon: deps.daemon(),
        requestedProvider: ownerLane,
        projectSlug: slug,
        explicitOverride: true,
        ...(disposition === undefined ? {} : { disposition }),
        onLog: deps.log,
      });
    }
    if (ownerLane !== undefined && ownerLaneExplicit === false) {
      return resolvePeerDispatchTarget({
        factory: taskFactory,
        daemon: deps.daemon(),
        requestedProvider: ownerLane,
        projectSlug: slug,
        quotaFallbackTarget: true,
        ...(disposition === undefined ? {} : { disposition }),
        ...(spawnThinking === undefined ? {} : { thinking: spawnThinking }),
        onLog: deps.log,
      });
    }
    return resolvePeerDispatchTarget({
      factory: taskFactory,
      daemon: deps.daemon(),
      requestedProvider: "worker",
      projectSlug: slug,
      ...(disposition === undefined ? {} : { disposition }),
      ...(spawnThinking === undefined ? {} : { thinking: spawnThinking }),
      ...(deps.quotaReader !== undefined ? { quotaReader: deps.quotaReader } : {}),
      onLog: deps.log,
    });
  };
  const successorProviderFor = async (
    slug: string,
    task: string,
    ownerLane?: string,
    ownerLaneExplicit?: boolean,
  ): Promise<string> =>
    (await successorTargetFor(slug, task, ownerLane, ownerLaneExplicit)).lane;

  const writeSubstituteSummary = async (
    slug: string,
    task: string,
    path: string,
    state: PeerHandoffState,
    leadIn: string,
    input?: LeadTurnEndedInput,
    allowInputTimelineFallback = false,
  ): Promise<void> => {
    const projectRoot = readProjectRegistration(deps.stateDir, slug)?.root ?? "";
    const normalizeRoots = [state.worktree ?? "", projectRoot];
    const daemon = deps.daemon();
    let timeline = leadIn;
    try {
      let clean = "";
      if (state.outgoingId !== undefined) {
        const tail = await bounded(refetchTurnTimeline(daemon.agents.ref(state.outgoingId).timeline, input?.turnId ?? null));
        clean = extractCleanTimelineText(tail, { maxEntries: DEFAULT_TIMELINE_ENTRIES });
      }
      if (allowInputTimelineFallback && clean === "" && input?.timeline && input.timeline.length > 0) {
        clean = extractCleanTimelineText(input.timeline, { maxEntries: DEFAULT_TIMELINE_ENTRIES });
      }
      if (clean !== "") timeline += `\n\n${clean}`;
    } catch {
      if (allowInputTimelineFallback && input?.timeline && input.timeline.length > 0) {
        const clean = extractCleanTimelineText(input.timeline, { maxEntries: DEFAULT_TIMELINE_ENTRIES });
        if (clean !== "") timeline += `\n\n${clean}`;
      }
    }
    const events = eventsOf(slug);
    const digestEvents = events.filter(evt => !(evt.event === "git_blocked" && (!("task" in evt) || typeof evt.task !== "string")));
    let priorHandover = state.priorHandover;
    if (priorHandover === undefined) {
      try {
        if (state.requestedAt === undefined || statSync(path).mtimeMs < state.requestedAt) {
          priorHandover = readPriorHandoverExcerpt([path]);
        }
      } catch { /* No prior handover on disk. */ }
    }
    const normalizedPrior = priorHandover !== undefined ? normalizeHandoffPaths(priorHandover, normalizeRoots) : undefined;
    const summary = buildSubstituteHandover({
      digest: digestEvents.slice(-20).map(renderLedgerLine).join("\n"),
      git: readHandoverGit(state.worktree!),
      tasks: renderOpenTaskEvidence(foldTasks(events)),
      timeline,
      priorHandover: normalizedPrior,
      maxBytes: SUMMARY_BYTES,
    });
    writeFileSync(path, capHandoffText(summary, SUMMARY_BYTES));
  };

  const finish = async (slug: string, contract: ContractSet, state: PeerHandoffState, live: SurfaceAgentSnapshot[], input?: LeadTurnEndedInput): Promise<void> => {
    if (!eligible(slug, contract)) return;
    const task = contract.task, path = summaryPath(slug, task), daemon = deps.daemon();
    if (state.phase === "extracting") {
      let summary: string | undefined;
      if (!state.forceSubstitute && input?.outcome.kind === "completed") {
        const reply = (input.timeline ?? []).filter(item => item.type === "assistant_message").at(-1)?.text;
        if (validHandoffText(reply, { role: "peer" })) summary = reply;
        if (summary === undefined) {
          try {
            const timeline = await bounded(refetchTurnTimeline(daemon.agents.ref(state.outgoingId!).timeline, input.turnId ?? null));
            const reply = timeline.map(entry => entry.item ?? entry).filter(item => item.type === "assistant_message").at(-1)?.text;
            if (validHandoffText(reply, { role: "peer" })) summary = reply;
          } catch { /* Fuse fallback also covers unreadable native timelines. */ }
        }
      }
      for (const candidate of [path, join(state.worktree!, ".paseo-peer-handoff.md")]) {
        if (summary !== undefined || state.forceSubstitute) break;
        try {
          const unchangedLocal = candidate !== path && state.localHandoffStamp !== undefined && fileStamp(candidate) === state.localHandoffStamp;
          if (!unchangedLocal && statSync(candidate).mtimeMs + 1 >= state.requestedAt!) {
            const disk = readFileSync(candidate, "utf8");
            if (validHandoffText(disk, { role: "peer" })) summary = disk;
          }
        } catch { /* Extraction file absent or unreadable. */ }
      }
      if (!eligible(slug, contract)) return;
      state.handover = summary === undefined ? "substitute" : "extracted";
      const projectRoot = readProjectRegistration(deps.stateDir, slug)?.root ?? "";
      const normalizeRoots = [state.worktree ?? "", projectRoot];
      if (summary === undefined) {
        progress(slug, task, state, "substitute");
        await writeSubstituteSummary(slug, task, path, state, INTERRUPTED, input);
      } else {
        const finalSummary = normalizeHandoffPaths(summary, normalizeRoots);
        writeFileSync(path, capHandoffText(finalSummary, SUMMARY_BYTES));
      }
      state.phase = "retiring";
      save(slug, task, state);
      clear(`${slug}:${task}`);
    }
    if (state.phase === "retiring") {
      const outgoing = live.find(agent => agent.id === state.outgoingId);
      const isCeilingHalt =
        state.haltReason === "zero-progress-ceiling" ||
        state.haltReason === "zero-progress-early-stop" ||
        state.haltReason === "read-only-ceiling";
      const salvageCeilingHandover = async () => {
        if (!isCeilingHalt || state.handover !== undefined) return;
        try {
          await writeSubstituteSummary(slug, task, path, state, CEILING_SALVAGE, input, true);
          state.handover = "substitute";
          save(slug, task, state);
        } catch (error) {
          deps.log(`Ceiling substitute handover salvage failed for ${slug}/${task}: ${String(error)}`);
        }
      };
      if (outgoing) {
        if (deps.recordUsage !== undefined) await deps.recordUsage({ slug, task, agent: outgoing });
        await stopPeer(outgoing.id);
        if (!eligible(slug, contract)) return;
        await salvageCeilingHandover();
        markPluginArchiveMarker(deps.stateDir, outgoing.id);
        deps.markPluginArchive?.(outgoing.id);
        try {
          await bounded(daemon.agents.ref(outgoing.id).archive());
        } catch (error) {
          clearPluginArchiveMarker(deps.stateDir, outgoing.id);
          deps.clearPluginArchive?.(outgoing.id);
          throw error;
        }
      } else {
        await salvageCeilingHandover();
      }
      if (!eligible(slug, contract)) return;
      try { clearRevivablePeer(deps.stateDir, slug, task); } catch { /* ignore invalid id */ }
      const isQuotaLimit = state.reason === "quota-limit";
      const quotaExceeded = isQuotaLimit && (state.quotaHandoffCount ?? 0) >= MAX_QUOTA_HANDOFFS_PER_EPISODE;
      const contextExceeded = state.reason === "context-mark" && state.peerHandoffCount >= MAX_PEER_HANDOFFS;
      state.phase = quotaExceeded || contextExceeded ? "blocked" : "spawning";
      // Reserve the sole successor before creating it. Restart recovery adopts
      // a matching labelled session instead of creating a second successor.
      if (state.phase === "spawning") {
        if (state.reason === "context-mark") state.peerHandoffCount = 1;
        else if (isQuotaLimit) state.quotaHandoffCount = (state.quotaHandoffCount ?? 0) + 1;
      }
      save(slug, task, state);
    }
    const digest = worktreeDigest(state.worktree!, contract);
    if (state.phase === "blocked") {
      const ceilingText =
        state.haltReason === "read-only-ceiling"
          ? `BLOCKED (context-ceiling): Task ${task} (read-only disposition ${contract.disposition}) reached ${PEER_HANDOFF_TOKENS.toLocaleString("en-US")} context mark without a Claim; automatic Peer-2 handoff was skipped.\n\n${digest}\n\nHandoff: ${path}\nInspect the Task state and narrow, clarify, or close the Task.`
          : state.haltReason === "zero-progress-early-stop"
            ? `BLOCKED (zero-progress-early-stop): Task ${task} reached ${(state.haltTokens ?? Math.floor(PEER_HANDOFF_TOKENS * ZERO_PROGRESS_EARLY_STOP_RATIO)).toLocaleString("en-US")} / ${(state.haltMark ?? PEER_HANDOFF_TOKENS).toLocaleString("en-US")} tokens (${Math.round(ZERO_PROGRESS_EARLY_STOP_RATIO * 100)}% early-stop mark) with zero worktree progress (no commits ahead of base and no changed product files); stopped early before hitting the 200k ceiling.\n\n${digest}\n\nHandoff: ${path}\nNarrow the scope or attach \`referenceTasks\` (scout/architect findings) before re-contracting.`
          : state.haltReason === "zero-progress-ceiling"
            ? `BLOCKED (context-ceiling): Task ${task} reached ${PEER_HANDOFF_TOKENS.toLocaleString("en-US")} context mark with zero worktree progress (no commits ahead of base and no changed product files); automatic Peer-2 handoff was skipped.\n\n${digest}\n\nHandoff: ${path}\nInspect the Task worktree and split, clarify, or re-contract the remaining scope.`
            : `BLOCKED (context-ceiling): Task ${task} exhausted both its initial Peer and 1 automatic Peer handoff (2 x ${PEER_HANDOFF_TOKENS.toLocaleString("en-US")} tokens) in the current Contract epoch without reaching a green Claim.\n\n${digest}\n\nHandoff: ${path}\nInspect the partial Task worktree progress, land or preserve verified work, and re-contract / split the remaining scope into a narrower follow-up wave.`;
      deps.queueBlocked(slug, task, contract.seq, ceilingText);
      // Idle with the spent budget avoids duplicate escalation on every sweep.
      state.phase = "idle";
      writeHandoffProgress(deps.stateDir, slug, null, `peer:${task}`);
      save(slug, task, state);
      return;
    }
    if (state.phase !== "spawning") return;
    progress(slug, task, state, "creating-successor");
    const handoffKey = `${contract.seq}:${state.outgoingId}`;
    const census = await daemon.agents.list({ filter: { includeArchived: true, includeBackground: true } });
    const all = census.entries.map(entry => entry.agent);
    if (!eligible(slug, contract)) return;
    let successorId = state.successorId ?? all.find(agent => agent.labels.peerHandoff === handoffKey && agent.labels.project === slug && agent.labels.task === task)?.id;
    // Another caller may have supplied a replacement after a failed create.
    // Adopt it, and count even an already archived automatic successor.
    successorId ??= boundTaskPeers({ stateDir: deps.stateDir, slug, task, events: eventsOf(slug), live: all }).find(agent => agent.id !== state.outgoingId)?.id;
    if (!successorId) {
      const target = await successorTargetFor(slug, task, state.ownerLane, state.ownerLaneExplicit);
      const provider = target.lane;
      const effectiveAccountSlot = state.toAccountSlot ?? target.accountSlot;
      state.toLane = provider;
      if (effectiveAccountSlot !== undefined) state.toAccountSlot = effectiveAccountSlot;
      save(slug, task, state); progress(slug, task, state, "creating-successor");
      const meta = await resolveSpawnWorkspaceAndParent(factoryOf(slug, task), daemon, task, state.worktree, deps.home);
      const labels = {
        seat: "agent",
        project: slug,
        task,
        epoch: String(contract.seq),
        peerHandoff: handoffKey,
        ...(effectiveAccountSlot ? { factoryAccountSlot: effectiveAccountSlot } : {}),
      };
      // The unified disposition-aware continuation prompt (ADR 0054 §3, ADR 0069, ADR 0075 Q6/Q11).
      let referenceFindings = resolveContractReferences(eventsOf(slug), contract.referenceTasks);
      if (state.worktree && referenceFindings.some((finding) => finding.truncated)) {
        referenceFindings = materializeOverflowReferences(contract.workspace, state.worktree, referenceFindings);
      }
      const prompt = buildPeerContinuationPrompt({
        task,
        contract,
        digest,
        handoffPath: path,
        handoffBody: readFileSync(path, "utf8"),
        ...(referenceFindings.length > 0 ? { referenceFindings } : {}),
      });
      if (!eligible(slug, contract)) return;
      // Never reallocate/reset the worktree: this is continuation, including dirty files.
      try { successorId = await createTaskPeer({ factory: factoryOf(slug, task), daemon, task, worktree: state.worktree, provider, prompt, home: deps.home, spawnMeta: meta, extraLabels: labels }); } catch (error) { progress(slug, task, state, "failed", String(error)); throw error; }
      if (!successorId) { progress(slug, task, state, "failed", "daemon did not create a successor Peer"); throw new Error("daemon did not create a successor Peer"); }
    }
    state.successorId = successorId;
    save(slug, task, state);
    associateTaskPeer(factoryOf(slug, task), task, successorId);
    try { clearRevivablePeer(deps.stateDir, slug, task); } catch { /* ignore invalid id */ }
    if (state.reason === "owner" && !state.noticeQueued) {
      const successor = all.find(agent => agent.id === successorId);
      if (successor) state.toLane = snapshotLane(successor);
      state.toLane ??= state.ownerLane ?? await successorProviderFor(slug, task);
      deps.queueNotice?.(slug, task, handoffKey, `Owner replaced Peer for Task ${task}: ${state.fromLane} → ${state.toLane}. Handover: ${state.handover ?? "extracted"}. Successor: ${successorId}.`);
      state.noticeQueued = true;
    }
    progress(slug, task, state, "done");
    state.phase = "idle";
    save(slug, task, state);
  };

  const observeProject = async (slug: string, root: string, input?: LeadTurnEndedInput): Promise<{ notifiedAgentIds: Set<string> }> => {
    const notifiedAgentIds = new Set<string>();
    const initialEvents = eventsOf(slug);
    const tasks = [...new Set(initialEvents.flatMap(event => event.event === "contract_set" && (event.workspace === root || event.workspace.startsWith(`${root}/`)) ? [event.task] : []))];
    if (tasks.length === 0) return { notifiedAgentIds };
    const page = await deps.daemon().agents.list({ filter: { includeArchived: false, includeBackground: true } });
    const live = page.entries.map(entry => entry.agent).filter(agent => agent.archivedAt === null);
    let currentEvents = eventsOf(slug);
    let eventsByTask = groupEventsByTask(currentEvents);
    let snapshotStale = false;
    const ensureFreshSnapshot = () => {
      if (!snapshotStale) return;
      currentEvents = eventsOf(slug);
      eventsByTask = groupEventsByTask(currentEvents);
      snapshotStale = false;
    };
    for (const task of tasks) {
      try {
        ensureFreshSnapshot();
        const taskEvents = eventsByTask.get(task) ?? [];
        const projected = projectTask(taskEvents, task), contract = projected.contract!;
        if (contract.workspace !== root && !contract.workspace.startsWith(`${root}/`)) continue;
        const key = `${slug}:${task}`;
        if (projected.acceptance || projected.closed || projected.attempts.some(attempt => attempt.gateOpen) || projected.verdict === "green") { clear(key); continue; }
        let state = readOptionalJson(statePath(slug, task)) as PeerHandoffState | undefined;
        const isNewEpoch = state !== undefined && state.contractEpochSeq !== contract.seq;
        if (state?.contractEpochSeq !== contract.seq) {
          clear(key);
          state = { contractEpochSeq: contract.seq, peerHandoffCount: 0, phase: "idle" };
          save(slug, task, state);
        }
        // GP-R24c4 fix: choke Peer Auto-Handoff while an unanswered peer_asked awaits Lead ruling.
        if (hasUnansweredPeerAsk(taskEvents, task)) {
          clear(key);
          if (state.phase === "extracting") {
            state = {
              contractEpochSeq: contract.seq,
              peerHandoffCount: state.peerHandoffCount,
              ...(state.andonCheckpointEpochSeq === undefined ? {} : { andonCheckpointEpochSeq: state.andonCheckpointEpochSeq }),
              ...(state.ownerLane === undefined ? {} : { ownerLane: state.ownerLane }),
              phase: "idle",
            };
            save(slug, task, state);
            writeHandoffProgress(deps.stateDir, slug, null, `peer:${task}`);
          }
          continue;
        }
        const isPausedByOwner =
          deps.isPausedByOwner?.(slug, task) ??
          (readOptionalJson(join(projectStateDir(deps.stateDir, slug), `peer-watchdog-${task}.json`)) as { pausedByOwner?: boolean } | undefined)?.pausedByOwner === true;
        if (isPausedByOwner) {
          clear(key);
          continue;
        }
        if (state.phase !== "idle") {
          if (readHandoffProgress(deps.stateDir, slug, `peer:${task}`)?.state === "failed") continue;
          const outgoingId = state.outgoingId;
          if (state.phase !== "extracting" || (input !== undefined && input.agentId === outgoingId && input.outcome.kind !== "canceled") || Date.now() >= state.requestedAt! + extractionTimeout(state) || !live.some(agent => agent.id === outgoingId && agent.status !== "error")) {
            snapshotStale = true;
            await finish(slug, contract, state, live, input?.agentId === state.outgoingId ? input : undefined);
          } else arm(slug, task, state.requestedAt!, extractionTimeout(state));
          continue;
        }
        const peers = boundTaskPeers({ stateDir: deps.stateDir, slug, task, events: taskEvents, live });
        const peer = peers[0];
        if (!peer || (input && input.agentId !== peer.id)) continue;
        const reading = deps.readTokens(peer);
        const mark = handoffMarkTokens("peer", reading.maxTokens);
        if (reading.usedTokens === null) continue;
        if (reading.usedTokens < mark) {
          const epochHasClaimOrAsk = projected.epoch.some(
            event => event.event === "claim_reported" || event.event === "peer_asked",
          );
          // Timer-active zero-progress early stop (~75% of Peer mark = 150k on 200k mark):
          // writable Peers with zero commits and zero modified product files stop early
          // instead of burning 150k -> 200k before hitting zero-progress-ceiling.
          const earlyStopMark = peerZeroProgressStopTokens(reading.maxTokens);
          if (
            !isReadOnlyPeerDisposition(contract.disposition) &&
            state.peerHandoffCount === 0 &&
            !epochHasClaimOrAsk &&
            !(peer.requiresAttention === true && peer.attentionReason === "permission") &&
            reading.usedTokens >= earlyStopMark
          ) {
            const earlyWorktree = factoryOf(slug, task).worktreeFor(task);
            if (earlyWorktree) {
              worktreeDigest(earlyWorktree, contract);
              if (!hasRealWorktreeProgress(earlyWorktree, contract.base, contract.disposition)) {
                state = {
                  contractEpochSeq: contract.seq,
                  peerHandoffCount: MAX_PEER_HANDOFFS,
                  ...(state.andonCheckpointEpochSeq === undefined ? {} : { andonCheckpointEpochSeq: state.andonCheckpointEpochSeq }),
                  ...(state.ownerLane === undefined ? {} : { ownerLane: state.ownerLane }),
                  ...(state.ownerLaneExplicit === undefined ? {} : { ownerLaneExplicit: state.ownerLaneExplicit }),
                  phase: "retiring",
                  reason: "context-mark",
                  haltReason: "zero-progress-early-stop",
                  haltTokens: reading.usedTokens,
                  haltMark: mark,
                  outgoingId: peer.id,
                  requestedAt: Date.now(),
                  worktree: earlyWorktree,
                  fromLane: snapshotLane(peer),
                };
                progress(slug, task, state, "handing-over");
                save(slug, task, state);
                notifiedAgentIds.add(peer.id);
                snapshotStale = true;
                await finish(slug, contract, state, live, input);
                continue;
              }
            }
          }
          // Mid-Context Andon Checkpoint (~50% mark): strictly at turn_ended (completed, never mid-tool).
          const checkpointMark = Math.floor(mark * 0.5);
          if (
            input !== undefined &&
            input.outcome.kind === "completed" &&
            peer.status !== "error" &&
            !peerIsRunning(peer) &&
            !(peer.requiresAttention === true && peer.attentionReason === "permission") &&
            reading.usedTokens >= checkpointMark &&
            !epochHasClaimOrAsk &&
            state.andonCheckpointEpochSeq !== contract.seq
          ) {
            state.andonCheckpointEpochSeq = contract.seq;
            save(slug, task, state);
            notifiedAgentIds.add(peer.id);
            snapshotStale = true;
            try {
              await bounded(deps.daemon().agents.ref(peer.id).send([
                `Andon Checkpoint (Task ${task}): you have used ~50% of your context budget (${reading.usedTokens.toLocaleString("en-US")} / ${mark.toLocaleString("en-US")} tokens) with no Claim or Ask recorded in this epoch.`,
                "Before your next tool call, write a brief 3-line self-check:",
                [
                  '- Verified progress: <what is directly verified in files/tests so far, or "None">',
                  '- Premise/Gate conflict: <any Brief premise, Gate assumption, dependency, or scope conflict with the codebase, or "None">',
                  "- Next action: <if any conflict exists, call `agent_ask` now; otherwise finish and call `agent_claim`>",
                ].join("\n"),
              ].join("\n\n")));
            } catch (error) {
              deps.log(`Andon Checkpoint send failed for ${slug}/${task}: ${String(error)}`);
            }
          }
          continue;
        }
        const worktree = factoryOf(slug, task).worktreeFor(task);
        if (!worktree) continue; // A standing seat/shared checkout is never a Task worktree.
        worktreeDigest(worktree, contract); // Refuse missing/wrong-branch worktrees before interrupting.
        // Progress-Gated Peer-2 Auto-Handoff at 200k: read-only dispositions and zero-progress engineers halt immediately.
        if (state.peerHandoffCount === 0 && !hasRealWorktreeProgress(worktree, contract.base, contract.disposition)) {
          state = {
            contractEpochSeq: contract.seq,
            peerHandoffCount: MAX_PEER_HANDOFFS,
            ...(state.andonCheckpointEpochSeq === undefined ? {} : { andonCheckpointEpochSeq: state.andonCheckpointEpochSeq }),
            ...(state.ownerLane === undefined ? {} : { ownerLane: state.ownerLane }),
            ...(state.ownerLaneExplicit === undefined ? {} : { ownerLaneExplicit: state.ownerLaneExplicit }),
            phase: "retiring",
            reason: "context-mark",
            haltReason: isReadOnlyPeerDisposition(contract.disposition) ? "read-only-ceiling" : "zero-progress-ceiling",
            outgoingId: peer.id,
            requestedAt: Date.now(),
            worktree,
            fromLane: snapshotLane(peer),
          };
          progress(slug, task, state, "handing-over");
          save(slug, task, state);
          notifiedAgentIds.add(peer.id);
          snapshotStale = true;
          await finish(slug, contract, state, live, input);
          continue;
        }
        snapshotStale = true;
        const priorHandover = !isNewEpoch ? readPriorHandoverExcerpt([summaryPath(slug, task)]) : undefined;
        state = {
          contractEpochSeq: contract.seq,
          peerHandoffCount: state.peerHandoffCount,
          ...(state.andonCheckpointEpochSeq === undefined ? {} : { andonCheckpointEpochSeq: state.andonCheckpointEpochSeq }),
          ownerLane: state.ownerLane,
          ...(state.ownerLaneExplicit === undefined ? {} : { ownerLaneExplicit: state.ownerLaneExplicit }),
          phase: "extracting",
          reason: "context-mark",
          outgoingId: peer.id,
          requestedAt: Date.now(),
          worktree,
          fromLane: snapshotLane(peer),
          toLane: await successorProviderFor(slug, task, state.ownerLane, state.ownerLaneExplicit),
          localHandoffStamp: fileStamp(join(worktree, ".paseo-peer-handoff.md")),
          ...(priorHandover !== undefined ? { priorHandover } : {}),
        };
        progress(slug, task, state, "handing-over");
        save(slug, task, state);
        rmSync(summaryPath(slug, task), { force: true }); // An earlier epoch/extraction is never continuity evidence.
        arm(slug, task, state.requestedAt!, extractionTimeout(state));
        notifiedAgentIds.add(peer.id);
        try {
          if (peer.status === "error") throw new Error("outgoing Peer in error state");
          if (peerIsRunning(peer)) await stopPeer(peer.id);
          if (!eligible(slug, contract)) continue;
          await bounded(deps.daemon().agents.ref(peer.id).send(renderPeerHandoffExtractionPrompt({ task, reason: "context-mark", mark })));
        } catch (error) {
          deps.log(`Peer handoff extraction bypassed: ${String(error)}`);
          await finish(slug, contract, state, live, input);
        }
      } catch (error) { deps.log(`Peer handoff ${slug}/${task} deferred: ${String(error)}`); }
    }
    return { notifiedAgentIds };
  };
  /**
   * Owner cancel. Only two states are safe to abandon: a failed successor creation (no successor exists
   * yet) and an Owner-requested extraction still in flight (the outgoing Peer is stopped, not retired).
   * A context-mark extraction is refused — the Peer would cross the mark again at once. The handoff
   * budget counter is never touched.
   */
  const cancel = async (slug: string, task: string, contract: ContractSet, saved: PeerHandoffState | undefined): Promise<HandoffReply> => {
    const seat = `peer:${task}`;
    const shown = readHandoffProgress(deps.stateDir, slug, seat);
    const state: PeerHandoffState = saved?.contractEpochSeq === contract.seq ? saved : { contractEpochSeq: contract.seq, peerHandoffCount: 0, phase: "idle" };
    if (shown && shown.state !== "done" && state.phase === "idle") { writeHandoffProgress(deps.stateDir, slug, null, seat); return { ok: true, progress: null }; } // orphaned display record
    if (!shown || shown.state === "done") return { ok: false, code: "handoff-not-active", error: "There is no Peer handoff to cancel" };
    const failed = shown.state === "failed" && state.phase === "spawning";
    const extracting = state.phase === "extracting" && state.reason === "owner";
    if (state.successorId || (!failed && !extracting)) return { ok: false, code: "handoff-past-cancel", error: "The Peer handoff is past the point where it can be canceled" };
    clear(`${slug}:${task}`);
    rmSync(summaryPath(slug, task), { force: true });
    const outgoingId = state.outgoingId;
    save(slug, task, {
      contractEpochSeq: contract.seq,
      peerHandoffCount: state.peerHandoffCount,
      ...(state.andonCheckpointEpochSeq === undefined ? {} : { andonCheckpointEpochSeq: state.andonCheckpointEpochSeq }),
      ...(state.ownerLane === undefined ? {} : { ownerLane: state.ownerLane }),
      ...(state.ownerLaneExplicit === undefined ? {} : { ownerLaneExplicit: state.ownerLaneExplicit }),
      phase: "idle",
    });
    writeHandoffProgress(deps.stateDir, slug, null, seat);
    if (extracting && outgoingId) {
      // The extraction interrupted the outgoing Peer's turn; one line lets it carry on with its Task.
      try { await bounded(deps.daemon().agents.ref(outgoingId).send("Handoff canceled by the Owner — keep working on your Task.")); } catch { /* an errored seat may reject the note */ }
    }
    return { ok: true, progress: null };
  };
  return {
    async handoff(input: HandoffRequest): Promise<HandoffReply> {
      const task = input.seat?.slice(5) ?? "";
      if (!task || !/^peer:/.test(input.seat ?? "")) return { ok: false, code: "handoff-seat-unavailable", error: "Unknown Peer seat" };
      const projected = projectTask(eventsOf(input.slug), task), contract = projected.contract;
      let state = readOptionalJson(statePath(input.slug, task)) as PeerHandoffState | undefined;
      const current = () => readHandoffProgress(deps.stateDir, input.slug, `peer:${task}`);
      if (input.action === "handover") return { ok: true, progress: current(), ...readPeerHandover(deps.stateDir, input.slug, task) };
      if (!contract) return { ok: false, code: "unknown-task", error: "Task has no Contract" };
      const isNewEpoch = state !== undefined && state.contractEpochSeq !== contract.seq;
      if (input.action === "cancel") return cancel(input.slug, task, contract, state);
      if (!eligible(input.slug, contract)) return { ok: false, code: "peer-task-ineligible", error: "Task is accepted, green, verifying a Claim, or awaiting Lead reply to peer_asked" };
      if (state?.contractEpochSeq !== contract.seq) state = { contractEpochSeq: contract.seq, peerHandoffCount: 0, phase: "idle" };
      const page = await deps.daemon().agents.list({ filter: { includeArchived: false, includeBackground: true } });
      const live = page.entries.map(entry => entry.agent).filter(agent => agent.archivedAt === null);
      if (input.action === "retry" || (input.action === "replaceNow" && current()?.state === "failed")) {
        if (current()?.state !== "failed" || state.phase !== "spawning") return { ok: false, code: "handoff-not-failed", error: "Only a failed handoff can be retried" };
      } else if (input.action === "replaceNow" && state.phase === "extracting") {
        state.forceSubstitute = true; save(input.slug, task, state);
      } else {
        if (state.phase !== "idle") return { ok: false, code: "handoff-in-progress", error: "A Peer handoff is already active" };
        const peer = boundTaskPeers({ stateDir: deps.stateDir, slug: input.slug, task, events: eventsOf(input.slug), live })[0];
        if (!peer) return { ok: false, code: "peer-unavailable", error: "Task has no live Peer" };
        const worktree = factoryOf(input.slug, task).worktreeFor(task);
        if (!worktree) return { ok: false, code: "peer-worktree-unavailable", error: "Task has no worktree" };
        try { worktreeDigest(worktree, contract); } catch (error) { return { ok: false, code: "peer-worktree-unavailable", error: String(error) }; }
        const hasManualLane = input.lane !== undefined;
        const hasQuotaTarget = !hasManualLane && input.reason === "quota-limit" && input.toLane !== undefined;
        const ownerLane = input.lane ?? (input.reason === "quota-limit" ? input.toLane : undefined) ?? state.ownerLane;
        const ownerLaneExplicit = hasManualLane ? true : hasQuotaTarget ? false : state.ownerLaneExplicit;
        const handoffReason = input.reason === "quota-limit" ? "quota-limit" : "owner";
        if (handoffReason === "quota-limit" && (state.quotaHandoffCount ?? 0) >= MAX_QUOTA_HANDOFFS_PER_EPISODE) {
          return { ok: false, code: "quota-handoff-limit", error: "Quota handoff limit reached for this task epoch" };
        }
        const priorHandover = !isNewEpoch ? readPriorHandoverExcerpt([summaryPath(input.slug, task)]) : undefined;
        state = {
          contractEpochSeq: contract.seq,
          peerHandoffCount: state.peerHandoffCount,
          ...(state.quotaHandoffCount !== undefined ? { quotaHandoffCount: state.quotaHandoffCount } : {}),
          ...(state.andonCheckpointEpochSeq === undefined ? {} : { andonCheckpointEpochSeq: state.andonCheckpointEpochSeq }),
          ownerLane,
          ...(ownerLaneExplicit === undefined ? {} : { ownerLaneExplicit }),
          ...(input.toAccountSlot ? { toAccountSlot: input.toAccountSlot } : {}),
          reason: handoffReason,
          phase: "extracting",
          outgoingId: peer.id,
          requestedAt: Date.now(),
          worktree,
          fromLane: snapshotLane(peer),
          toLane: await successorProviderFor(input.slug, task, ownerLane, ownerLaneExplicit),
          localHandoffStamp: fileStamp(join(worktree, ".paseo-peer-handoff.md")),
          forceSubstitute: input.action === "replaceNow",
          ...(priorHandover !== undefined ? { priorHandover } : {}),
        };
        save(input.slug, task, state); rmSync(summaryPath(input.slug, task), { force: true }); progress(input.slug, task, state, "handing-over");
        if (!state.forceSubstitute && peer.status !== "error") {
          arm(input.slug, task, state.requestedAt!, extractionTimeout(state));
          try {
            if (peerIsRunning(peer)) await stopPeer(peer.id, Math.max(1, state.requestedAt! + extractionTimeout(state) - Date.now()));
            if (!eligible(input.slug, contract)) return { ok: false, code: "peer-task-ineligible", error: "A Claim started during handoff" };
            await bounded(deps.daemon().agents.ref(peer.id).send(renderPeerHandoffExtractionPrompt({ task, reason: handoffReason })), Math.max(1, state.requestedAt! + extractionTimeout(state) - Date.now()));
            return { ok: true, progress: current() };
          } catch (error) { deps.log(`Peer Owner extraction bypassed: ${String(error)}`); }
        }
      }
      try { await finish(input.slug, contract, state, live); } catch (error) { deps.log(`Peer handoff deferred: ${String(error)}`); }
      return { ok: true, progress: current() };
    },
    observeProject,
    isExtracting(slug: string, task: string): boolean {
      const state = readOptionalJson(statePath(slug, task)) as PeerHandoffState | undefined;
      return state?.phase === "extracting";
    },
    reset(slug: string) { for (const key of timers.keys()) if (key.startsWith(`${slug}:`)) clear(key); },
    stop() { for (const key of timers.keys()) clear(key); },
  };
}

function fileStamp(path: string): string | null {
  try {
    const stat = statSync(path);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch { return null; }
}

function worktreeDigest(cwd: string, contract: ContractSet): string {
  const git = (args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 5_000, maxBuffer: 1024 * 1024 });
    if (result.status !== 0) throw new Error(`worktree git ${args[0]} failed: ${result.stderr || result.error}`);
    return result.stdout.trim() || "(none)";
  };
  const branch = git(["branch", "--show-current"]);
  if (branch !== taskWorktreeBranch(contract.task)) throw new Error(`unexpected Task worktree branch ${branch}`);
  return [`Worktree: ${cwd}`, `Branch: ${branch}`, `HEAD: ${git(["rev-parse", "HEAD"])}`, `git status --short:\n${git(["status", "--short"])}`, `git log --oneline ${contract.base ?? "HEAD"}..HEAD:\n${git(["log", "--oneline", `${contract.base ?? "HEAD"}..HEAD`])}`].join("\n\n");
}

function snapshotLane(peer: SurfaceAgentSnapshot): string {
  const base = peer.provider.replace(/:[^/]+$/, "");
  const model = peer.model && !base.includes("/") ? `${base}/${peer.model}` : base;
  const thinking = peer.thinkingOptionId ?? peer.provider.match(/:([^/]+)$/)?.[1];
  return thinking ? `${model}:${thinking}` : model;
}

/** Durable handover availability/source survives the transient done progress display. */
export function readPeerHandover(stateDir: string, slug: string, task: string): { text: string; source?: "extracted" | "substitute" } {
  const directory = projectStateDir(stateDir, slug);
  let text = "";
  try { text = readFileSync(join(directory, `peer-handoff-${task}.md`), "utf8"); } catch { /* No handover yet. */ }
  const state = readOptionalJson(join(directory, `peer-handoff-${task}.json`)) as PeerHandoffState | undefined;
  const source = state?.handover ?? (text ? text.startsWith("# Plugin-built handover") ? "substitute" : "extracted" : undefined);
  return { text, source };
}
