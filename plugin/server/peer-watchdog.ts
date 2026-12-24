/**
 * Server-owned PeerWatchdog (ADR 0089 / Milestone A3):
 * supervises all MCP/Spool-dispatched Peers across plugin reloads without
 * routing through `driver.mjs`.
 *
 * Rules:
 * - Rule A (Stalled Life signal): `status === "running"` with stagnant
 *   `timeline.refetch` `seq` past `stallSilenceMs` (15m) -> persist
 *   `watchdogStopping = true`, stop turn, send 1 recovery nudge; escalate on
 *   `postNudgeSilenceMs` (2m) with no timeline growth OR a 2nd `stallSilenceMs`
 *   stagnation -> flush Meter, record `needs_human` (`stalled-life-signal`),
 *   notify Lead mailbox.
 * - Rule B (Denial-stall): idle Peer after `permit_denied` past `denialGraceMs`
 *   (30s) -> 1 `repoke_dispatched` (`kind: "denial-stall"`) citing rule/reason;
 *   escalate after `denialReStallMs` (10m) -> flush Meter, record `needs_human`
 *   (`denied-again` / `silent-after-repoke`), notify Lead mailbox.
 * - Rule C (Pause by Owner): `outcome.kind === "canceled"` when
 *   `!watchdogStopping` -> flush Meter immediately, persist `pausedByOwner = true`
 *   (no auto-nudge, no `needs_human`, no worktree close), emit StateHub.
 * - Rule D (`outcome.kind === "failed"`): never mark `pausedByOwner`, flush
 *   Meter immediately, notify Lead mailbox.
 * - Rule E (`onAgentArchived`): resolve Peer via `includeArchived: true` /
 *   correlations / watchdog state, flush Meter immediately, notify Lead mailbox.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CorrelationRegistry, readCorrelations } from "./core/correlations.ts";
import { isReadOnlyPeerDisposition, type ContractSet, type LedgerEvent, type NeedsHumanEvidence, type NeedsHumanReason, type PermitDenied, type RepokeDispatched } from "./core/events.ts";

const PREDICATE_IGNORED = new Set([
  "meter_written",
  "repoke_dispatched",
  "repoke_refused",
  "respawn_dispatched",
  "respawn_refused",
  "needs_human",
]);
import { resolveContractReferences, type Factory } from "./core/factory.ts";
import { materializeOverflowReferences } from "./core/worktree-policy.ts";
import { atomicJson, readOptionalJson } from "./core/json-store.ts";
import { DEFAULT_LANE, loadLanes, parseLane } from "./core/lanes.ts";
import { formatDenialStallCitation, repokeCompletionFooter, formatActiveContractDelta } from "./core/disposition-prompt.ts";
import { buildPeerContinuationPrompt } from "./core/peer-prompt.ts";
import { buildLinkedSiblingManifest } from "./core/product-contracts.ts";
import { listProductRegistrations } from "./core/products.ts";
import { listProjectRegistrations, projectStateDir, readProjectRegistration } from "./core/project.ts";
import {
  beginInFlightRevive,
  clearPluginArchiveMarker,
  clearRevivablePeer,
  consumePluginArchiveMarker,
  endInFlightRevive,
  readRevivablePeer,
  writeRevivablePeer,
  type RevivableFetchedAgent,
  type RevivablePersistenceHandle,
  type ReviveAgentOutcome,
  type ReviveDaemonBridge,
} from "./core/revivable-seats.ts";
import { safeId } from "./core/safe-id.ts";
import { hasUnansweredPeerAsk, projectTask, repokeContextFromLedger } from "./core/task-state.ts";
import { taskWorktreeBranch } from "./core/workspace.ts";
import { setAgentModelViaCli, setAgentThinkingViaCli, stopAgentViaCli, type DaemonReply } from "./daemon-cli.ts";
import { capHandoffText } from "./handoff-text.ts";
import { projectEventsOf as sharedProjectEventsOf, taskFactoryOf as sharedTaskFactoryOf, tasksWithOpenGate } from "./peer-in-flight.ts";
import type { FactoryRegistry } from "./projects.ts";
import { inferRoleFromProviderId, resolveEffectiveProviderFamily } from "./roles.ts";
import { associateTaskPeer, createTaskPeer, resolvePeerDispatchTarget, resolveSpawnWorkspaceAndParent } from "./spool.ts";
import type { QuotaReader } from "./quota-reader.ts";
import { buildSubstituteHandover, extractCleanTimelineText, readHandoverGit, readPriorHandoverExcerpt, renderOpenTaskEvidence } from "./substitute-handover.ts";
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from "./surface-rpc.ts";
import { boundTaskPeers, peerIsRunning } from "./task-peers.ts";
import type { TurnTimelineEntry } from "./turn-timeline.ts";
import type { UsageAgentSnapshotLike, UsageRuntime } from "./usage-rollup.ts";
import { foldTasks, renderLedgerLine } from "./view.ts";

export interface PeerWatchdogTaskState {
  version: 1;
  task: string;
  epochId: string;
  attempt: number;
  agentId: string;
  nudgeCount: number;
  lastNudgeAt: string | null;
  lastTimelineSeq: number | null;
  lastGrowthAt: string | null;
  denialNudgeDispatched: boolean;
  denialNudgeAt: string | null;
  watchdogStopping: boolean;
  pausedByOwner: boolean;
  pausedAt: string | null;
  handedBackAt: string | null;
  updatedAt: string;
}

export interface WatchdogTimings {
  stallSilenceMs: number;
  postNudgeSilenceMs: number;
  denialGraceMs: number;
  denialReStallMs: number;
  timelineTimeoutMs: number;
  now?: () => number;
}

export const DEFAULT_WATCHDOG_TIMINGS: Readonly<Omit<WatchdogTimings, "now">> = {
  stallSilenceMs: 15 * 60_000,
  postNudgeSilenceMs: 2 * 60_000,
  denialGraceMs: 30_000,
  denialReStallMs: 10 * 60_000,
  timelineTimeoutMs: 1_500,
};

export interface PeerWatchdogTurnInput {
  agentId: string;
  outcome: { kind: "completed" | "failed" | "canceled"; error?: { message: string; code?: string }; reason?: string };
  turnId?: string | null;
  suppressPeerFailureMail?: boolean;
}

export interface PeerWatchdogDeps {
  stateDir: string;
  paseoHome?: string;
  home?: string;
  factory: Factory;
  registry?: FactoryRegistry;
  eventsFor?: (slug: string, root: string) => readonly LedgerEvent[];
  taskFactoryFor?: (slug: string, task: string) => Factory;
  daemon: () => SurfaceDaemonApi | undefined;
  reviveBridge?: ReviveDaemonBridge;
  stopAgent?: (agentId: string, home?: string) => Promise<DaemonReply>;
  setAgentModel?: (agentId: string, model: string, home?: string) => Promise<DaemonReply>;
  setAgentThinking?: (agentId: string, thinkingOptionId: string, home?: string) => Promise<DaemonReply>;
  usage?: UsageRuntime;
  quotaReader?: QuotaReader;
  isExtracting?: (slug: string, task: string) => boolean;
  isGateActive?: (slug: string, task: string) => boolean;
  isPluginArchived?: (agentId: string) => boolean;
  markPluginArchive?: (agentId: string) => void;
  clearPluginArchive?: (agentId: string) => void;
  queueLeadMail: (
    slug: string,
    mail: {
      requestId?: string;
      to?: "lead";
      from: "system";
      kind: "needs_human" | "report";
      task?: string;
      text: string;
    },
  ) => void;
  emitStateChange?: (slug: string, reason: string) => void;
  timings?: Partial<WatchdogTimings>;
  onLog?: (message: string) => void;
}

const WATCHDOG_FILE_PREFIX = "peer-watchdog-";
const WATCHDOG_FILE_SUFFIX = ".json";
const PEER_HANDOFF_MAX_BYTES = 12 * 1024;
const INTERRUPTED_ARCHIVE_SUMMARY =
  "Peer session was closed outside the plugin. Rely on the machine-verified worktree state, prior handover, and recent timeline below before continuing.";

function assertPathSafeTask(task: string): string {
  if (!safeId(task) || task.includes("..")) {
    throw new Error(`Invalid task identifier "${task}"`);
  }
  return task;
}

function normalizePersistenceHandle(
  raw: { nativeHandle?: unknown; sessionId?: unknown; provider?: unknown; metadata?: unknown } | RevivablePersistenceHandle | null | undefined,
  fallbackProvider: string,
  runtimeInfo?: { provider?: unknown; sessionId?: unknown } | null,
): RevivablePersistenceHandle | null {
  const sessionId =
    typeof raw?.sessionId === "string" && raw.sessionId.trim() !== ""
      ? raw.sessionId.trim()
      : typeof runtimeInfo?.sessionId === "string" && runtimeInfo.sessionId.trim() !== ""
        ? runtimeInfo.sessionId.trim()
        : "";
  if (sessionId === "") return null;
  const provider =
    typeof raw?.provider === "string" && raw.provider.trim() !== ""
      ? raw.provider.trim()
      : typeof runtimeInfo?.provider === "string" && runtimeInfo.provider.trim() !== ""
        ? runtimeInfo.provider.trim()
        : fallbackProvider.trim() || "unknown";
  const nativeHandle =
    typeof raw?.nativeHandle === "string" && raw.nativeHandle.trim() !== "" ? raw.nativeHandle.trim() : undefined;
  const metadata =
    raw?.metadata !== null && raw?.metadata !== undefined && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
      ? { ...(raw.metadata as Record<string, unknown>) }
      : undefined;
  return {
    provider,
    sessionId,
    ...(nativeHandle !== undefined ? { nativeHandle } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function formatPeerSeatLane(provider: string, model: string | null, thinkingOptionId: string | null): string {
  const base = provider.replace(/:[^/]+$/, "").trim();
  const withModel = model && !base.includes("/") ? `${base}/${model}` : base;
  const thinking = thinkingOptionId ?? provider.match(/:([^/]+)$/)?.[1];
  return thinking ? `${withModel}:${thinking}` : withModel;
}

function readPeerWorktreeGitForHandover(worktree: string): string {
  const base = readHandoverGit(worktree);
  try {
    const diffStat = spawnSync("git", ["diff", "--stat"], { cwd: worktree, encoding: "utf8", timeout: 5_000, maxBuffer: 256 * 1024 });
    const diffBody = spawnSync("git", ["diff"], { cwd: worktree, encoding: "utf8", timeout: 5_000, maxBuffer: 256 * 1024 });
    const parts = [base];
    const statText = diffStat.status === 0 ? diffStat.stdout.trim() : "";
    if (statText !== "") parts.push(`Diff stat:\n${statText}`);
    const bodyText = diffBody.status === 0 ? diffBody.stdout.trim() : "";
    if (bodyText !== "") {
      parts.push(`Diff excerpt:\n${bodyText.length > 2048 ? `${bodyText.slice(0, 2048)}\n… (truncated)` : bodyText}`);
    }
    return parts.join("\n\n");
  } catch {
    return base;
  }
}

function readWorktreeStatusShort(cwd: string): string {
  try {
    const result = spawnSync("git", ["status", "--short"], {
      cwd,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 256 * 1024,
    });
    if (result.status !== 0) return "(clean working tree)";
    const trimmed = result.stdout.trimEnd();
    if (trimmed === "") return "(clean working tree)";
    return trimmed.length > 4096 ? `${trimmed.slice(0, 4096)}\n… (truncated)` : trimmed;
  } catch {
    return "(clean working tree)";
  }
}

function buildInterruptedTurnResumeNote(worktree: string): string {
  const statusOutput = readWorktreeStatusShort(worktree);
  return [
    "[Session reopened after UI close]",
    "Your previous session closed mid-turn while this Task was running. Verify any partial edits or interrupted commands in your Task worktree before continuing.",
    "",
    "Worktree git status --short:",
    statusOutput,
  ].join("\n");
}

function buildPeerWorktreeDigest(cwd: string, contract: ContractSet): string {
  const git = (args: string[]) => {
    try {
      const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 5_000, maxBuffer: 1024 * 1024 });
      if (result.status !== 0) return "(unavailable)";
      return result.stdout.trim() || "(none)";
    } catch {
      return "(unavailable)";
    }
  };
  const branch = git(["branch", "--show-current"]);
  const effectiveBranch = branch === "(unavailable)" || branch === "(none)" ? taskWorktreeBranch(contract.task) : branch;
  return [
    `Worktree: ${cwd}`,
    `Branch: ${effectiveBranch}`,
    `HEAD: ${git(["rev-parse", "HEAD"])}`,
    `git status --short:\n${git(["status", "--short"])}`,
    `git log --oneline ${contract.base ?? "HEAD"}..HEAD:\n${git(["log", "--oneline", `${contract.base ?? "HEAD"}..HEAD`])}`,
  ].join("\n\n");
}

export function peerWatchdogPath(stateDir: string, slug: string, task: string): string {
  return join(projectStateDir(stateDir, slug), `${WATCHDOG_FILE_PREFIX}${task}${WATCHDOG_FILE_SUFFIX}`);
}

export function readPeerWatchdogState(stateDir: string, slug: string, task: string): PeerWatchdogTaskState | undefined {
  const raw = readOptionalJson(peerWatchdogPath(stateDir, slug, task)) as Partial<PeerWatchdogTaskState> | undefined;
  if (!raw || raw.version !== 1 || typeof raw.task !== "string" || typeof raw.agentId !== "string") {
    return undefined;
  }
  return {
    version: 1,
    task: raw.task,
    epochId: typeof raw.epochId === "string" ? raw.epochId : "",
    attempt: typeof raw.attempt === "number" && Number.isInteger(raw.attempt) ? raw.attempt : 0,
    agentId: raw.agentId,
    nudgeCount: typeof raw.nudgeCount === "number" && Number.isFinite(raw.nudgeCount) ? raw.nudgeCount : 0,
    lastNudgeAt: typeof raw.lastNudgeAt === "string" ? raw.lastNudgeAt : null,
    lastTimelineSeq: typeof raw.lastTimelineSeq === "number" && Number.isFinite(raw.lastTimelineSeq) ? raw.lastTimelineSeq : null,
    lastGrowthAt: typeof raw.lastGrowthAt === "string" ? raw.lastGrowthAt : null,
    denialNudgeDispatched: raw.denialNudgeDispatched === true,
    denialNudgeAt: typeof raw.denialNudgeAt === "string" ? raw.denialNudgeAt : null,
    watchdogStopping: raw.watchdogStopping === true,
    pausedByOwner: raw.pausedByOwner === true,
    pausedAt: typeof raw.pausedAt === "string" ? raw.pausedAt : null,
    handedBackAt: typeof raw.handedBackAt === "string" ? raw.handedBackAt : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString(),
  };
}

export function readAllPeerWatchdogStates(stateDir: string, slug: string): Record<string, PeerWatchdogTaskState> {
  const out: Record<string, PeerWatchdogTaskState> = {};
  const dir = projectStateDir(stateDir, slug);
  if (!existsSync(dir)) return out;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (!name.startsWith(WATCHDOG_FILE_PREFIX) || !name.endsWith(WATCHDOG_FILE_SUFFIX)) continue;
    const task = name.slice(WATCHDOG_FILE_PREFIX.length, -WATCHDOG_FILE_SUFFIX.length);
    if (!task) continue;
    const state = readPeerWatchdogState(stateDir, slug, task);
    if (state !== undefined) out[task] = state;
  }
  return out;
}

function writePeerWatchdogState(stateDir: string, slug: string, state: PeerWatchdogTaskState): void {
  atomicJson(peerWatchdogPath(stateDir, slug, state.task), state);
}

function isUserMessageTimelineEntry(entry: TurnTimelineEntry): boolean {
  return entry.item?.type === "user_message" || entry.type === "user_message";
}

function timelineEntrySeq(entry: TurnTimelineEntry, options?: { includeUserMessages?: boolean }): number | null {
  if (options?.includeUserMessages !== true && isUserMessageTimelineEntry(entry)) return null;
  if (typeof entry.seqEnd === "number" && Number.isFinite(entry.seqEnd)) return entry.seqEnd;
  const seq = (entry as { seq?: unknown }).seq;
  if (typeof seq === "number" && Number.isFinite(seq)) return seq;
  return null;
}

function highestTimelineSeq(entries: readonly TurnTimelineEntry[], options?: { includeUserMessages?: boolean }): number | null {
  let max: number | null = null;
  for (const entry of entries) {
    const seq = timelineEntrySeq(entry, options);
    if (seq !== null && (max === null || seq > max)) max = seq;
  }
  return max;
}

function isTaskOpenForWatchdog(projected: ReturnType<typeof projectTask>): boolean {
  if (projected.contract === undefined) return false;
  if (projected.acceptance !== undefined && projected.settled) return false;
  if (projected.closed !== undefined) return false;
  if (projected.verdict === "green") return false;
  if (projected.status === "needs-human") return false;
  return true;
}

function hasUnansweredAskBlockingWatchdog(events: readonly LedgerEvent[], task: string): boolean {
  if (!hasUnansweredPeerAsk(events, task)) return false;
  const epoch = projectTask(events, task).epoch;
  const latestAsk = epoch.findLast((evt) => evt.event === "peer_asked");
  if (latestAsk === undefined) return false;
  return !epoch.some((evt) => evt.event === "spawn_dispatched" && evt.seq > latestAsk.seq);
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (typeof iso !== "string" || iso.trim() === "") return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function readPersistedAgentFallback(paseoHome: string | undefined, agentId: string): UsageAgentSnapshotLike | undefined {
  if (!paseoHome) return undefined;
  const agentsRoot = join(paseoHome, "agents");
  if (!existsSync(agentsRoot)) return undefined;
  try {
    for (const dir of readdirSync(agentsRoot, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const candidate = join(agentsRoot, dir.name, `${agentId}.json`);
      if (!existsSync(candidate)) continue;
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
      if (typeof parsed?.id === "string" && typeof parsed?.provider === "string") {
        return parsed as unknown as UsageAgentSnapshotLike;
      }
    }
  } catch {
    // ignore unreadable fallback file
  }
  return undefined;
}

export function createPeerWatchdog(deps: PeerWatchdogDeps) {
  const timings: WatchdogTimings = {
    stallSilenceMs: deps.timings?.stallSilenceMs ?? DEFAULT_WATCHDOG_TIMINGS.stallSilenceMs,
    postNudgeSilenceMs: deps.timings?.postNudgeSilenceMs ?? DEFAULT_WATCHDOG_TIMINGS.postNudgeSilenceMs,
    denialGraceMs: deps.timings?.denialGraceMs ?? DEFAULT_WATCHDOG_TIMINGS.denialGraceMs,
    denialReStallMs: deps.timings?.denialReStallMs ?? DEFAULT_WATCHDOG_TIMINGS.denialReStallMs,
    timelineTimeoutMs: deps.timings?.timelineTimeoutMs ?? DEFAULT_WATCHDOG_TIMINGS.timelineTimeoutMs,
    ...(deps.timings?.now !== undefined ? { now: deps.timings.now } : {}),
  };
  const nowMs = (): number => timings.now?.() ?? Date.now();
  const nowIso = (): string => new Date(nowMs()).toISOString();
  const log = deps.onLog ?? (() => {});
  const ledgerSource = { factory: deps.factory, ...(deps.registry !== undefined ? { registry: deps.registry } : {}) };

  const eventsOf = (slug: string, root: string): readonly LedgerEvent[] =>
    deps.eventsFor?.(slug, root) ?? sharedProjectEventsOf(ledgerSource, deps.stateDir, slug, root);

  const taskFactoryOf = (slug: string, task: string): Factory =>
    deps.taskFactoryFor?.(slug, task) ?? sharedTaskFactoryOf(ledgerSource, slug, task);

  const stopPeerAgent = async (agentId: string): Promise<boolean> => {
    try {
      const reply = await (deps.stopAgent ?? stopAgentViaCli)(agentId, deps.home);
      return reply.ok;
    } catch (error) {
      log(`peer-watchdog: stopAgent(${agentId}) failed — ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  const fetchTimelineTail = async (
    daemon: SurfaceDaemonApi,
    agentId: string,
    limit = 6,
  ): Promise<TurnTimelineEntry[] | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const page = await Promise.race([
        daemon.agents.ref(agentId).timeline.refetch({ direction: "tail", limit }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeline refetch timed out")), timings.timelineTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (page.error) return undefined;
      return page.entries ?? [];
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const freshState = (
    task: string,
    epochId: string,
    attempt: number,
    agentId: string,
    tsIso: string,
  ): PeerWatchdogTaskState => ({
    version: 1,
    task,
    epochId,
    attempt,
    agentId,
    nudgeCount: 0,
    lastNudgeAt: null,
    lastTimelineSeq: null,
    lastGrowthAt: tsIso,
    denialNudgeDispatched: false,
    denialNudgeAt: null,
    watchdogStopping: false,
    pausedByOwner: false,
    pausedAt: null,
    handedBackAt: null,
    updatedAt: tsIso,
  });

  const syncStateForRun = (
    slug: string,
    task: string,
    projected: ReturnType<typeof projectTask>,
    agentId: string,
    tsIso: string,
  ): PeerWatchdogTaskState => {
    const contract = projected.contract!;
    const epochId = contract.event_id ?? String(contract.seq);
    const attempt = projected.currentAttempt?.attempt ?? projected.attempts.at(-1)?.attempt ?? 0;
    const existing = readPeerWatchdogState(deps.stateDir, slug, task);

    if (existing === undefined || existing.epochId !== epochId || existing.agentId !== agentId) {
      const created = freshState(task, epochId, attempt, agentId, tsIso);
      writePeerWatchdogState(deps.stateDir, slug, created);
      return created;
    }

    let next = { ...existing };
    let changed = false;

    if (next.attempt !== attempt) {
      next = {
        ...next,
        attempt,
        nudgeCount: 0,
        lastNudgeAt: null,
        lastGrowthAt: tsIso,
        denialNudgeDispatched: false,
        denialNudgeAt: null,
        watchdogStopping: false,
        handedBackAt: null,
        updatedAt: tsIso,
      };
      changed = true;
    }

    if (next.handedBackAt !== null) {
      const handedBackMs = parseIsoMs(next.handedBackAt);
      const newerWake = projected.epoch.findLast(
        (evt) => evt.event === "spawn_dispatched" || evt.event === "respawn_dispatched" || evt.event === "repoke_dispatched",
      );
      const newerWakeMs = newerWake !== undefined ? parseIsoMs(newerWake.ts) : null;
      if (handedBackMs !== null && newerWakeMs !== null && newerWakeMs > handedBackMs) {
        next = {
          ...next,
          handedBackAt: null,
          lastGrowthAt: tsIso,
          updatedAt: tsIso,
        };
        changed = true;
      }
    }

    if (next.pausedByOwner && next.pausedAt !== null) {
      const pausedMs = parseIsoMs(next.pausedAt);
      const latestAsk = projected.epoch.findLast((evt) => evt.event === "peer_asked");
      const askMs = latestAsk !== undefined ? parseIsoMs(latestAsk.ts) : null;
      if (pausedMs !== null && askMs !== null && askMs > pausedMs) {
        next = {
          ...next,
          pausedByOwner: false,
          pausedAt: null,
          lastGrowthAt: tsIso,
          updatedAt: tsIso,
        };
        changed = true;
        deps.emitStateChange?.(slug, "peer.resumed_by_ask");
      }
    }

    if (next.lastGrowthAt === null) {
      next = { ...next, lastGrowthAt: tsIso, updatedAt: tsIso };
      changed = true;
    }

    if (changed) writePeerWatchdogState(deps.stateDir, slug, next);
    return next;
  };

  const resolveAgentForMeter = async (
    daemon: SurfaceDaemonApi | undefined,
    slug: string,
    task: string,
    agentId: string,
    known?: UsageAgentSnapshotLike,
  ): Promise<UsageAgentSnapshotLike> => {
    if (known !== undefined) return known;
    if (daemon !== undefined) {
      try {
        const listed = await daemon.agents.list({ filter: { includeArchived: true, includeBackground: true } });
        const found = listed.entries.find((e) => e.agent.id === agentId)?.agent;
        if (found !== undefined) return found;
      } catch {
        // fallback below
      }
    }
    const persisted = readPersistedAgentFallback(deps.paseoHome ?? deps.home, agentId);
    if (persisted !== undefined) return persisted;
    const owner = taskFactoryOf(slug, task);
    const spawn = projectTask(owner.ledger.eventsFor(task), task).epoch.findLast(
      (evt): evt is Extract<LedgerEvent, { event: "spawn_dispatched" }> => evt.event === "spawn_dispatched",
    );
    return {
      id: agentId,
      provider: spawn?.provider ?? "unknown/unknown",
      labels: { seat: "agent", project: slug, task },
      ...(spawn?.worktree ? { cwd: spawn.worktree } : {}),
    };
  };

  const flushPeerMeter = async (
    daemon: SurfaceDaemonApi | undefined,
    slug: string,
    task: string,
    agentId: string,
    attempt: number,
    known?: UsageAgentSnapshotLike,
  ): Promise<void> => {
    if (deps.usage === undefined) return;
    const snapshot = await resolveAgentForMeter(daemon, slug, task, agentId, known);
    if (typeof deps.usage.flushAgent === "function") {
      await deps.usage.flushAgent(snapshot, {
        slug,
        task,
        ...(attempt > 0 ? { attempt } : {}),
      });
    }
    if (typeof deps.usage.meterAgentBoundary === "function") {
      await deps.usage.meterAgentBoundary({
        task,
        agent: snapshot,
        slug,
        ...(attempt > 0 ? { attempt } : {}),
      });
    }
  };

  const recordNeedsHumanAndNotify = async (input: {
    daemon: SurfaceDaemonApi | undefined;
    slug: string;
    task: string;
    agent: SurfaceAgentSnapshot;
    attempt: number;
    reason: NeedsHumanReason;
    evidence: NeedsHumanEvidence;
    summaryText: string;
  }): Promise<void> => {
    await flushPeerMeter(input.daemon, input.slug, input.task, input.agent.id, input.attempt, input.agent);
    const owner = taskFactoryOf(input.slug, input.task);
    const event = owner.history.runSync(() =>
      owner.needsHuman({
        task: input.task,
        reason: input.reason,
        evidence: input.evidence,
      }),
    );
    deps.queueLeadMail(input.slug, {
      requestId: `watchdog-needs-human:${input.task}:${input.reason}:${event.seq}`,
      to: "lead",
      from: "system",
      kind: "needs_human",
      task: input.task,
      text: `${input.summaryText} (needs_human seq ${event.seq}, reason: ${input.reason}).`,
    });
    deps.emitStateChange?.(input.slug, `watchdog.${input.reason}`);
  };

  const evaluateRuleA = async (input: {
    daemon: SurfaceDaemonApi;
    slug: string;
    task: string;
    contract: ContractSet;
    agent: SurfaceAgentSnapshot;
    state: PeerWatchdogTaskState;
    openGates: ReadonlySet<string>;
    events: readonly LedgerEvent[];
  }): Promise<boolean> => {
    const { daemon, slug, task, contract, agent, openGates, events } = input;
    let state = input.state;
    if (agent.status !== "running") return false;
    if (openGates.has(task) || deps.isGateActive?.(slug, task)) return false;
    if (hasUnansweredAskBlockingWatchdog(events, task)) return false;
    if (deps.isExtracting?.(slug, task)) return false;

    const currentMs = nowMs();
    const currentIso = new Date(currentMs).toISOString();

    const entries = await fetchTimelineTail(daemon, agent.id);
    if (entries !== undefined) {
      const highestSeq = highestTimelineSeq(entries);
      if (highestSeq !== null && (state.lastTimelineSeq === null || highestSeq > state.lastTimelineSeq)) {
        state = {
          ...state,
          lastTimelineSeq: highestSeq,
          lastGrowthAt: currentIso,
          ...(state.watchdogStopping && state.nudgeCount >= 1 ? { watchdogStopping: false } : {}),
          updatedAt: currentIso,
        };
        writePeerWatchdogState(deps.stateDir, slug, state);
      }
    }

    const growthMs = parseIsoMs(state.lastGrowthAt) ?? currentMs;
    const silenceMs = currentMs - growthMs;
    const nudgeMs = parseIsoMs(state.lastNudgeAt);

    const postNudgeStalled =
      state.nudgeCount >= 1 &&
      nudgeMs !== null &&
      currentMs - nudgeMs >= timings.postNudgeSilenceMs &&
      growthMs <= nudgeMs;
    const secondStall = state.nudgeCount >= 1 && silenceMs >= timings.stallSilenceMs;

    if (postNudgeStalled || secondStall) {
      state = { ...state, watchdogStopping: true, updatedAt: currentIso };
      writePeerWatchdogState(deps.stateDir, slug, state);
      await stopPeerAgent(agent.id);
      const why = postNudgeStalled
        ? `no post-nudge timeline progress for ${Math.round((currentMs - nudgeMs!) / 1000)}s`
        : `stalled a 2nd time with no timeline progress for ${Math.round(silenceMs / 1000)}s`;
      await recordNeedsHumanAndNotify({
        daemon,
        slug,
        task,
        agent,
        attempt: state.attempt,
        reason: "stalled-life-signal",
        evidence: { contract: contract.seq },
        summaryText: `Task ${task} escalated: Peer ${agent.id} ${why} (last timeline seq: ${state.lastTimelineSeq ?? "none"})`,
      });
      return true;
    }

    if (state.nudgeCount === 0 && silenceMs >= timings.stallSilenceMs) {
      state = { ...state, watchdogStopping: true, updatedAt: currentIso };
      writePeerWatchdogState(deps.stateDir, slug, state);
      await stopPeerAgent(agent.id);
      const nudgeText =
        `Your previous turn on Task ${task} stalled with no new timeline progress. ` +
        `Do NOT blindly re-run the same hung command — check for deadlock, add an explicit command timeout, or call \`agent_ask\` if blocked.`;
      try {
        await daemon.agents.ref(agent.id).send(nudgeText);
        const postNudgeEntries = await fetchTimelineTail(daemon, agent.id);
        const postNudgeSeq =
          postNudgeEntries !== undefined ? highestTimelineSeq(postNudgeEntries, { includeUserMessages: true }) : null;
        const latestOnDisk = readPeerWatchdogState(deps.stateDir, slug, task) ?? state;
        const refreshedSeq =
          postNudgeSeq !== null && (latestOnDisk.lastTimelineSeq === null || postNudgeSeq > latestOnDisk.lastTimelineSeq)
            ? postNudgeSeq
            : latestOnDisk.lastTimelineSeq;
        const afterNudgeIso = nowIso();
        writePeerWatchdogState(deps.stateDir, slug, {
          ...latestOnDisk,
          lastTimelineSeq: refreshedSeq,
          nudgeCount: 1,
          lastNudgeAt: afterNudgeIso,
          lastGrowthAt: afterNudgeIso,
          updatedAt: afterNudgeIso,
        });
        log(`peer-watchdog: ${slug}/${task} Peer ${agent.id} stalled (${Math.round(silenceMs / 1000)}s) — stopped turn and sent 1 recovery nudge`);
      } catch (error) {
        log(`peer-watchdog: ${slug}/${task} failed to send recovery nudge to ${agent.id} — ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return false;
  };

  const evaluateRuleB = async (input: {
    daemon: SurfaceDaemonApi;
    slug: string;
    task: string;
    agent: SurfaceAgentSnapshot;
    state: PeerWatchdogTaskState;
    projected: ReturnType<typeof projectTask>;
    events: readonly LedgerEvent[];
  }): Promise<boolean> => {
    const { daemon, slug, task, agent, projected, events } = input;
    let state = input.state;
    if (peerIsRunning(agent) || agent.status === "error") return false;
    if (agent.requiresAttention === true && agent.attentionReason === "permission") return false;
    if (hasUnansweredAskBlockingWatchdog(events, task)) return false;

    const epoch = projected.epoch;
    const relevant = epoch.filter((evt) => !PREDICATE_IGNORED.has(evt.event));
    const lastRelevant = relevant.at(-1);
    const denialRepoke = epoch.findLast(
      (evt): evt is RepokeDispatched => evt.event === "repoke_dispatched" && evt.kind !== "ruling",
    );
    const currentMs = nowMs();
    const currentIso = new Date(currentMs).toISOString();

    if (!state.denialNudgeDispatched && denialRepoke === undefined) {
      if (lastRelevant === undefined || lastRelevant.event !== "permit_denied") return false;
      const answeredByRuling = epoch.some(
        (evt) => evt.event === "repoke_dispatched" && evt.kind === "ruling" && evt.seq > lastRelevant.seq,
      );
      if (answeredByRuling) return false;
      const denialMs = parseIsoMs(lastRelevant.ts);
      if (denialMs === null || currentMs - denialMs < timings.denialGraceMs) return false;

      const owner = taskFactoryOf(slug, task);
      const decision = owner.history.runSync(() => owner.repoke(task, agent.id));
      if (decision.outcome !== "dispatched") return false;

      const repokeCtx = repokeContextFromLedger(owner.ledger.eventsFor(task), task, {
        agent: agent.id,
        beforeSeq: decision.event.seq,
      });
      const contract = repokeCtx.contract ?? owner.contractFor(task);
      const contractSection = formatActiveContractDelta(contract, repokeCtx.contractUnchanged);
      const denialCitation = formatDenialStallCitation(repokeCtx.latestDenial ?? (lastRelevant as PermitDenied));
      const nudge = [
        `Re-poke from Lead on task ${task}:`,
        contractSection,
        ...(denialCitation === undefined ? [] : [denialCitation]),
        repokeCompletionFooter(task, contract),
      ].join("\n\n");
      try {
        await daemon.agents.ref(agent.id).send(nudge);
        writePeerWatchdogState(deps.stateDir, slug, {
          ...state,
          denialNudgeDispatched: true,
          denialNudgeAt: currentIso,
          lastGrowthAt: currentIso,
          updatedAt: currentIso,
        });
        log(`peer-watchdog: ${slug}/${task} denial-stall repoke dispatched to ${agent.id}`);
      } catch (error) {
        log(`peer-watchdog: ${slug}/${task} failed to send denial-stall repoke to ${agent.id} — ${error instanceof Error ? error.message : String(error)}`);
      }
      return false;
    }

    const repokeEvt = denialRepoke ?? epoch.findLast((evt): evt is RepokeDispatched => evt.event === "repoke_dispatched");
    if (repokeEvt === undefined) return false;

    const hasClaimSinceRepoke = epoch.some(
      (evt) =>
        (evt.event === "claim_reported" || evt.event === "gate_queued" || evt.event === "gate_started") &&
        evt.seq > repokeEvt.seq,
    );
    if (hasClaimSinceRepoke) return false;

    const repokeMs = parseIsoMs(state.denialNudgeAt) ?? parseIsoMs(repokeEvt.ts);
    if (repokeMs === null || currentMs - repokeMs < timings.denialReStallMs) return false;

    const newerDenial = epoch.findLast((evt): evt is PermitDenied => evt.event === "permit_denied" && evt.seq > repokeEvt.seq);
    if (newerDenial !== undefined) {
      await recordNeedsHumanAndNotify({
        daemon,
        slug,
        task,
        agent,
        attempt: state.attempt,
        reason: "denied-again",
        evidence: { denial: newerDenial.seq, repoke: repokeEvt.seq },
        summaryText: `Task ${task} escalated: Peer ${agent.id} hit another permission denial (${newerDenial.rule}) after denial-stall repoke`,
      });
      return true;
    }

    const quietSinceRepoke = !relevant.some((evt) => evt.seq > repokeEvt.seq);
    if (quietSinceRepoke) {
      const priorDenial = epoch.findLast((evt): evt is PermitDenied => evt.event === "permit_denied" && evt.seq < repokeEvt.seq);
      if (priorDenial !== undefined) {
        await recordNeedsHumanAndNotify({
          daemon,
          slug,
          task,
          agent,
          attempt: state.attempt,
          reason: "silent-after-repoke",
          evidence: { denial: priorDenial.seq, repoke: repokeEvt.seq },
          summaryText: `Task ${task} escalated: Peer ${agent.id} stayed silent after denial-stall repoke for ${priorDenial.rule}`,
        });
        return true;
      }
    }
    return false;
  };

  const sweepProject = async (project: { slug: string; root: string }): Promise<{ leadMailQueued: boolean }> => {
    const daemon = deps.daemon();
    if (daemon === undefined) return { leadMailQueued: false };
    let live: SurfaceAgentSnapshot[];
    try {
      const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
      live = page.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
    } catch {
      return { leadMailQueued: false };
    }
    const events = eventsOf(project.slug, project.root);
    const tasks = [
      ...new Set(
        events.flatMap((event) =>
          event.event === "contract_set" && (event.workspace === project.root || event.workspace.startsWith(`${project.root}/`))
            ? [event.task]
            : [],
        ),
      ),
    ];
    if (tasks.length === 0) return { leadMailQueued: false };

    const openGates = tasksWithOpenGate(events);
    let leadMailQueued = false;
    const currentIso = nowIso();

    for (const task of tasks) {
      const taskEvents = events.filter((evt) => "task" in evt && evt.task === task);
      const projected = projectTask(taskEvents, task);
      if (!isTaskOpenForWatchdog(projected)) continue;
      const peer = boundTaskPeers({ stateDir: deps.stateDir, slug: project.slug, task, events: taskEvents, live })[0];
      if (peer === undefined) continue;

      const state = syncStateForRun(project.slug, task, projected, peer.id, currentIso);
      if (state.pausedByOwner || state.handedBackAt !== null) continue;

      if (agentIsStoppedOrIdle(peer)) {
        const escalated = await evaluateRuleB({
          daemon,
          slug: project.slug,
          task,
          agent: peer,
          state,
          projected,
          events: taskEvents,
        });
        if (escalated) leadMailQueued = true;
      } else if (peer.status === "running") {
        const escalated = await evaluateRuleA({
          daemon,
          slug: project.slug,
          task,
          contract: projected.contract!,
          agent: peer,
          state,
          openGates,
          events: taskEvents,
        });
        if (escalated) leadMailQueued = true;
      }
    }
    return { leadMailQueued };
  };

  const resolveTaskForAgentInProject = (
    project: { slug: string; root: string },
    agentId: string,
    allAgents?: readonly SurfaceAgentSnapshot[],
  ): { task: string; projected: ReturnType<typeof projectTask>; snapshot?: SurfaceAgentSnapshot } | undefined => {
    const events = eventsOf(project.slug, project.root);
    const wdStates = readAllPeerWatchdogStates(deps.stateDir, project.slug);
    for (const wd of Object.values(wdStates)) {
      if (wd.agentId !== agentId) continue;
      const taskEvents = events.filter((evt) => "task" in evt && evt.task === wd.task);
      const projected = projectTask(taskEvents, wd.task);
      if (isTaskOpenForWatchdog(projected)) {
        return { task: wd.task, projected, snapshot: allAgents?.find((a) => a.id === agentId) };
      }
    }

    const tasks = [
      ...new Set(
        events.flatMap((event) =>
          event.event === "contract_set" && (event.workspace === project.root || event.workspace.startsWith(`${project.root}/`))
            ? [event.task]
            : [],
        ),
      ),
    ];
    for (const task of tasks) {
      const taskEvents = events.filter((evt) => "task" in evt && evt.task === task);
      const projected = projectTask(taskEvents, task);
      if (!isTaskOpenForWatchdog(projected)) continue;
      if (allAgents !== undefined) {
        const liveMatched = boundTaskPeers({
          stateDir: deps.stateDir,
          slug: project.slug,
          task,
          events: taskEvents,
          live: allAgents.map((a) => ({ ...a, archivedAt: null })),
        }).find((a) => a.id === agentId);
        if (liveMatched !== undefined) {
          return { task, projected, snapshot: allAgents.find((a) => a.id === agentId) };
        }
      }
      const corMatch = readCorrelations(deps.stateDir).some(
        (rec) => rec.role === "agent" && rec.projectSlug === project.slug && rec.task === task && rec.agentId === agentId,
      );
      if (corMatch) {
        return { task, projected, snapshot: allAgents?.find((a) => a.id === agentId) };
      }
      const ledgerMatch = projected.epoch.some(
        (evt) =>
          (evt.event === "claim_reported" ||
            evt.event === "gate_queued" ||
            evt.event === "meter_written" ||
            evt.event === "repoke_dispatched" ||
            evt.event === "peer_asked" ||
            evt.event === "permit_denied" ||
            evt.event === "permit_allowed") &&
          evt.agent === agentId,
      );
      if (ledgerMatch) {
        return { task, projected, snapshot: allAgents?.find((a) => a.id === agentId) };
      }
    }
    return undefined;
  };

  const onPeerTurnEnded = async (
    project: { slug: string; root: string },
    input: PeerWatchdogTurnInput,
  ): Promise<{ handled: boolean; leadMailQueued: boolean }> => {
    const daemon = deps.daemon();
    let allAgents: SurfaceAgentSnapshot[] | undefined;
    if (daemon !== undefined) {
      try {
        const page = await daemon.agents.list({ filter: { includeArchived: true, includeBackground: true } });
        allAgents = page.entries.map((e) => e.agent);
      } catch {
        allAgents = undefined;
      }
    }
    const matched = resolveTaskForAgentInProject(project, input.agentId, allAgents);
    if (matched === undefined) return { handled: false, leadMailQueued: false };
    const { task, projected, snapshot } = matched;
    if (snapshot !== undefined) {
      const role = snapshot.labels?.seat ?? inferRoleFromProviderId(snapshot.provider);
      if (role === "supervisor" || role === "lead") return { handled: false, leadMailQueued: false };
    }
    const tsIso = nowIso();
    let state = syncStateForRun(project.slug, task, projected, input.agentId, tsIso);

    if (input.outcome.kind === "canceled") {
      const latest = readPeerWatchdogState(deps.stateDir, project.slug, task) ?? state;
      if (latest.watchdogStopping) {
        writePeerWatchdogState(deps.stateDir, project.slug, {
          ...latest,
          watchdogStopping: false,
          updatedAt: tsIso,
        });
        return { handled: true, leadMailQueued: false };
      }
      await flushPeerMeter(daemon, project.slug, task, input.agentId, latest.attempt, snapshot);
      writePeerWatchdogState(deps.stateDir, project.slug, {
        ...latest,
        watchdogStopping: false,
        pausedByOwner: true,
        pausedAt: tsIso,
        updatedAt: tsIso,
      });
      deps.emitStateChange?.(project.slug, "peer.paused_by_owner");
      log(`peer-watchdog: ${project.slug}/${task} Peer ${input.agentId} paused by Owner (Meter flushed)`);
      return { handled: true, leadMailQueued: false };
    }

    if (input.outcome.kind === "failed") {
      const latest = readPeerWatchdogState(deps.stateDir, project.slug, task) ?? state;
      writePeerWatchdogState(deps.stateDir, project.slug, {
        ...latest,
        watchdogStopping: false,
        updatedAt: tsIso,
      });
      await flushPeerMeter(daemon, project.slug, task, input.agentId, latest.attempt, snapshot);
      if (input.suppressPeerFailureMail === true) {
        log(`peer-watchdog: ${project.slug}/${task} Peer ${input.agentId} failure mail suppressed (quota fallback handoff active)`);
        return { handled: true, leadMailQueued: false };
      }
      const errDetail = input.outcome.error?.message ? `: ${input.outcome.error.message}` : "";
      deps.queueLeadMail(project.slug, {
        requestId: `watchdog-peer-failed:${task}:${input.agentId}:${input.turnId ?? tsIso}`,
        to: "lead",
        from: "system",
        kind: "report",
        task,
        text: `Peer ${input.agentId} turn failed on Task ${task}${errDetail}. Meter has been flushed; inspect Task state and repoke, respawn, or close.`,
      });
      deps.emitStateChange?.(project.slug, "peer.turn_failed");
      return { handled: true, leadMailQueued: true };
    }

    // input.outcome.kind === "completed"
    const latest = readPeerWatchdogState(deps.stateDir, project.slug, task) ?? state;
    const wasPaused = latest.pausedByOwner;
    writePeerWatchdogState(deps.stateDir, project.slug, {
      ...latest,
      watchdogStopping: false,
      pausedByOwner: false,
      pausedAt: null,
      handedBackAt: null,
      lastGrowthAt: tsIso,
      updatedAt: tsIso,
    });
    if (wasPaused) {
      deps.emitStateChange?.(project.slug, "peer.resumed");
    }
    return { handled: true, leadMailQueued: false };
  };

  const onAgentArchived = async (
    agentId: string,
    options?: { wasRunningAtArchive?: boolean },
  ): Promise<{
    handled: boolean;
    slug?: string;
    task?: string;
    revivable?: boolean;
    leadMailQueued?: boolean;
  }> => {
    const trimmed = typeof agentId === "string" ? agentId.trim() : "";
    if (!trimmed) return { handled: false, leadMailQueued: false };

    const markedByCallback = deps.isPluginArchived?.(trimmed) === true;
    const markedOnDisk = consumePluginArchiveMarker(deps.stateDir, trimmed);
    if (markedByCallback || markedOnDisk) {
      if (markedByCallback) deps.clearPluginArchive?.(trimmed);
      return { handled: false, leadMailQueued: false };
    }

    const daemon = deps.daemon();
    let fetchedAgent: RevivableFetchedAgent | null = null;
    if (deps.reviveBridge?.fetchAgent !== undefined) {
      try {
        fetchedAgent = await deps.reviveBridge.fetchAgent(trimmed);
      } catch {
        fetchedAgent = null;
      }
    }

    let allAgents: SurfaceAgentSnapshot[] = [];
    if (daemon !== undefined) {
      try {
        const page = await daemon.agents.list({ filter: { includeArchived: true, includeBackground: true } });
        allAgents = page.entries.map((e) => e.agent);
      } catch {
        allAgents = [];
      }
    }
    const archivedSnapshot = allAgents.find((a) => a.id === trimmed);
    const persistedFallback = readPersistedAgentFallback(deps.paseoHome ?? deps.home, trimmed);

    const lookupAgents: SurfaceAgentSnapshot[] =
      archivedSnapshot === undefined && fetchedAgent !== null
        ? [
            ...allAgents,
            {
              id: fetchedAgent.id,
              provider: fetchedAgent.provider,
              title: fetchedAgent.title,
              status: fetchedAgent.status,
              model: fetchedAgent.model,
              ...(fetchedAgent.thinkingOptionId !== undefined ? { thinkingOptionId: fetchedAgent.thinkingOptionId } : {}),
              labels: fetchedAgent.labels ?? {},
              archivedAt: fetchedAgent.archivedAt,
              requiresAttention: false,
              attentionReason: null,
              updatedAt: nowIso(),
              cwd: fetchedAgent.cwd,
              ...(fetchedAgent.workspaceId !== undefined ? { workspaceId: fetchedAgent.workspaceId } : {}),
              ...(fetchedAgent.persistence !== undefined ? { persistence: fetchedAgent.persistence } : {}),
            },
          ]
        : allAgents;

    const resolvedSeat =
      fetchedAgent?.labels?.seat ??
      archivedSnapshot?.labels?.seat ??
      persistedFallback?.labels?.seat ??
      inferRoleFromProviderId(fetchedAgent?.provider ?? archivedSnapshot?.provider ?? persistedFallback?.provider ?? "");
    if (resolvedSeat === "lead" || resolvedSeat === "supervisor") {
      return { handled: false, leadMailQueued: false };
    }

    const projects = listProjectRegistrations(deps.stateDir);
    if (projects.some((reg) => reg.lead === trimmed || reg.supervisor === trimmed)) {
      return { handled: false, leadMailQueued: false };
    }
    if (listProductRegistrations(deps.stateDir).some((prod) => prod.supervisor === trimmed)) {
      return { handled: false, leadMailQueued: false };
    }

    let candidate:
      | {
          slug: string;
          root: string;
          task: string;
          projected: ReturnType<typeof projectTask>;
          events: readonly LedgerEvent[];
          snapshot?: SurfaceAgentSnapshot;
        }
      | undefined;

    for (const project of projects) {
      const matched = resolveTaskForAgentInProject(project, trimmed, lookupAgents);
      if (matched === undefined) continue;
      candidate = {
        slug: project.slug,
        root: project.root,
        task: matched.task,
        projected: matched.projected,
        events: eventsOf(project.slug, project.root),
        snapshot: matched.snapshot,
      };
      break;
    }

    if (candidate === undefined) {
      const cor = new CorrelationRegistry(deps.stateDir).resolve(trimmed);
      if (cor !== undefined && cor.role === "agent" && cor.projectSlug && cor.task) {
        const reg = readProjectRegistration(deps.stateDir, cor.projectSlug);
        if (reg !== undefined) {
          const events = eventsOf(reg.slug, reg.root);
          const projected = projectTask(events, cor.task);
          candidate = {
            slug: reg.slug,
            root: reg.root,
            task: cor.task,
            projected,
            events,
            snapshot: lookupAgents.find((a) => a.id === trimmed),
          };
        }
      }
    }

    if (candidate === undefined) {
      return { handled: false, leadMailQueued: false };
    }

    const { slug, root, task, projected, events, snapshot } = candidate;
    const contract = projected.contract;
    if (contract === undefined) return { handled: false, leadMailQueued: false };
    if (projected.acceptance !== undefined || projected.closed !== undefined) {
      return { handled: false, leadMailQueued: false };
    }
    if (projected.status === "needs-human" || projected.verdict === "green") {
      return { handled: false, leadMailQueued: false };
    }

    // Ignore if PeerHandoff intentionally retired this outgoing Peer.
    const handoffFile = readOptionalJson(join(projectStateDir(deps.stateDir, slug), `peer-handoff-${task}.json`)) as
      | { outgoingId?: string; phase?: string }
      | undefined;
    if (handoffFile?.outgoingId === trimmed && handoffFile.phase !== "idle") {
      return { handled: false, leadMailQueued: false };
    }

    // Exclusions (SPEC §3.4.1): read-only auto-settling or active/completed complete Claim in Gate queue
    // for the current Peer run (ignore prior red-attempt claims superseded by respawn_dispatched / repoke_dispatched).
    let lastDispatchIdx = -1;
    let lastClaimIdx = -1;
    for (let i = 0; i < projected.epoch.length; i += 1) {
      const evt = projected.epoch[i]!;
      if (evt.event === "spawn_dispatched" || evt.event === "respawn_dispatched" || evt.event === "repoke_dispatched") {
        lastDispatchIdx = i;
      } else if (evt.event === "claim_reported") {
        lastClaimIdx = i;
      }
    }
    const hasClaimReported = lastClaimIdx > lastDispatchIdx;
    if (isReadOnlyPeerDisposition(contract.disposition) && hasClaimReported) {
      return { handled: false, leadMailQueued: false };
    }
    if (
      deps.isGateActive?.(slug, task) === true ||
      tasksWithOpenGate(events).has(task) ||
      projected.attempts.some((a) => a.gateOpen) ||
      hasClaimReported
    ) {
      return { handled: false, leadMailQueued: false };
    }

    const safeTask = assertPathSafeTask(task);
    const attempt = projected.currentAttempt?.attempt ?? projected.attempts.at(-1)?.attempt ?? 0;
    const reg = readProjectRegistration(deps.stateDir, slug);
    const owner = taskFactoryOf(slug, task);
    const spawnEvt = projected.epoch.findLast(
      (evt): evt is Extract<LedgerEvent, { event: "spawn_dispatched" }> => evt.event === "spawn_dispatched",
    );

    const provider =
      fetchedAgent?.provider ??
      snapshot?.provider ??
      archivedSnapshot?.provider ??
      persistedFallback?.provider ??
      spawnEvt?.provider ??
      "unknown/unknown";
    const model =
      fetchedAgent?.model ??
      snapshot?.model ??
      archivedSnapshot?.model ??
      (typeof persistedFallback?.model === "string" ? persistedFallback.model : null);
    const thinkingOptionId =
      fetchedAgent?.thinkingOptionId ??
      snapshot?.thinkingOptionId ??
      archivedSnapshot?.thinkingOptionId ??
      null;
    const worktree =
      fetchedAgent?.cwd ||
      snapshot?.cwd ||
      archivedSnapshot?.cwd ||
      persistedFallback?.cwd ||
      owner.worktreeFor(task) ||
      spawnEvt?.worktree ||
      root;
    const workspaceId =
      fetchedAgent?.workspaceId ??
      snapshot?.workspaceId ??
      archivedSnapshot?.workspaceId ??
      reg?.taskWorkspaces?.[task] ??
      null;
    const title = fetchedAgent?.title ?? snapshot?.title ?? archivedSnapshot?.title ?? null;
    const mergedLabels: Record<string, string> = {
      ...(persistedFallback?.labels ?? {}),
      ...(archivedSnapshot?.labels ?? {}),
      ...(snapshot?.labels ?? {}),
      ...(fetchedAgent?.labels ?? {}),
      seat: "agent",
      project: slug,
      task,
    };
    const persistence = normalizePersistenceHandle(
      fetchedAgent?.persistence ?? snapshot?.persistence ?? archivedSnapshot?.persistence ?? persistedFallback?.persistence,
      provider,
      snapshot?.runtimeInfo ?? archivedSnapshot?.runtimeInfo ?? persistedFallback?.runtimeInfo,
    );
    const wasRunningAtArchive =
      options?.wasRunningAtArchive ??
      (fetchedAgent?.status === "running" ||
        fetchedAgent?.status === "initializing" ||
        snapshot?.status === "running" ||
        snapshot?.status === "initializing" ||
        archivedSnapshot?.status === "running" ||
        archivedSnapshot?.status === "initializing");

    const meterSnapshot: UsageAgentSnapshotLike = {
      id: trimmed,
      provider,
      ...(model !== null ? { model } : {}),
      cwd: worktree,
      labels: mergedLabels,
      ...(persistence !== null
        ? { persistence }
        : (snapshot?.persistence ?? archivedSnapshot?.persistence ?? persistedFallback?.persistence)
          ? { persistence: (snapshot?.persistence ?? archivedSnapshot?.persistence ?? persistedFallback?.persistence)! }
          : {}),
      ...(snapshot?.runtimeInfo ?? archivedSnapshot?.runtimeInfo ?? persistedFallback?.runtimeInfo
        ? { runtimeInfo: snapshot?.runtimeInfo ?? archivedSnapshot?.runtimeInfo ?? persistedFallback?.runtimeInfo }
        : {}),
      ...(snapshot?.lastUsage ?? archivedSnapshot?.lastUsage ?? persistedFallback?.lastUsage
        ? { lastUsage: snapshot?.lastUsage ?? archivedSnapshot?.lastUsage ?? persistedFallback?.lastUsage }
        : {}),
      ...(snapshot?.createdAt ?? archivedSnapshot?.createdAt ?? persistedFallback?.createdAt
        ? { createdAt: snapshot?.createdAt ?? archivedSnapshot?.createdAt ?? persistedFallback?.createdAt }
        : {}),
    };

    await flushPeerMeter(daemon, slug, task, trimmed, attempt, meterSnapshot);

    const projectDir = projectStateDir(deps.stateDir, slug);
    mkdirSync(projectDir, { recursive: true });
    const handoverFilename = `peer-handoff-${safeTask}.md`;
    const handoverFullPath = join(projectDir, handoverFilename);
    const priorHandover = readPriorHandoverExcerpt([handoverFullPath]);

    let cleanTimeline = "";
    if (daemon !== undefined) {
      const entries = await fetchTimelineTail(daemon, trimmed, 50);
      if (entries !== undefined) {
        cleanTimeline = extractCleanTimelineText(entries, { maxEntries: 20 });
      }
    }
    const timeline = cleanTimeline !== "" ? `${INTERRUPTED_ARCHIVE_SUMMARY}\n\n${cleanTimeline}` : INTERRUPTED_ARCHIVE_SUMMARY;
    const taskEvents = events.filter((evt) => "task" in evt && evt.task === task);
    const digestEvents = taskEvents.filter((evt) => !(evt.event === "git_blocked" && (!("task" in evt) || typeof evt.task !== "string")));
    const digest = digestEvents.slice(-20).map(renderLedgerLine).join("\n");
    const git = readPeerWorktreeGitForHandover(worktree);
    const handoverBody = buildSubstituteHandover({
      digest,
      git,
      tasks: renderOpenTaskEvidence(foldTasks(events)),
      timeline,
      maxBytes: PEER_HANDOFF_MAX_BYTES,
      ...(priorHandover !== undefined ? { priorHandover } : {}),
    });
    writeFileSync(handoverFullPath, capHandoffText(handoverBody, PEER_HANDOFF_MAX_BYTES));

    const providerFamily = resolveEffectiveProviderFamily(provider, "agent", deps.stateDir, slug);
    const lane = formatPeerSeatLane(provider, model, thinkingOptionId);
    writeRevivablePeer(deps.stateDir, {
      version: 1,
      seatKind: "peer",
      agentId: trimmed,
      projectSlug: slug,
      task,
      provider,
      providerFamily,
      model,
      thinkingOptionId,
      lane,
      cwd: worktree,
      workspaceId,
      title,
      labels: mergedLabels,
      persistence,
      wasRunningAtArchive,
      archivedAt: nowIso(),
      reason: "outside-archive",
      handoverPath: handoverFilename,
    });

    const existing = readPeerWatchdogState(deps.stateDir, slug, task);
    if (existing !== undefined && existing.agentId === trimmed) {
      writePeerWatchdogState(deps.stateDir, slug, {
        ...existing,
        watchdogStopping: false,
        pausedByOwner: false,
        pausedAt: null,
        updatedAt: nowIso(),
      });
    }

    deps.emitStateChange?.(slug, "peer_outside_archive");
    return { handled: true, slug, task, revivable: true, leadMailQueued: false };
  };

  const reopenRevivablePeer = async (input: {
    slug: string;
    task: string;
    message?: string;
  }): Promise<
    | { ok: true; task: string; agentId: string; reopened: true; fallbackReplaced: boolean; summary: string }
    | { ok: false; code: string; error: string }
  > => {
    let safeTask: string;
    try {
      safeTask = assertPathSafeTask(input.task);
    } catch {
      return { ok: false, code: "invalid-task", error: `Invalid task "${input.task}"` };
    }
    const record = readRevivablePeer(deps.stateDir, input.slug, safeTask);
    if (record === undefined) {
      return { ok: false, code: "not-revivable", error: `Task ${input.task} has no revivable Peer session` };
    }
    const reg = readProjectRegistration(deps.stateDir, input.slug);
    if (reg === undefined) {
      return { ok: false, code: "unknown-project", error: `Unknown Project "${input.slug}"` };
    }
    const events = eventsOf(input.slug, reg.root);
    const projected = projectTask(events, input.task);
    const contract = projected.contract;
    if (contract === undefined) {
      clearRevivablePeer(deps.stateDir, input.slug, safeTask);
      return { ok: false, code: "unknown-task", error: `task ${input.task} has no Contract` };
    }
    if (projected.acceptance !== undefined && projected.settled) {
      clearRevivablePeer(deps.stateDir, input.slug, safeTask);
      return { ok: false, code: "already-accepted", error: `task ${input.task} is already accepted` };
    }
    if (projected.closed !== undefined) {
      clearRevivablePeer(deps.stateDir, input.slug, safeTask);
      return { ok: false, code: "already-closed", error: `task ${input.task} is closed` };
    }
    const daemon = deps.daemon();
    if (daemon === undefined) {
      return { ok: false, code: "daemon-unavailable", error: "Daemon is unavailable" };
    }

    const owner = taskFactoryOf(input.slug, input.task);
    const worktree =
      record.cwd && existsSync(record.cwd)
        ? record.cwd
        : (owner.worktreeFor(input.task) ?? reg.root);
    const loadedLanes = loadLanes(deps.stateDir, input.slug);
    const effectiveWorkerLane = loadedLanes.ok ? loadedLanes.lanes.worker : DEFAULT_LANE;
    const parsedWorker = parseLane(effectiveWorkerLane);
    const effectiveFamily =
      parsedWorker !== undefined
        ? resolveEffectiveProviderFamily(parsedWorker.provider, "agent", deps.stateDir, input.slug)
        : resolveEffectiveProviderFamily(effectiveWorkerLane, "agent", deps.stateDir, input.slug);
    const sameProviderFamily = effectiveFamily === record.providerFamily;

    const peerLabels: Record<string, string> = {
      ...record.labels,
      seat: "agent",
      project: input.slug,
      task: input.task,
      epoch: String(contract.seq),
    };

    let revivedAgent: RevivableFetchedAgent | undefined;
    if (sameProviderFamily && deps.reviveBridge !== undefined) {
      const lockToken = beginInFlightRevive({
        stateDir: deps.stateDir,
        seat: "agent",
        projectSlug: input.slug,
        task: input.task,
        agentId: record.agentId,
        ...(record.persistence?.sessionId !== undefined ? { sessionId: record.persistence.sessionId } : {}),
      });
      try {
        let outcome: ReviveAgentOutcome | undefined;
        if (record.persistence !== null && deps.reviveBridge.resumeAgent !== undefined) {
          outcome = await deps.reviveBridge.resumeAgent({
            handle: record.persistence,
            overrides: {
              ...(parsedWorker !== undefined ? { provider: `${parsedWorker.provider}/${parsedWorker.model}` } : {}),
              cwd: worktree,
              ...(parsedWorker?.model !== undefined ? { model: parsedWorker.model } : {}),
              ...(parsedWorker?.thinking !== undefined ? { thinkingOptionId: parsedWorker.thinking } : {}),
              ...(record.title !== null ? { title: record.title } : {}),
            },
          });
        }
        if (
          (outcome === undefined || !outcome.ok) &&
          record.persistence?.sessionId !== undefined &&
          record.persistence.sessionId !== "" &&
          deps.reviveBridge.importAgent !== undefined
        ) {
          outcome = await deps.reviveBridge.importAgent({
            provider: record.provider,
            providerId: record.provider,
            sessionId: record.persistence.sessionId,
            ...(record.persistence.nativeHandle !== undefined ? { providerHandleId: record.persistence.nativeHandle } : {}),
            cwd: worktree,
            ...(record.workspaceId !== null ? { workspaceId: record.workspaceId } : {}),
            labels: peerLabels,
          });
        }

        if (outcome !== undefined && outcome.ok) {
          revivedAgent = outcome.agent;
          const revivedAgentId = revivedAgent.id;

          if (parsedWorker !== undefined) {
            const currentModel =
              revivedAgent.model ??
              (revivedAgent.provider.startsWith(`${parsedWorker.provider}/`)
                ? revivedAgent.provider.slice(parsedWorker.provider.length + 1)
                : null);
            if (
              currentModel !== parsedWorker.model &&
              currentModel !== `${parsedWorker.provider}/${parsedWorker.model}`
            ) {
              try {
                await (deps.setAgentModel ?? setAgentModelViaCli)(revivedAgentId, parsedWorker.model, deps.home);
              } catch (error) {
                log(`peer-watchdog: setAgentModel(${revivedAgentId}) deferred — ${error instanceof Error ? error.message : String(error)}`);
              }
            }
            const targetThinking = parsedWorker.thinking ?? "";
            const currentThinking = revivedAgent.thinkingOptionId ?? "";
            if (currentThinking !== targetThinking && (targetThinking !== "" || currentThinking !== "")) {
              try {
                await (deps.setAgentThinking ?? setAgentThinkingViaCli)(revivedAgentId, targetThinking, deps.home);
              } catch (error) {
                log(`peer-watchdog: setAgentThinking(${revivedAgentId}) deferred — ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          }

          try {
            await daemon.agents.ref(revivedAgentId).update?.({ labels: peerLabels });
          } catch {
            // best-effort label update
          }

          associateTaskPeer(owner, input.task, revivedAgentId);

          const sessionId = revivedAgent.persistence?.sessionId ?? record.persistence?.sessionId;
          const usageWithRevive = deps.usage as
            | (UsageRuntime & {
                registerRevivedSession?: (input: {
                  slug: string;
                  seat: "supervisor" | "lead" | "agent";
                  task?: string;
                  priorAgentId: string;
                  revivedAgentId: string;
                  sessionId: string;
                  cwd?: string;
                  title?: string | null;
                  provider?: string;
                  model?: string | null;
                  agentSnapshot?: UsageAgentSnapshotLike;
                }) => Promise<unknown> | unknown;
              })
            | undefined;
          if (sessionId !== undefined && sessionId !== "" && typeof usageWithRevive?.registerRevivedSession === "function") {
            try {
              await usageWithRevive.registerRevivedSession({
                slug: input.slug,
                seat: "agent",
                task: input.task,
                priorAgentId: record.agentId,
                revivedAgentId,
                sessionId,
                cwd: worktree,
                title: revivedAgent.title ?? record.title,
                provider: revivedAgent.provider,
                model: revivedAgent.model,
                agentSnapshot: {
                  id: revivedAgent.id,
                  provider: revivedAgent.provider,
                  ...(revivedAgent.model !== null ? { model: revivedAgent.model } : {}),
                  cwd: revivedAgent.cwd || worktree,
                  labels: peerLabels,
                  ...(revivedAgent.persistence !== null ? { persistence: revivedAgent.persistence } : {}),
                },
              });
            } catch (error) {
              log(`peer-watchdog: registerRevivedSession(${revivedAgentId}) deferred — ${error instanceof Error ? error.message : String(error)}`);
            }
          }

          clearRevivablePeer(deps.stateDir, input.slug, safeTask);
          resumePeer({ slug: input.slug, task: input.task, agentId: revivedAgentId });

          const customMsg = (input.message ?? "").trim();
          const resumePrompt =
            record.wasRunningAtArchive
              ? [buildInterruptedTurnResumeNote(worktree), ...(customMsg !== "" ? [customMsg] : [])].join("\n\n")
              : customMsg;
          if (resumePrompt !== "") {
            try {
              await daemon.agents.ref(revivedAgentId).send(resumePrompt);
            } catch (error) {
              log(`peer-watchdog: reopen send(${revivedAgentId}) failed — ${error instanceof Error ? error.message : String(error)}`);
            }
          }

          return {
            ok: true,
            task: input.task,
            agentId: revivedAgentId,
            reopened: true,
            fallbackReplaced: false,
            summary: `Reopened Peer ${revivedAgentId} on Task ${input.task}`,
          };
        }
      } catch (error) {
        log(`peer-watchdog: revivePeer(${input.slug}/${input.task}) failed — falling back to fresh successor (${error instanceof Error ? error.message : String(error)})`);
      } finally {
        endInFlightRevive(lockToken);
      }
    }

    // Cross-provider OR Seat revive failed -> handover-seeded fresh replacement Peer (never wiping dirty Task worktree).
    const spawnMeta = await resolveSpawnWorkspaceAndParent(owner, daemon, input.task, worktree, deps.home);
    const dispatchThinking = projected.history.findLast(
      (event): event is Extract<LedgerEvent, { event: "spawn_dispatched" }> => event.event === "spawn_dispatched",
    )?.thinking;
    const target = await resolvePeerDispatchTarget({
      factory: owner,
      daemon,
      requestedProvider: "worker",
      projectSlug: input.slug,
      ...(dispatchThinking === undefined ? {} : { thinking: dispatchThinking }),
      ...(deps.quotaReader === undefined ? {} : { quotaReader: deps.quotaReader }),
      onLog: log,
    });
    const provider = target.lane;
    const handoffFilePath = join(projectStateDir(deps.stateDir, input.slug), record.handoverPath ?? `peer-handoff-${safeTask}.md`);
    let handoffBody = "";
    try {
      handoffBody = readFileSync(handoffFilePath, "utf8");
    } catch {
      handoffBody = "(no prior handover available)";
    }
    const digest = buildPeerWorktreeDigest(worktree, contract);
    const linkedProjects = buildLinkedSiblingManifest(deps.stateDir, input.slug);
    let referenceFindings = resolveContractReferences(owner.ledger.events, contract.referenceTasks);
    if (worktree && referenceFindings.some((finding) => finding.truncated)) {
      referenceFindings = materializeOverflowReferences(contract.workspace, worktree, referenceFindings);
    }
    let prompt = buildPeerContinuationPrompt({
      task: input.task,
      contract,
      digest,
      handoffPath: handoffFilePath,
      handoffBody,
      ...(linkedProjects.length > 0 ? { linkedProjects } : {}),
      ...(referenceFindings.length > 0 ? { referenceFindings } : {}),
    });
    if (record.wasRunningAtArchive) {
      prompt = `${prompt}\n\n${buildInterruptedTurnResumeNote(worktree)}`;
    }
    const customMsg = (input.message ?? "").trim();
    if (customMsg !== "") {
      prompt = `${prompt}\n\n${customMsg}`;
    }

    const replacedId = await createTaskPeer({
      factory: owner,
      daemon,
      task: input.task,
      worktree,
      provider,
      prompt,
      home: deps.home,
      spawnMeta,
      extraLabels: {
        seat: "agent",
        project: input.slug,
        task: input.task,
        epoch: String(contract.seq),
        ...(target.accountSlot ? { factoryAccountSlot: target.accountSlot } : {}),
      },
    });
    if (replacedId === undefined) {
      return { ok: false, code: "peer-reopen-failed", error: `Failed to create replacement Peer for Task ${input.task}` };
    }
    associateTaskPeer(owner, input.task, replacedId);
    clearRevivablePeer(deps.stateDir, input.slug, safeTask);
    resumePeer({ slug: input.slug, task: input.task, agentId: replacedId });

    return {
      ok: true,
      task: input.task,
      agentId: replacedId,
      reopened: true,
      fallbackReplaced: true,
      summary: `Reopened Task ${input.task} via fresh replacement Peer ${replacedId} (handover-seeded)`,
    };
  };

  const onSessionOpen = (input: {
    agentId: string;
    cwd?: string;
    purpose?: string;
    reason?: string;
    status?: string;
  }): boolean => {
    if (input.purpose === "history") return false;
    if (input.status === "error") return false;
    const tsIso = nowIso();
    let cleared = false;
    for (const reg of listProjectRegistrations(deps.stateDir)) {
      const states = readAllPeerWatchdogStates(deps.stateDir, reg.slug);
      for (const state of Object.values(states)) {
        if (state.agentId !== input.agentId || !state.pausedByOwner) continue;
        writePeerWatchdogState(deps.stateDir, reg.slug, {
          ...state,
          pausedByOwner: false,
          pausedAt: null,
          handedBackAt: null,
          lastGrowthAt: tsIso,
          updatedAt: tsIso,
        });
        deps.emitStateChange?.(reg.slug, "peer.resumed_in_chat");
        cleared = true;
      }
    }
    return cleared;
  };

  const resumePeer = (input: { slug: string; task: string; agentId: string }): PeerWatchdogTaskState => {
    const tsIso = nowIso();
    const existing = readPeerWatchdogState(deps.stateDir, input.slug, input.task);
    const reg = readProjectRegistration(deps.stateDir, input.slug);
    const events = reg ? eventsOf(input.slug, reg.root) : [];
    const projected = projectTask(events, input.task);
    const epochId = existing?.epochId ?? projected.contract?.event_id ?? String(projected.contract?.seq ?? "");
    const attempt = projected.currentAttempt?.attempt ?? projected.attempts.at(-1)?.attempt ?? existing?.attempt ?? 0;
    const next: PeerWatchdogTaskState = {
      ...(existing ?? freshState(input.task, epochId, attempt, input.agentId, tsIso)),
      agentId: input.agentId,
      pausedByOwner: false,
      pausedAt: null,
      handedBackAt: null,
      watchdogStopping: false,
      lastGrowthAt: tsIso,
      updatedAt: tsIso,
    };
    writePeerWatchdogState(deps.stateDir, input.slug, next);
    try {
      clearRevivablePeer(deps.stateDir, input.slug, input.task);
    } catch {
      // ignore invalid task ids
    }
    deps.emitStateChange?.(input.slug, "peer.resumed");
    return next;
  };

  const markHandedBack = (input: { slug: string; task: string; agentId?: string }): PeerWatchdogTaskState => {
    const tsIso = nowIso();
    const existing = readPeerWatchdogState(deps.stateDir, input.slug, input.task);
    let revivable: ReturnType<typeof readRevivablePeer>;
    try {
      revivable = readRevivablePeer(deps.stateDir, input.slug, input.task);
    } catch {
      revivable = undefined;
    }
    const reg = readProjectRegistration(deps.stateDir, input.slug);
    const events = reg ? eventsOf(input.slug, reg.root) : [];
    const projected = projectTask(events, input.task);
    const epochId = existing?.epochId ?? projected.contract?.event_id ?? String(projected.contract?.seq ?? "");
    const attempt = projected.currentAttempt?.attempt ?? projected.attempts.at(-1)?.attempt ?? existing?.attempt ?? 0;
    const agentId = input.agentId ?? existing?.agentId ?? revivable?.agentId ?? "";
    const next: PeerWatchdogTaskState = {
      ...(existing ?? freshState(input.task, epochId, attempt, agentId, tsIso)),
      ...(input.agentId !== undefined ? { agentId: input.agentId } : existing?.agentId ? {} : agentId !== "" ? { agentId } : {}),
      pausedByOwner: false,
      pausedAt: null,
      handedBackAt: tsIso,
      watchdogStopping: false,
      updatedAt: tsIso,
    };
    writePeerWatchdogState(deps.stateDir, input.slug, next);
    try {
      clearRevivablePeer(deps.stateDir, input.slug, input.task);
    } catch {
      // ignore invalid task ids
    }
    deps.emitStateChange?.(input.slug, "peer.handed_back");
    return next;
  };

  const clearPausedOnPeerAsk = (slug: string, task: string): void => {
    const existing = readPeerWatchdogState(deps.stateDir, slug, task);
    if (existing === undefined || !existing.pausedByOwner) return;
    const tsIso = nowIso();
    writePeerWatchdogState(deps.stateDir, slug, {
      ...existing,
      pausedByOwner: false,
      pausedAt: null,
      lastGrowthAt: tsIso,
      updatedAt: tsIso,
    });
    deps.emitStateChange?.(slug, "peer.resumed_by_ask");
  };

  return {
    sweepProject,
    onPeerTurnEnded,
    onAgentArchived,
    reopenRevivablePeer,
    onSessionOpen,
    clearPausedOnPeerAsk,
    resumePeer,
    markHandedBack,
    getState: (slug: string, task: string) => readPeerWatchdogState(deps.stateDir, slug, task),
    isPausedByOwner: (slug: string, task: string) => readPeerWatchdogState(deps.stateDir, slug, task)?.pausedByOwner === true,
    isSuppressed: (slug: string, task: string) => {
      const state = readPeerWatchdogState(deps.stateDir, slug, task);
      return state?.pausedByOwner === true || state?.handedBackAt != null;
    },
  };
}

export type PeerWatchdogRuntime = ReturnType<typeof createPeerWatchdog>;

function agentIsStoppedOrIdle(agent: SurfaceAgentSnapshot): boolean {
  return !peerIsRunning(agent);
}
