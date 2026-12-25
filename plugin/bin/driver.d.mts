/**
 * The driver's declaration — see driver.mjs for why it exists (plain .mjs,
 * no build step, no plugin server imports). test/driver.test.ts runs the
 * pure pieces; the daemon-RPC half is proven live on the trial home.
 */

export declare const POLL_MS: number;
export declare const STAGGER_MS: number;
export declare const STALL_WARN_MS: number;
/** The slow door's bound (ADR 0007): no timeline `seqEnd` growth for this long is a death — fixed in code, never configuration. */
export declare const ZERO_GROWTH_DEAD_MS: number;
/** The Lead's denial-stall grace (v0.0.10): fixed in code, never configuration. */
export declare const GRACE_MS: number;
/** How long a spent re-poke stays answerable before `needs_human` (v0.0.10). */
export declare const RE_STALL_MS: number;
/** The Attempt ceiling (ADR 0008 §1): a Task may open at most 3 Attempts. */
export declare const MAX_ATTEMPTS: number;

/** Since v0.0.14: `skills` renders the `Required skills to open first` mandate at the top, and `branch` (default the task id) names the branch the agent is already on — `factory/<task>` on the worktree path. Since v0.5.0 (ticket 03): a read-only `disposition` (`architect | reviewer | scout`) swaps the fixed body for the fenced no-commit brief. Since ADR 0069: optional `reopenConditions` renders a prominent `Reopen if:` block and closes with the topology-blind `agent_ask` premise-check reminder. */
export declare function renderBrief(task: string, pathValue: string, description?: string, skills?: readonly string[], branch?: string, disposition?: string, reopenConditions?: readonly string[]): string;
export declare function splitProvider(value: string): { provider: string; model: string | undefined };
export declare function renderRunBanner(tasks: readonly string[], provider: string): string;

/**
 * The spawn request one task's spool round-trip carries (v0.5.0 ticket 04,
 * ADR 0054 §4): the invocation facts plus the optional per-dispatch
 * `thinking` tier and its `thinkingReason` — present only when supplied.
 */
export declare function driverSpawnRequest(input: {
  id: string;
  driverProjectSlug?: string;
  task: string;
  provider: string;
  explicitProvider?: boolean;
  arity: number;
  worktree?: string;
  thinking?: string;
  thinkingReason?: string;
}): { id: string; kind: "spawn"; [key: string]: unknown };

/**
 * The lane the driver's own agent create runs under — the spool's
 * provider-adaptive `resolvedProvider` on the SLP path when a thinking tier
 * was requested (ticket 04).
 */
export declare function effectiveCreateLane(input: {
  resolvedProvider?: string;
  provider: string;
}): string;

/** v0.0.92 (ADR 0045 §1): with resolution options the read lands on the target Project's isolated `<stateDir>/projects/<slug>/ledger.jsonl` (explicit `project`, the invocation `workspace`/cwd, or the unique Task lookup across `tasks`); omitted options keep the legacy root ledger. */
export interface DriverLedgerOptions {
  project?: string;
  projectSlug?: string;
  workspace?: string;
  cwd?: string;
  task?: string;
  tasks?: readonly string[];
}
export declare function readDriverLedger(stateDir: string, options?: DriverLedgerOptions): Record<string, unknown>[];
export declare function contractFromLedger(events: readonly Record<string, unknown>[], task: string): Record<string, unknown> | undefined;
export interface DriverOutcome {
  attempt: number;
  verdict: string | undefined;
  sha: string | undefined;
  reportPath: string | undefined;
  allowed: number;
  denied: number;
  blocked: number;
  accepted: boolean;
}
export declare function taskOutcome(events: readonly Record<string, unknown>[], task: string): DriverOutcome;

export declare function prepareWorkspace(
  workspace: string,
  task: string,
): { ok: true; branchExisted: boolean } | { ok: false; reason: string };

export declare class DaemonConnectionError extends Error {}
export declare class DaemonRpc {
  constructor(home: string);
  readonly features: Record<string, unknown> | null;
  get connected(): boolean;
  connect(timeoutMs?: number): Promise<void>;
  request(
    message: Record<string, unknown>,
    options: { responseType: string; timeoutMs?: number },
  ): Promise<Record<string, unknown>>;
  deliver(msg: Record<string, unknown>): void;
  rejectAllPending(err: Error): void;
  close(): void;
}

export declare function createTaskAgent(
  rpc: DaemonRpc,
  input: {
    task: string;
    idempotencyKey?: string;
    provider: string;
    model?: string;
    thinking?: string;
    cwd: string;
    brief: string;
    parent?: string;
    parentAgentId?: string;
    leadAgentId?: string;
    workspaceId?: string;
    projectSlug?: string;
    project?: string;
  },
): Promise<string>;

export interface AgentFate {
  terminal: boolean;
  fate?: "finished" | "died" | "closed";
  reason?: string;
}
export declare function agentFate(agent: Record<string, unknown>): AgentFate;

// ---- the Lead rider (v0.0.10 / v0.0.12) ----

/** The re-poke's fixed text — only the task and the denial's rule interpolate. */
export declare function repokeText(task: string, rule: string): string;

export interface LeadDenial {
  seq: number;
  ts: string;
  rule: string;
}
export type LeadDecision =
  | { act: "poke"; denial: LeadDenial }
  | { act: "needs-human"; reason: "denied-again" | "silent-after-repoke"; evidence: { denial: number; repoke: number } }
  | { act: "needs-human"; reason: "attempt-ceiling"; evidence: { attempt: number; gate: number } }
  | { act: "watch"; why: string }
  | { act: "clear" };
/** The Lead's one decision over a task's ledger slice — pure ledger arithmetic (graceMs/reStallMs: test knobs, the code defaults are the fixed law). */
export declare function leadDecision(
  events: readonly Record<string, unknown>[],
  task: string,
  now?: number,
  windows?: { graceMs?: number; reStallMs?: number },
): LeadDecision;
/** Post-spawn evidence of life — defense-in-depth on the fast door only (ADR 0007 §4): any task event after this run's spawn that is not the driver's or the Lead's own writing. */
export declare function idleIsFinish(events: readonly Record<string, unknown>[], task: string): boolean;

export declare function supersededRun(events: readonly Record<string, unknown>[], task: string, runSeq: unknown): boolean;

export declare function postSpawnLife(events: readonly Record<string, unknown>[], task: string): boolean;
/** This run's `gate_finished`, if the ledger already holds one — the null lane's finish signal. */
export declare function verdictOfThisRun(events: readonly Record<string, unknown>[], task: string): Record<string, unknown> | undefined;

/** The daemon's usage snapshot reduced to the four meter fields, present only when finite (v0.0.8). */
export interface MeterUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
}
export declare function usageOf(lastUsage: unknown): MeterUsage;
/** The re-fetch race rule: the later snapshot wins unless it came back emptier. */
export declare function pickUsage(terminal: MeterUsage, refetched: MeterUsage): MeterUsage;

export interface ObserveEntry {
  provider?: string;
  task: string;
  agentId: string;
  workspace?: string;
  brief?: string;
  leadAgentId?: string;
  workspaceId?: string;
  projectSlug?: string;
  /** Set the moment the task lands its terminal state — the loop's own bookkeeping. */
  terminal?: { terminal?: boolean; fate: string; reason?: string };
  /** The terminal usage capture (v0.0.8) — undefined until a terminal moment. */
  usage?: MeterUsage;
  /** The highest timeline `seqEnd` witnessed — the life-signal tracker both watch lanes fold (v0.0.11, ADR 0007). The loop initializes it. */
  timelineSeq?: number;
  /** True when the current agent's terminal meter was already submitted inside `observeTasks` (e.g., on `died-after-respawn`). */
  metered?: boolean;
  /** The ledger seq of the spawn/respawn this watch's agent was created under (v0.8.5) — a newer one supersedes the watch. */
  runSeq?: number;
  /** True while an idle Peer with no ledger outcome is held open (v0.8.5) — logs the hold once. */
  holdingIdle?: boolean;
}
export declare function observeTasks(
  rpc: DaemonRpc | {
    connected: boolean;
    features?: Record<string, unknown> | null;
    request(message: Record<string, unknown>, options: { responseType: string; timeoutMs?: number }): Promise<Record<string, unknown>>;
    close(): void;
  },
  entries: ObserveEntry[],
  options?: {
    pollMs?: number;
    log?: (message: string) => void;
    onTerminal?: (entry: ObserveEntry) => void | Promise<void>;
    /** The Lead rider's surfaces (v0.0.10): the ledger its predicate reads, the spool its two acts submit through. */
    stateDir: string;
    spoolRoot: string;
    /** The `provider[/model]` string for ADR 0008 Respawn + dead-agent metering. */
    provider?: string;
    /** v0.0.92: the run's resolved per-Project ledger context — every watch-loop read lands on the same Project's ledger. */
    ledgerOptions?: DriverLedgerOptions;
    /** Test knobs (defaults are the fixed laws: ZERO_GROWTH_DEAD_MS, GRACE_MS, RE_STALL_MS). */
    missingDeadMs?: number;
    graceMs?: number;
    reStallMs?: number;
  },
): Promise<void>;

export interface RunDriverInput {
  home: string;
  stateDir: string;
  spoolRoot: string;
  tasks: string[];
  provider: string;
  /** v0.0.92 (ADR 0045 §1): explicit `--project <slug>` — names the target Project's isolated ledger and rides the spawn request. */
  project?: string;
  waitSecs?: number;
  pollMs?: number;
  staggerMs?: number;
  log?: (message: string) => void;
}
export declare function runDriver(input: RunDriverInput): Promise<number>;
