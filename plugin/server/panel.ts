import { foldReleaseProgress, type ReleaseProgress } from "./release-progress.ts";
import type { HandoffProgress } from "../shared/handoff.ts";
/**
 * The Project panel's server-side view-model (v0.6.0, ADR 0056 §5): the one
 * projection the workspace panel renders — a summary line, the ordered
 * Needs-you list, seat rows (Supervisor, Lead with its context bar and
 * handoff state, live Peers), the Open Design status, and — when the
 * workspace is not yet a Project — the onboarding readiness. `foldPanel` is
 * pure over its inputs (the fold-purity law view.ts keeps); the two gather
 * helpers below are the filesystem/Git probes the snapshot handler owns.
 * The client only renders what comes out; it never re-derives a state.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentView, BrandStyleArchetypeView, DocsAlignmentView, PanelGateQueueEntry, PanelNeedsYouItem, PanelOpenDesign, PanelPeerRow, PanelSeatRow, PanelSupervisorCandidateRow, PanelTone, PanelUsageWindow, PanelView, PanelProfile, ProductPanelContext, ProjectActivityView, ScopedLaneRef, SeatAllowedAction, ProjectView, TaskView } from "../shared/view.ts";
import { foldProjectUsageSummary, type ModelUsageRow, type ProjectUsageFile, type UsageBuckets } from "./core/usage-status.ts";
import { MAX_ATTEMPTS, type LedgerEvent } from "./core/events.ts";
import { classifySetupActionScope, formatSetupActionLabel, isSetupActionMachineWide, type SetupProposalRecord } from "./core/factory-setup.ts";
import { readBrandStyle, readDesignState } from "./core/design-studio/brand-style.ts";
import { openDesignBundleReady, readOpenDesignLink } from "./core/open-design/open-design-link-state.ts";
import { readProjectSettings } from "./core/project-settings.ts";
import { formatStoreReleasePhaseLabel, type StoreReleaseHoleInfo, type StoreReleaseRunInfo } from "./core/store-release-probe.ts";
import type { RevivableSeatRecord } from "./core/revivable-seats.ts";
import { HANDOFF_EXTRACTION_MAX_SENDS, HANDOFF_EXTRACTION_TIMEOUT_MS, handoffMarkTokens } from "./handoff-limits.ts";

/**
 * How long a `handing_over` handoff may run before the panel calls it stuck:
 * every extraction send's window, times the episode's send cap, plus a minute
 * of slack — past that the runtime's own fuses should have completed it. New in
 * v0.6.0 (the spec left the threshold open; recorded in ADR 0056's review notes).
 */
export const HANDOFF_STUCK_AFTER_MS = HANDOFF_EXTRACTION_TIMEOUT_MS * HANDOFF_EXTRACTION_MAX_SENDS + 60_000;

/** The Lead rotation state machine's three durable states (ADR 0013 §5). */
type RotationState = "normal" | "rotation_pending" | "handing_over";
/** The two standing seats the panel names. */
type SeatRole = "supervisor" | "lead";
type PanelAction = PanelNeedsYouItem["action"];

/** What the Open Design / Factory Design Studio probe found on disk for the Project. */
export interface PanelOpenDesignProbe {
  /** The recorded link (staged `design/open-design-link.json`, else the settings record), or null. */
  link: { projectName: string; syncedAt: string } | null;
  /** Whether the staged design bundle is ready — the sync law's own test (`openDesignBundleReady`). */
  bundlePresent: boolean;
  /** Set when the link record itself could not be read. */
  unreadable: string | null;
  /** Optional Factory Design Studio metadata. */
  source?: "none" | "factory-native" | "open-design-link";
  status?: "not-set" | "draft" | "approved";
  archetype?: BrandStyleArchetypeView | null;
  archetypeLocked?: boolean;
  screenCount?: number;
  changedCount?: number;
  pinCount?: number;
}

export interface PanelInput {
  /** Rollup gathered for this Project: null when absent, undefined when usage is unwired. */
  usage?: ProjectUsageFile | null;
  /** The enriched Project the workspace resolved to, or null when no Project owns the scope. */
  project: ProjectView | null;
  /** Whether the Project has a registration — a git folder alone is not a Project. */
  registered: boolean;
  /** The raw directory the panel is scoped to (the onboarding wizard's folder), or null on the unscoped view. */
  folder: string | null;
  git: { gitRepo: boolean; hasCommits: boolean };
  tasks: readonly TaskView[];
  agents: readonly AgentView[];
  supervisor: AgentView | null;
  lead: AgentView | null;
  /** Titles of the required companion tools that are missing or incomplete. */
  missingPrerequisites: readonly string[];
  openDesign: PanelOpenDesignProbe | null;
  /** The Lead rotation state the registration records (durable even when the Lead is gone), or null when unrecorded. */
  rotationState: RotationState | null;
  /** When the current Lead handoff began (ISO 8601), from the registration. */
  handoffRequestedAt: string | null;
  /**
   * Supervisor-addressed mail waiting in `mailbox.jsonl` with no live
   * Supervisor to receive it (v0.6.1, ADR 0057 §5) — the count the
   * `no-supervisor` Needs-you item carries. 0 when none is held.
   */
  heldSupervisorMailCount: number;
  /**
   * The Project's live Supervisor candidate chats (v0.6.1, ADR 0057 §5) —
   * gathered by the snapshot against `isSupervisorCandidate` and the Project's
   * workspace. Rendered as "Use this chat as Supervisor" rows only while a
   * live Supervisor holds the seat; when the seat is vacant the auto-bind
   * door owns recovery and the fold renders none.
   */
  supervisorCandidates: readonly AgentView[];
  handoffs?: Record<string, HandoffProgress>;
  handovers?: readonly string[];
  peerWatchdogs?: Readonly<Record<string, { pausedByOwner: boolean; pausedAt: string | null; handedBackAt: string | null }>>;
  seatLanes?: Record<"supervisor" | "lead" | "worker", ScopedLaneRef>;
  dispositionLanes?: Partial<Record<"engineer" | "designer" | "architect" | "reviewer" | "scout", string>>;
  dispositionFallbackToWorker?: boolean;
  profile?: PanelProfile;
  gateQueue?: readonly PanelGateQueueEntry[];
  setupProposal?: SetupProposalRecord | null;
  storeRelease?: { lastRun: StoreReleaseRunInfo | null; activeHole: StoreReleaseHoleInfo | null } | null;
  latestDirective?: { text: string; ts: string; resolvedByReport: boolean } | null;
  release?: ReleaseProgress;
  lastRelease?: { version: string; tag: string; ts: string } | null;
  ledgerEvents?: readonly LedgerEvent[];
  product?: ProductPanelContext | null;
  revivableSeats?: { supervisor?: RevivableSeatRecord | null; lead?: RevivableSeatRecord | null };
  revivablePeers?: Readonly<Record<string, RevivableSeatRecord>>;
  docsAlignment?: DocsAlignmentView | null;
  now: number;
}

// ---- the gather helpers ---------------------------------------------------------------------

/** Is `folder` a Git repository, and does it hold a commit — answered by Git, never by writing. */
export function inspectGitReadiness(folder: string | null): { gitRepo: boolean; hasCommits: boolean } {
  if (folder === null || !existsSync(folder)) return { gitRepo: false, hasCommits: false };
  const git = (args: string[]): boolean => {
    try {
      execFileSync("git", args, { cwd: folder, stdio: ["ignore", "ignore", "ignore"], timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  };
  if (!git(["rev-parse", "--git-dir"])) return { gitRepo: false, hasCommits: false };
  return { gitRepo: true, hasCommits: git(["rev-parse", "--verify", "HEAD"]) };
}

/** Reads the Project's Open Design link and Factory Design Studio state on disk. */
export function probeOpenDesign(stateDir: string, slug: string, root: string): PanelOpenDesignProbe {
  let link: { projectName: string; syncedAt: string } | null = null;
  try {
    const staged = readOpenDesignLink(root);
    if (staged !== undefined) link = { projectName: staged.projectName, syncedAt: staged.syncedAt };
  } catch (error) {
    return { link: null, bundlePresent: false, unreadable: error instanceof Error ? error.message : String(error) };
  }
  if (link === null) {
    try {
      const recorded = readProjectSettings(stateDir, slug).openDesignLink;
      if (recorded !== undefined) link = { projectName: recorded.projectName, syncedAt: recorded.syncedAt };
    } catch {
      // a damaged settings record is not an Open Design verdict
    }
  }
  const bundlePresent = openDesignBundleReady(root);
  const brandStyle = readBrandStyle(root);
  const designState = readDesignState(root);
  let screenCount: number | undefined;
  try {
    const manifestPath = join(root, "design", "design-manifest.json");
    if (existsSync(manifestPath)) {
      const m = JSON.parse(readFileSync(manifestPath, "utf8")) as { screens?: unknown[] };
      if (Array.isArray(m.screens)) screenCount = m.screens.length;
    }
  } catch {
    // ignore malformed manifest during read-only probe
  }
  const source: PanelOpenDesignProbe["source"] = link !== null
    ? designState?.source === "factory-native"
      ? "factory-native"
      : "open-design-link"
    : brandStyle !== undefined || designState !== undefined || bundlePresent
      ? "factory-native"
      : "none";
  const status: PanelOpenDesignProbe["status"] = designState !== undefined
    ? designState.status
    : link !== null
      ? "approved"
      : bundlePresent
        ? "draft"
        : "not-set";
  const changedCount = designState?.changedScreens?.filter((c) => c.change === "new" || c.change === "modified").length ?? 0;
  const pinCount = designState?.pins?.filter((p) => !p.resolved).length ?? 0;
  return {
    link,
    bundlePresent,
    unreadable: null,
    source,
    status,
    archetype: brandStyle?.archetype ?? null,
    archetypeLocked: brandStyle?.locked ?? false,
    ...(screenCount !== undefined ? { screenCount } : {}),
    changedCount,
    pinCount,
  };
}

// ---- the fold -------------------------------------------------------------------------------

function statusOf(agent: AgentView): { label: string; tone: PanelTone } {
  if (agent.status === "error") return { label: "error", tone: "error" };
  if (agent.attentionReason === "permission") return { label: "waiting for permission", tone: "waiting" };
  if (agent.status === "running") return { label: "working", tone: "normal" };
  if (agent.status === "idle") return { label: "idle", tone: "normal" };
  if (agent.status === "initializing") return { label: "starting", tone: "normal" };
  return { label: agent.status, tone: "normal" };
}

function modelOf(agent: AgentView): string | null {
  const base = agent.model ?? agent.provider;
  if (base === "") return null;
  return agent.thinking !== undefined && agent.thinking !== null && agent.thinking !== "" ? `${base} · ${agent.thinking}` : base;
}

const seatName = (role: SeatRole): string => (role === "supervisor" ? "Supervisor" : "Lead");

/** The one "Open <seat>" action every Needs-you item that points at a live seat carries. */
function openSeatAction(role: SeatRole, agent: AgentView): PanelAction {
  return { kind: "open-agent", agentId: agent.id, label: `Open ${seatName(role)}` };
}

/** With neither seat live there is no conversation to open — the only way forward is to start the Supervisor. */
const START_SUPERVISOR_ACTION: PanelAction = { kind: "start-supervisor", label: "Start Supervisor" };

function contextOf(role: "supervisor" | "lead" | "peer", agent: AgentView) {
  const used = agent.contextUsedTokens ?? null;
  const mark = agent.markTokens ?? handoffMarkTokens(role, agent.contextMaxTokens);
  return { state: used === null ? "unknown" as const : "used" as const, usedTokens: used, markTokens: mark, label: used === null ? "context unknown" : `${Math.round(used / 1000)}k / ${Math.round(mark / 1000)}k`, fraction: used === null ? null : Math.min(1, used / mark) };
}

/**
 * Owner cancel by seat runtime: every seat can back out of a failed handoff (no successor exists yet);
 * a live extraction can be abandoned for the Supervisor and an Owner-requested Peer handoff, never for
 * the Lead (its rotation machine only cancels while scheduled) or a context-mark Peer extraction.
 */
function handoffCancelable(handoff: HandoffProgress): boolean {
  if (handoff.state === "scheduled" || handoff.state === "failed") return true;
  if (handoff.state !== "handing-over") return false;
  return handoff.seat === "supervisor" || (handoff.seat.startsWith("peer:") && handoff.reason === "owner");
}

/** Progress action projection also covers handoffs whose outgoing Peer has disappeared. */
function handoffActions(handoff: HandoffProgress | null, handoverAvailable: boolean): SeatAllowedAction[] {
  const actions: SeatAllowedAction[] = [];
  if (handoff?.state === "scheduled") actions.push("hand-off-now", "cancel");
  if (handoff && ["handing-over", "substitute", "creating-successor", "failed"].includes(handoff.state)) actions.push("replace-now");
  if (handoff?.state === "failed") actions.push("retry");
  if (handoff && handoffCancelable(handoff) && handoff.state !== "scheduled") actions.push("cancel");
  if (handoverAvailable || handoff?.state === "done") actions.push("view-handover");
  return actions;
}

function seatFields(
  role: "supervisor" | "lead" | "peer",
  agent: AgentView | null,
  lane: ScopedLaneRef,
  progress?: HandoffProgress,
  handoverAvailable = false,
) {
  const handoff = progress ?? agent?.handoffProgress ?? null;
  const allowedActions = [...new Set<SeatAllowedAction>([
    ...(agent ? ["switch-model", "hand-off-now"] as const : []),
    ...handoffActions(handoff, handoverAvailable || agent?.handoverAvailable === true),
  ])];
  const active = handoff && handoff.state !== "done";
  return { lane: active ? { ...handoff.fromLane, scope: lane.scope } : agent?.lane ?? lane, pendingLane: active && handoff.reason === "provider-change" ? { ...handoff.toLane, scope: lane.scope } : agent?.pendingLane ?? null, markTokens: agent?.markTokens ?? handoffMarkTokens(role, agent?.contextMaxTokens), handoff, allowedActions };
}

const fallbackLane: ScopedLaneRef = { provider: "", model: "", scope: "machine" };
function seatRow(role: SeatRole, agent: AgentView | null, input: PanelInput): PanelSeatRow {
  const baseFields = seatFields(role, agent, input.seatLanes?.[role] ?? fallbackLane, input.handoffs?.[role], input.handovers?.includes(role));
  const sharedSupervisor = role === "supervisor" && input.product != null;
  const fields = sharedSupervisor
    ? {
        ...baseFields,
        lane: { ...baseFields.lane, sharedByProduct: true },
        pendingLane: baseFields.pendingLane ? { ...baseFields.pendingLane, sharedByProduct: true } : null,
      }
    : baseFields;
  if (agent === null) {
    const revivableSeat = input.revivableSeats?.[role] ?? null;
    if (revivableSeat !== null) {
      const handoverAvailable =
        input.handovers?.includes(role) === true || fields.allowedActions.includes("view-handover");
      const allowedActions: SeatAllowedAction[] = [
        ...new Set<SeatAllowedAction>([
          ...fields.allowedActions,
          ...(handoverAvailable ? (["view-handover"] as const) : []),
          "reopen",
        ]),
      ];
      return {
        ...fields,
        allowedActions,
        role,
        vacant: true,
        agentId: null,
        statusLabel: "Closed · Revivable",
        tone: "waiting",
        model: null,
        hint: "Session closed — reopen to resume where it left off.",
        context: null,
        revivable: true,
        revivableAgentId: revivableSeat.agentId,
      };
    }
    return { ...fields, role, vacant: true, agentId: null, statusLabel: "vacant", tone: "normal", model: null, hint: role === "supervisor" ? "No Supervisor is running." : "No Lead is running — ask your Supervisor.", context: null };
  }
  const status = statusOf(agent);
  return {
    ...fields,
    role,
    vacant: false,
    agentId: agent.id,
    statusLabel: status.label,
    tone: status.tone,
    model: modelOf(agent),
    hint: status.tone === "error" ? (agent.lastError ?? null) : null,
    context: contextOf(role, agent),
    ...(agent.backgroundWorkCount === undefined ? {} : { backgroundWorkCount: agent.backgroundWorkCount }),
    ...(agent.accountSlot !== undefined ? { accountSlot: agent.accountSlot } : {}),
  };
}

/**
 * The Supervisor candidate rows (v0.6.1, ADR 0057 §5): a candidate chat only
 * carries an adopt row while a live Supervisor holds the seat — the Owner
 * chooses between them ("Use this chat as Supervisor", `factory.supervisor.adopt`).
 * With the seat vacant the auto-bind door binds the first candidate session
 * itself, so there is nothing to choose and no row renders.
 */
function supervisorCandidateRows(input: PanelInput): PanelSupervisorCandidateRow[] {
  if (input.supervisor === null) return [];
  return input.supervisorCandidates.map((agent) => {
    const status = statusOf(agent);
    return {
      allowedActions: ["adopt"],
      agentId: agent.id,
      title: agent.title,
      statusLabel: status.label,
      tone: status.tone,
      model: modelOf(agent),
    };
  });
}

/** Live Peers: task-bound agents that are neither seat, whose Task is still open. */
function peerRows(input: PanelInput): PanelPeerRow[] {
  const taskByName = new Map(input.tasks.map((task) => [task.task, task]));
  const queueByTask = new Map<string, PanelGateQueueEntry>();
  for (const entry of input.gateQueue ?? []) {
    const existing = queueByTask.get(entry.task);
    if (existing === undefined || (existing.status !== "running" && entry.status === "running")) {
      queueByTask.set(entry.task, entry);
    }
  }
  const rows: PanelPeerRow[] = [];
  const seenTasks = new Set<string>();
  for (const agent of input.agents) {
    if (agent.seat === "lead" || agent.seat === "supervisor" || agent.id === input.supervisor?.id || agent.id === input.lead?.id || agent.task === null) continue;
    const task = taskByName.get(agent.task);
    if (task !== undefined && (task.status === "accepted" || task.status === "closed")) continue;
    seenTasks.add(agent.task);
    const status = statusOf(agent);
    const matchedQueue = queueByTask.get(agent.task);
    const watchdog = input.peerWatchdogs?.[agent.task];
    const pausedByOwner = watchdog?.pausedByOwner === true;

    rows.push({
      ...seatFields("peer", agent, input.seatLanes?.worker ?? fallbackLane, input.handoffs?.[`peer:${agent.task}`], input.handovers?.includes(`peer:${agent.task}`)),
      role: "peer",
      context: contextOf("peer", agent),
      agentId: agent.id,
      task: agent.task,
      title: `Peer · ${agent.task}`,
      disposition: task?.disposition ?? "engineer",
      statusLabel: pausedByOwner ? "paused by owner" : status.label,
      tone: pausedByOwner ? "waiting" : status.tone,
      model: modelOf(agent),
      ...(agent.backgroundWorkCount === undefined ? {} : { backgroundWorkCount: agent.backgroundWorkCount }),
    ...(agent.accountSlot !== undefined ? { accountSlot: agent.accountSlot } : {}),
      ...(matchedQueue === undefined ? {} : { gateQueue: matchedQueue }),
      ...(pausedByOwner
        ? {
            pausedByOwner: true,
            pausedAt: watchdog.pausedAt,
            canResume: agent.status !== "error",
            canHandBackToLead: true,
          }
        : {}),
    });
  }
  if (input.revivablePeers !== undefined) {
    const workerLane = input.seatLanes?.worker ?? fallbackLane;
    const peerMark = handoffMarkTokens("peer", null);
    for (const [taskKey, revivablePeer] of Object.entries(input.revivablePeers).sort(([a], [b]) => a.localeCompare(b))) {
      if (seenTasks.has(taskKey)) continue;
      const task = taskByName.get(taskKey);
      if (task !== undefined && (task.status === "accepted" || task.status === "closed")) continue;
      const matchedQueue = queueByTask.get(taskKey);
      const basePeerFields = seatFields(
        "peer",
        null,
        workerLane,
        input.handoffs?.[`peer:${taskKey}`],
        input.handovers?.includes(`peer:${taskKey}`),
      );
      const allowedActions: SeatAllowedAction[] = [
        ...new Set<SeatAllowedAction>([...basePeerFields.allowedActions, "reopen"]),
      ];
      const modelBase = revivablePeer.model ?? (revivablePeer.provider || null);
      const model =
        modelBase === null
          ? null
          : revivablePeer.thinkingOptionId != null && revivablePeer.thinkingOptionId !== ""
            ? `${modelBase} · ${revivablePeer.thinkingOptionId}`
            : modelBase;
      rows.push({
        ...basePeerFields,
        markTokens: peerMark,
        allowedActions,
        role: "peer",
        context: {
          state: "unknown",
          usedTokens: null,
          markTokens: peerMark,
          label: "context unknown",
          fraction: null,
        },
        agentId: revivablePeer.agentId,
        task: taskKey,
        title: `Peer · ${taskKey}`,
        disposition: task?.disposition ?? "engineer",
        statusLabel: "Closed · Revivable",
        tone: "waiting",
        model,
        ...(matchedQueue === undefined ? {} : { gateQueue: matchedQueue }),
        revivable: true,
        canReopen: true,
        canHandBackToLead: true,
        wasRunningAtArchive: revivablePeer.wasRunningAtArchive,
      });
    }
  }
  return rows;
}

/**
 * A seat is stuck when the daemon reports it errored or parked on a permission
 * prompt. Known limitation (ADR 0056 consequences): there is no hung-or-idle
 * detection — the snapshot carries no per-agent last-activity time, and an idle
 * Lead is legitimately idle between dispatches, so no idle-too-long rule is guessed.
 */
function seatStuckItems(role: SeatRole, agent: AgentView | null): PanelNeedsYouItem[] {
  if (agent === null) return [];
  const name = seatName(role);
  const waiting = agent.attentionReason === "permission";
  if (agent.status !== "error" && !waiting) return [];
  return [
    {
      key: `seat-stuck:${role}`,
      kind: "seat-stuck",
      title: agent.status === "error" ? `${name} errored` : `${name} is waiting on a permission prompt`,
      detail: agent.status === "error" ? (agent.lastError ?? null) : null,
      action: openSeatAction(role, agent),
    },
  ];
}

/**
 * The Owner-readable gloss of each `needs_human` reason code; an unknown code
 * passes through verbatim. The prose is new in v0.6.0 (the spec left the wording
 * open); keep it one plain sentence per code.
 */
const NEEDS_HUMAN_GLOSS: Readonly<Record<string, string>> = {
  "denied-again": "The Peer was denied again after a re-poke.",
  "silent-after-repoke": "The Peer stayed silent after a re-poke.",
  "attempt-ceiling": "The Task reached its attempt ceiling.",
  "died-after-respawn": "The Peer died again after a respawn.",
  "stalled-life-signal": "The Peer stalled with no timeline progress after a recovery nudge.",
};

function needsYou(input: PanelInput): PanelNeedsYouItem[] {
  // The Owner decides through the Supervisor; the Lead is the fallback while no Supervisor lives.
  const deciderAction: PanelAction =
    input.supervisor !== null
      ? openSeatAction("supervisor", input.supervisor)
      : input.lead !== null
        ? openSeatAction("lead", input.lead)
        : input.revivableSeats?.supervisor != null
          ? { kind: "reopen-seat", seat: "supervisor", label: "Reopen Supervisor" }
          : input.revivableSeats?.lead != null
            ? { kind: "reopen-seat", seat: "lead", label: "Reopen Lead" }
            : START_SUPERVISOR_ACTION;
  const items: PanelNeedsYouItem[] = [];
  if (input.setupProposal != null) {
    const proposal = input.setupProposal;
    items.push({
      key: `setup-proposal:${proposal.id}`,
      kind: "setup-proposal",
      title:
        proposal.status === "failed"
          ? "Setup Proposal failed"
          : proposal.status === "applying"
            ? "Applying Setup Proposal…"
            : "Setup Proposal awaiting approval",
      detail: proposal.reason,
      action: {
        kind: "setup-proposal",
        label: proposal.status === "failed" ? "Retry" : proposal.status === "applying" ? "Applying…" : "Approve & Apply",
      },
      setupProposal: {
        id: proposal.id,
        actionsHash: proposal.actionsHash,
        status: proposal.status,
        reason: proposal.reason,
        actions: proposal.steps.map((step) => ({
          label: formatSetupActionLabel(step.action),
          machineWide: isSetupActionMachineWide(step.action),
          scope: classifySetupActionScope(step.action),
          status: step.status,
          ...(step.action.kind === "publish_github_private" ? { visibility: "PRIVATE" as const } : {}),
          ...(step.action.kind === "connect_github_origin"
            ? { visibility: "PRIVATE" as const, visibilityVerified: true }
            : {}),
          ...(step.summary !== undefined && step.summary !== "" ? { summary: step.summary } : {}),
          ...(step.error !== undefined ? { error: step.error } : {}),
        })),
        warnings: proposal.warnings ? [...proposal.warnings] : [],
      },
    });
  }
  if (input.storeRelease?.activeHole != null) {
    const hole = input.storeRelease.activeHole;
    const isAssetStudioHole = hole.kind === "store-assets-approval";
    const studioAction: PanelAction = {
      kind: "open-asset-studio",
      label: "Open Asset Studio",
      runId: hole.runId,
      ...(hole.recommendedTab !== undefined ? { tab: hole.recommendedTab } : {}),
    };
    const holeAction: PanelAction =
      input.supervisor !== null
        ? openSeatAction("supervisor", input.supervisor)
        : input.lead !== null
          ? openSeatAction("lead", input.lead)
          : isAssetStudioHole
            ? studioAction
            : { kind: "open-release-lab", label: "Open Release Lab" };
    const holeSecondaryAction: PanelAction | undefined =
      isAssetStudioHole && holeAction.kind === "open-agent" ? studioAction : undefined;
    const detailParts = [`Phase ${hole.phase}`, `Run ${hole.runId}`];
    if (isAssetStudioHole) {
      const shotCount = hole.rawShots?.length ?? 0;
      const candCount = hole.candidatesFound ?? 0;
      detailParts.push(`${shotCount} shots`, `${candCount} candidates`);
    }
    items.push({
      key: `store-release-hole:${hole.runId}`,
      kind: "store-release-hole",
      title: `Store release paused · ${hole.kind}`,
      detail: detailParts.join(" · "),
      action: holeAction,
      ...(holeSecondaryAction !== undefined ? { secondaryAction: holeSecondaryAction } : {}),
    });
  }
  const blocked = input.tasks.filter(t=>t.pendingLanding);
  if (blocked.length) {
    const names = blocked.map(t=>t.task).join(", ");
    const reasons = [...new Set(blocked.map(t=>t.landingNote?.split(" — ")[0]).filter(Boolean))];
    items.push({key:"merge-blocked",kind:"merge-blocked",title:`Merge blocked · ${names}`,
      detail:`${blocked.length} approved, pending integration. Release paused. ${reasons.join(" · ")}. Retry uses an isolated checkout and retains unresolved work.`,
      action:{kind:"retry-integration",label:"Retry integration"}});
  }
  for (const task of input.tasks) {
    if (task.status !== "needs-human") continue;
    items.push({ key: `needs-human:${task.task}`, kind: "needs-human", title: `${task.task} needs your decision`, detail: task.needsHumanReason === null ? null : (NEEDS_HUMAN_GLOSS[task.needsHumanReason] ?? task.needsHumanReason), action: deciderAction });
  }
  for (const task of input.tasks) {
    if (task.status !== "red" || task.attempts.length < MAX_ATTEMPTS) continue;
    const last = task.attempts.at(-1);
    items.push({
      key: `attempt-ceiling:${task.task}`,
      kind: "attempt-ceiling",
      title: `${task.task} stayed red after ${task.attempts.length} attempts`,
      detail: last?.note ?? null,
      action: deciderAction,
    });
  }
  const supervisor = input.supervisor;
  const mark = supervisor?.markTokens ?? handoffMarkTokens("supervisor", supervisor?.contextMaxTokens);
  if (supervisor && supervisor.contextUsedTokens != null && supervisor.contextUsedTokens >= mark && (!supervisor.handoffProgress || supervisor.handoffProgress.state === "done")) {
    items.push({ key: "supervisor-near-mark", kind: "supervisor-near-mark", title: "Supervisor is near its handoff mark", detail: "Hand off when you are ready to continue in a fresh chat.", action: { kind: "handoff-supervisor", label: "Hand off now" } });
  }
  for (const handoff of handoffsOf(input)) {
    if (handoff?.state !== "failed") continue;
    const label = handoff.seat.startsWith("peer:") ? `Peer · ${handoff.seat.slice(5)}` : handoff.seat === "lead" ? "Lead" : "Supervisor";
    items.push({ key: `handoff-failed:${handoff.seat}`, kind: "handoff-failed", title: `${label} handoff failed`, detail: handoff.failure ?? null, action: { kind: "retry-handoff", seat: handoff.seat, label: "Try again" } });
  }
  items.push(...seatStuckItems("supervisor", input.supervisor), ...seatStuckItems("lead", input.lead));
  // v0.6.1 (ADR 0057 §5): Supervisor-addressed mail holds when no live
  // Supervisor exists — the plugin never creates one — so the Owner sees the
  // hold and how many reports wait. Start Supervisor is the one action (the
  // client renders the desktop-only hint for it on mobile).
  if (input.supervisor === null && input.heldSupervisorMailCount > 0) {
    const count = input.heldSupervisorMailCount;
    if (input.revivableSeats?.supervisor != null) {
      items.push({
        key: "no-supervisor",
        kind: "no-supervisor",
        title: `Supervisor closed · ${count} ${count === 1 ? "report" : "reports"} waiting`,
        detail: null,
        action: { kind: "reopen-seat", seat: "supervisor", label: "Reopen Supervisor" },
      });
    } else {
      items.push({
        key: "no-supervisor",
        kind: "no-supervisor",
        title: `No Supervisor · ${count} ${count === 1 ? "report" : "reports"} waiting`,
        detail: null,
        action: START_SUPERVISOR_ACTION,
      });
    }
  }
  if ((input.rotationState ?? input.lead?.rotationState) === "handing_over" && input.handoffs?.lead?.state !== "failed") {
    const since = input.handoffRequestedAt === null ? Number.NaN : Date.parse(input.handoffRequestedAt);
    const lost = input.lead === null || input.lead.status === "error";
    if (lost || (Number.isFinite(since) && input.now - since > HANDOFF_STUCK_AFTER_MS)) {
      items.push({
        key: "handoff-stuck",
        kind: "handoff-stuck",
        title: "Lead handoff is stuck",
        detail: lost ? "The outgoing Lead is gone before the handoff finished." : "The handoff has run past its extraction window.",
        // The Lead while it lives, else the Supervisor that will dispatch the next one, else start a Supervisor.
        action: input.lead !== null ? openSeatAction("lead", input.lead) : input.supervisor !== null ? openSeatAction("supervisor", input.supervisor) : START_SUPERVISOR_ACTION,
      });
    }
  }
  if (input.missingPrerequisites.length > 0) {
    items.push({
      key: "prerequisites",
      kind: "prerequisites",
      title: "Required skills & tools are missing",
      detail: input.missingPrerequisites.join(", "),
      action: { kind: "install-prerequisites", label: "Install" },
    });
  }
  const design = openDesignOf(input.openDesign);
  if (design?.state === "broken") {
    items.push({ key: "open-design-broken", kind: "open-design-broken", title: "Open Design link is broken", detail: design.detail, action: { kind: "sync-open-design", label: "Sync again" } });
  } else if (design?.source === "factory-native" && design.status === "draft" && input.openDesign?.bundlePresent) {
    const changedSuffix = (design.changedCount ?? 0) > 0 ? ` · ${design.changedCount} changed/new` : "";
    const pinSuffix = (design.pinCount ?? 0) > 0 ? ` · ${design.pinCount} pin(s)` : "";
    items.push({
      key: "design-draft-review",
      kind: "design-draft-review",
      title: "Design draft ready for preview & approval",
      detail: `${design.screenCount ?? 0} screen(s)${changedSuffix}${pinSuffix} awaiting review in Factory Design Studio.`,
      action: { kind: "open-design-studio", label: "Open Design Studio" },
    });
  }
  return items;
}

function openDesignOf(probe: PanelOpenDesignProbe | null): PanelOpenDesign | null {
  if (probe === null) return null;
  if (probe.unreadable !== null) return { state: "broken", projectName: null, syncedAt: null, detail: `The link record could not be read: ${probe.unreadable}` };
  const extras = {
    ...(probe.source !== undefined ? { source: probe.source } : {}),
    ...(probe.status !== undefined ? { status: probe.status } : {}),
    ...(probe.archetype !== undefined ? { archetype: probe.archetype } : {}),
    ...(probe.archetypeLocked !== undefined ? { archetypeLocked: probe.archetypeLocked } : {}),
    ...(probe.screenCount !== undefined ? { screenCount: probe.screenCount } : {}),
    ...(probe.changedCount !== undefined ? { changedCount: probe.changedCount } : {}),
    ...(probe.pinCount !== undefined ? { pinCount: probe.pinCount } : {}),
  };
  if (probe.link === null) {
    if (probe.source === "factory-native" && (probe.bundlePresent || probe.archetype != null || probe.status === "draft" || probe.status === "approved")) {
      return {
        state: probe.bundlePresent ? "linked" : "unlinked",
        projectName: "Factory Design Studio",
        syncedAt: null,
        detail: null,
        ...extras,
      };
    }
    return { state: "unlinked", projectName: null, syncedAt: null, detail: null, ...extras };
  }
  if (!probe.bundlePresent) return { state: "broken", projectName: probe.link.projectName, syncedAt: probe.link.syncedAt, detail: "The staged design files are missing — sync the design again.", ...extras };
  return { state: "linked", projectName: probe.link.projectName, syncedAt: probe.link.syncedAt, detail: null, ...extras };
}

function cleanActivityLine(raw: string | null | undefined, maxLen = 110): string | null {
  if (typeof raw !== "string") return null;
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const cleaned = line
      .replace(/^#+\s*/, "")
      .replace(/^[-*]\s+/, "")
      .replace(/`/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned === "" || /^1\.\s*Bounded Outcome$/i.test(cleaned)) continue;
    return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1).trimEnd()}…` : cleaned;
  }
  return null;
}

function extractBoundedOutcomeHeadline(description: string | null | undefined): string | null {
  if (typeof description !== "string" || description.trim() === "") return null;
  const match = /(?:^|\n)#{1,3}\s*1\.\s*Bounded Outcome[^\n]*\n+([^\n#]+)/i.exec(description);
  if (match?.[1]) {
    const cleaned = cleanActivityLine(match[1]);
    if (cleaned !== null) return cleaned;
  }
  return cleanActivityLine(description);
}

const STORE_PLATFORM_LABEL: Readonly<Record<string, string>> = {
  android: "Android",
  ios: "iOS",
  expo: "Expo",
};

function formatStoreReleaseTitle(run: StoreReleaseRunInfo): string {
  const act = run.playbook === "submit-production" ? "Production" : "Staging";
  const ver = run.versionName ? ` v${run.versionName}` : "";
  const platforms =
    run.platforms.length > 0
      ? ` (${run.platforms.map((p) => STORE_PLATFORM_LABEL[p] ?? p).join(", ")})`
      : "";
  return `${act}${ver}${platforms}`;
}

export function summarizeStoreReleasePhase(run: StoreReleaseRunInfo): {
  phaseTag: string;
  badgeLabel: string;
  detail: string | null;
} {
  const phases = (run.phases ?? []).filter((phase) => phase.state !== "skipped");
  const total = phases.length;
  const remoteIdx = phases.findIndex(
    (phase) => phase.state === "waiting-async" && phase.remoteDispatch != null,
  );
  if (remoteIdx !== -1) {
    const remote = phases[remoteIdx]!.remoteDispatch!;
    const fromIdx = remote.fromPhase ? phases.findIndex((p) => p.id === remote.fromPhase) : remoteIdx;
    const toIdx = remote.toPhase ? phases.findIndex((p) => p.id === remote.toPhase) : remoteIdx;
    const startNum = (fromIdx >= 0 ? fromIdx : remoteIdx) + 1;
    const endNum = (toIdx >= 0 ? toIdx : startNum - 1) + 1;
    const rangeTag = endNum > startNum ? `Ph ${startNum}–${endNum}` : `Ph ${startNum}/${total}`;
    const fromLabel = fromIdx >= 0 ? phases[fromIdx]!.label : formatStoreReleasePhaseLabel(remote.fromPhase ?? "");
    const toLabel = toIdx >= 0 ? phases[toIdx]!.label : formatStoreReleasePhaseLabel(remote.toPhase ?? "");
    return {
      phaseTag: `${rangeTag} · GH Actions`,
      badgeLabel: `Releasing · ${rangeTag}`,
      detail:
        endNum > startNum
          ? `Running on GitHub Actions (${fromLabel} → ${toLabel})`
          : `Running on GitHub Actions (${fromLabel})`,
    };
  }
  const holeIdx = phases.findIndex((phase) => phase.state === "paused-hole");
  if (holeIdx !== -1) {
    const label = phases[holeIdx]!.label;
    return {
      phaseTag: `Hole · ${label}`,
      badgeLabel: "Release · Hole",
      detail: `Paused at ${label}`,
    };
  }
  const activeIdx = phases.findIndex(
    (phase) => phase.state === "running" || phase.state === "waiting-async",
  );
  if (activeIdx !== -1) {
    const label = phases[activeIdx]!.label;
    const num = activeIdx + 1;
    return {
      phaseTag: `Ph ${num}/${total} · ${label}`,
      badgeLabel: `Releasing · Ph ${num}/${total}`,
      detail: `Phase ${num}/${total}: ${label}`,
    };
  }
  return {
    phaseTag: run.playbook,
    badgeLabel: run.status === "paused-hole" ? "Release · Hole" : "Releasing",
    detail: run.executionTarget === "github-actions" ? "Running on GitHub Actions" : null,
  };
}

function latestReleaseMilestone(
  input: PanelInput,
): { version: string; tag: string; ts: string } | null {
  if (input.lastRelease != null) return input.lastRelease;
  const events = input.ledgerEvents ?? [];
  const resetIdx = events.findLastIndex((e) => (e as { event: string }).event === "project_reset");
  const active = events.slice(resetIdx + 1);
  for (let i = active.length - 1; i >= 0; i--) {
    const evt = active[i]!;
    if (evt.event === "release_published") {
      return { version: evt.version, tag: evt.tag, ts: evt.ts };
    }
  }
  return null;
}

function latestAcceptedMilestone(
  input: PanelInput,
): { task: string; ts: string; headline: string | null } | null {
  const events = input.ledgerEvents ?? [];
  if (events.length > 0) {
    const resetIdx = events.findLastIndex((e) => (e as { event: string }).event === "project_reset");
    const active = events.slice(resetIdx + 1);
    for (let i = active.length - 1; i >= 0; i--) {
      const evt = active[i]!;
      if (evt.event === "attempt_accepted" && evt.landing !== "pending-conflict") {
        const taskView = input.tasks.find((t) => t.task === evt.task);
        return {
          task: evt.task,
          ts: evt.ts,
          headline: extractBoundedOutcomeHeadline(taskView?.description),
        };
      }
    }
  }
  let best: { task: string; ts: string; headline: string | null; ms: number } | null = null;
  for (const task of input.tasks) {
    if (task.status !== "accepted" || task.pendingLanding) continue;
    const latestTs = task.attempts.reduce<string | null>((acc, att) => att.verdictAt ?? att.claimedAt ?? acc, null);
    if (latestTs === null) continue;
    const ms = Date.parse(latestTs);
    if (!Number.isFinite(ms)) continue;
    if (best === null || ms > best.ms) {
      best = { task: task.task, ts: latestTs, headline: extractBoundedOutcomeHeadline(task.description), ms };
    }
  }
  return best === null ? null : { task: best.task, ts: best.ts, headline: best.headline };
}

function parseIsoMsSafe(iso: string | null | undefined): number {
  if (typeof iso !== "string" || iso.trim() === "") return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** Projects one deterministic single-focus `Project activity` summary (ADR 0079). */
export function foldProjectActivity(
  input: PanelInput,
  peers: readonly PanelPeerRow[],
): ProjectActivityView | null {
  const run = input.storeRelease?.lastRun ?? null;
  const hole = input.storeRelease?.activeHole ?? null;

  // 1. Active Store release (`running` or `paused-hole`)
  if (run !== null && (run.status === "running" || run.status === "paused-hole")) {
    const { phaseTag, badgeLabel, detail } = summarizeStoreReleasePhase(run);
    const title = formatStoreReleaseTitle(run);
    return {
      kind: "store-release",
      headline: `${title} · ${phaseTag}`,
      detail: hole !== null ? `Paused at ${hole.phase} (${hole.kind})` : detail,
      tone: run.status === "paused-hole" ? "waiting" : "normal",
      sinceAt: run.createdAt,
      updatedAt: run.updatedAt,
      badgeLabel,
      storeReleaseRun: run,
      storeReleaseHole: hole,
    };
  }

  if (input.release && (!input.release.deployment || (!peers.length && !input.gateQueue?.length)))
    return foldReleaseProgress(input.release, input.ledgerEvents ?? [], input.gateQueue ?? [], input.now);

  // 2. Active Serial Wave (open Peer or active/queued Gate)
  const queueEntries = input.gateQueue ?? [];
  const primaryPeer =
    peers.find((p) => p.gateQueue?.status === "running") ??
    peers.find((p) => p.statusLabel === "working" || p.statusLabel === "starting") ??
    peers[0];
  const primaryQueue =
    queueEntries.find((q) => q.status === "running") ?? queueEntries[0];

  if (primaryPeer !== undefined || primaryQueue !== undefined) {
    const taskId = primaryPeer?.task ?? primaryQueue!.task;
    const taskView = input.tasks.find((t) => t.task === taskId);
    const outcome = extractBoundedOutcomeHeadline(taskView?.description);
    const gate = primaryPeer?.gateQueue ?? primaryQueue ?? null;
    const detail =
      gate !== null
        ? gate.status === "running"
          ? `Gate running · Attempt ${gate.attempt}`
          : gate.paused
            ? `Gate paused (#${gate.position})`
            : `Gate queued (#${gate.position})`
        : primaryPeer !== undefined
          ? `Peer ${primaryPeer.statusLabel}${taskView?.currentAttempt ? ` · Attempt ${taskView.currentAttempt}` : ""}`
          : null;
    const openAttempt = taskView?.attempts.find((att) => att.open);
    const sinceAt = gate?.startedAt ?? gate?.queuedAt ?? openAttempt?.claimedAt ?? null;
    return {
      kind: "wave",
      headline: outcome !== null ? `${taskId} — ${outcome}` : taskId,
      detail,
      tone: gate?.paused || primaryPeer?.tone === "waiting" ? "waiting" : primaryPeer?.tone === "error" ? "error" : "normal",
      sinceAt,
      updatedAt: sinceAt,
      badgeLabel: gate?.status === "running" ? "Gate running" : null,
      storeReleaseRun: null,
      storeReleaseHole: null,
    };
  }

  // 3. Active directive (Lead working/starting or holding queued mail)
  const directive = input.latestDirective ?? null;
  const leadActive =
    input.lead !== null &&
    (input.lead.status === "running" ||
      input.lead.status === "initializing" ||
      (input.lead.queuedMailCount ?? 0) > 0);
  if (directive !== null && !directive.resolvedByReport && leadActive) {
    const title = cleanActivityLine(directive.text) ?? "Directive in progress";
    const detail =
      input.lead?.status === "running"
        ? "Lead working"
        : input.lead?.status === "initializing"
          ? "Lead starting"
          : "Queued for Lead";
    return {
      kind: "directive",
      headline: title,
      detail,
      tone: "normal",
      sinceAt: directive.ts,
      updatedAt: directive.ts,
      badgeLabel: null,
      storeReleaseRun: null,
      storeReleaseHole: null,
    };
  }

  // 4. Idle — pick the newest milestone
  type MilestoneCandidate = {
    ms: number;
    ts: string;
    headline: string;
    detail: string | null;
    tone: PanelTone;
    storeReleaseRun: StoreReleaseRunInfo | null;
  };
  const candidates: MilestoneCandidate[] = [];

  if (run !== null) {
    const play = run.platforms.length === 1 && run.platforms[0] === "android" ? run.playObservation : undefined;
    const ts = play?.checkedAt ?? run.completedAt ?? run.updatedAt;
    const title = formatStoreReleaseTitle(run);
    const failedPhase = run.phases?.find((p) => p.state === "red" || p.state === "failed");
    const label =
      run.status === "completed"
        ? `${title} completed`
        : run.status === "interrupted"
          ? `${title} interrupted`
          : `${title} failed${failedPhase ? ` at ${failedPhase.label}` : ""}`;
    candidates.push({
      ms: parseIsoMsSafe(ts),
      ts,
      headline: play ? `Google Play Production · ${play.versionCode} · ${play.state.replaceAll("_", " ")}` : label,
      detail: play ? `Checked ${play.checkedAt} · Last run: ${run.status}` : run.error,
      tone: play ? (play.state === "PUBLISHED" ? "normal" : play.state === "NOT_APPROVED" ? "error" : "waiting")
        : run.status === "failed" ? "error" : run.status === "interrupted" ? "waiting" : "normal",
      storeReleaseRun: run,
    });
  }

  const releaseMilestone = latestReleaseMilestone(input);
  if (releaseMilestone !== null) {
    candidates.push({
      ms: parseIsoMsSafe(releaseMilestone.ts),
      ts: releaseMilestone.ts,
      headline: `Released ${releaseMilestone.tag}`,
      detail: null,
      tone: "normal",
      storeReleaseRun: null,
    });
  }

  const acceptedMilestone = latestAcceptedMilestone(input);
  if (acceptedMilestone !== null) {
    candidates.push({
      ms: parseIsoMsSafe(acceptedMilestone.ts),
      ts: acceptedMilestone.ts,
      headline:
        acceptedMilestone.headline !== null
          ? `${acceptedMilestone.task} landed — ${acceptedMilestone.headline}`
          : `${acceptedMilestone.task} landed`,
      detail: null,
      tone: "normal",
      storeReleaseRun: null,
    });
  }

  if (directive !== null) {
    const title = cleanActivityLine(directive.text);
    if (title !== null) {
      candidates.push({
        ms: parseIsoMsSafe(directive.ts),
        ts: directive.ts,
        headline: title,
        detail: null,
        tone: "normal",
        storeReleaseRun: null,
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.ms - a.ms);
  const newest = candidates[0]!;
  return {
    kind: "idle",
    headline: newest.headline,
    detail: newest.detail,
    tone: newest.tone,
    sinceAt: newest.ts,
    updatedAt: newest.ts,
    badgeLabel: null,
    storeReleaseRun: newest.storeReleaseRun,
    storeReleaseHole: null,
  };
}

function summaryOf(
  input: PanelInput,
  attention: number,
  peers: number,
  activity: ProjectActivityView | null,
): string {
  const parts: string[] = [];
  if (input.supervisor === null) {
    parts.push(input.revivableSeats?.supervisor != null ? "Supervisor closed (revivable)" : "No Supervisor");
  }
  if (activity?.kind === "store-release" && activity.storeReleaseRun != null) {
    if (activity.storeReleaseHole !== null && activity.storeReleaseHole !== undefined) {
      parts.push(`Store release paused (${activity.storeReleaseHole.kind})`);
    } else {
      const { phaseTag } = summarizeStoreReleasePhase(activity.storeReleaseRun);
      parts.push(`Store release running (${phaseTag})`);
    }
  } else {
    const lead = input.lead;
    if (lead === null) parts.push(input.revivableSeats?.lead != null ? "Lead closed (revivable)" : "No Lead");
    else if (lead.rotationState === "handing_over") parts.push("Lead handing over");
    else if (lead.rotationState === "rotation_pending") parts.push("Lead handoff pending");
    else if (lead.status === "error") parts.push("Lead errored");
    else if (lead.status === "running") parts.push("Lead working");
    else parts.push("Lead idle");
  }
  if (peers > 0) parts.push(`${peers} ${peers === 1 ? "Peer" : "Peers"}`);
  parts.push(attention > 0 ? `${attention} ${attention === 1 ? "needs" : "need"} you` : "nothing needs you");
  return parts.join(" · ");
}

function handoffsOf(input: PanelInput): HandoffProgress[] {
  const closed = new Set(input.tasks.filter(task => task.status === "accepted" || task.status === "closed").map(task => `peer:${task.task}`));
  const handoffs = new Map(input.agents.flatMap(agent => agent.handoffProgress ? [[agent.handoffProgress.seat, agent.handoffProgress] as const] : []));
  for (const [seat, progress] of Object.entries(input.handoffs ?? {})) handoffs.set(seat, progress);
  return [...handoffs.values()].filter(progress => !closed.has(progress.seat)).sort((a, b) => a.seat.localeCompare(b.seat));
}

const DAY_MS = 86_400_000;

function emptyUsageWindow(): PanelUsageWindow {
  return {
    state: "empty",
    newTokens: 0,
    cachedTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    cacheHitPercent: null,
    inputUncachedTokens: 0,
    outputTokens: 0,
    sessionCount: 0,
    seats: [],
    models: [],
  };
}

function cacheHitOf(row: Pick<UsageBuckets, "inputUncachedTokens" | "cacheReadTokens" | "cacheWriteTokens">): number | null {
  const input = row.inputUncachedTokens + row.cacheReadTokens + row.cacheWriteTokens;
  return input > 0 ? Math.round((row.cacheReadTokens / input) * 100) : null;
}

function shareOf(
  row: Pick<UsageBuckets, "inputUncachedTokens" | "outputTokens" | "totalTokens">,
  parent: Pick<UsageBuckets, "inputUncachedTokens" | "outputTokens" | "totalTokens">,
): number {
  const rowNew = row.inputUncachedTokens + row.outputTokens;
  const parentNew = parent.inputUncachedTokens + parent.outputTokens;
  return parentNew > 0 ? (rowNew / parentNew) * 100 : parent.totalTokens > 0 ? (row.totalTokens / parent.totalTokens) * 100 : 0;
}

function usageWindowOf(file: ProjectUsageFile, sinceMs?: number): PanelUsageWindow {
  const summary = foldProjectUsageSummary(file, sinceMs === undefined ? undefined : { sinceMs });
  if (summary === null) return emptyUsageWindow();
  const { totals, byModel, bySeat } = summary;
  const metrics = (row: UsageBuckets) => ({
    newTokens: row.inputUncachedTokens + row.outputTokens,
    inputUncachedTokens: row.inputUncachedTokens,
    cachedTokens: row.cacheReadTokens + row.cacheWriteTokens,
    cacheReadTokens: row.cacheReadTokens,
    outputTokens: row.outputTokens,
    totalTokens: row.totalTokens,
    sessionCount: row.sessionCount,
  });
  const rankBreakdown = (a: { newTokens: number; totalTokens: number }, b: { newTokens: number; totalTokens: number }) =>
    (b.newTokens - a.newTokens) || (b.totalTokens - a.totalTokens);
  const rankModel = <T extends { newTokens: number; totalTokens: number; provider: string; model: string }>(a: T, b: T) =>
    rankBreakdown(a, b) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model);
  const mapModel = (row: ModelUsageRow, parent: UsageBuckets) => ({
    provider: row.provider,
    model: row.model,
    ...metrics(row),
    cacheHitPercent: cacheHitOf(row),
    sharePercent: shareOf(row, parent),
  });
  return {
    state: "recorded",
    ...metrics(totals),
    cacheHitPercent: cacheHitOf(totals),
    seats: bySeat
      .map(row => ({
        seat: row.seat,
        label: row.label,
        ...metrics(row),
        cacheHitPercent: cacheHitOf(row),
        sharePercent: shareOf(row, totals),
        models: row.models.map(model => mapModel(model, row)).sort(rankModel),
      }))
      .sort((a, b) => rankBreakdown(a, b) || a.label.localeCompare(b.label)),
    models: byModel.map(row => mapModel(row, totals)).sort(rankModel),
  };
}

function usageOf(file: PanelInput["usage"], now: number): PanelView["usage"] {
  if (file === undefined) return null;
  if (file === null) return emptyUsageWindow();
  const all = usageWindowOf(file);
  if (all.state === "empty") return all;
  const w7d = usageWindowOf(file, now - 7 * DAY_MS);
  const w24h = usageWindowOf(file, now - DAY_MS);
  return { ...all, windows: { all, "7d": w7d, "24h": w24h } };
}

/** Projects the whole panel — pure over `input`. */
export function foldPanel(input: PanelInput): PanelView {
  if (input.project === null || !input.registered) {
    return {
      profile: input.profile ?? { active: null, list: [], modified: false },
      defaultWorker: null,
      handoffs: [],
      usage: null,
      isProject: false,
      name: null,
      summary: "Not a Factory Project yet",
      needsYou: [],
      seats: null,
      openDesign: null,
      onboarding: { folder: input.folder, gitRepo: input.git.gitRepo, hasCommits: input.git.hasCommits, existingLead: input.project !== null && input.lead !== null },
    };
  }
  const peers = peerRows(input);
  const items = needsYou(input);
  const activity = foldProjectActivity(input, peers);
  return {
    profile: input.profile ?? { active: null, list: [], modified: false },
    defaultWorker: { role: "worker", title: "Default worker", lane: input.seatLanes?.worker ?? fallbackLane },
    handoffs: handoffsOf(input).map(handoff => ({ ...handoff, allowedActions: handoffActions(handoff, input.handovers?.includes(handoff.seat) === true) })),
    usage: usageOf(input.usage, input.now),
    isProject: true,
    name: input.project.name ?? input.project.slug,
    summary: summaryOf(input, items.length, peers.length, activity),
    needsYou: items,
    seats: {
      supervisor: seatRow("supervisor", input.supervisor, input),
      lead: seatRow("lead", input.lead, input),
      peers,
      supervisorCandidates: supervisorCandidateRows(input),
    },
    openDesign: openDesignOf(input.openDesign),
    onboarding: null,
    ...(input.gateQueue === undefined ? {} : { gateQueue: [...input.gateQueue] }),
    ...(activity !== null ? { activity } : {}),
    ...(input.product !== undefined ? { product: input.product } : {}),
    ...(input.docsAlignment !== undefined ? { docsAlignment: input.docsAlignment } : {}),
    ...(input.dispositionLanes !== undefined ? { dispositionLanes: input.dispositionLanes } : {}),
    ...(input.dispositionFallbackToWorker !== undefined ? { dispositionFallbackToWorker: input.dispositionFallbackToWorker } : {}),
  };
}
