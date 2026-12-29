/**
 * Ledger event shapes — the v0.0.1 contract with the roadmap doc
 * (`research/03-hands-on/05-lo-trinh-paseo-factory.md` §2), as amended by the
 * ADRs. The five §2 events keep their order; the changes on top: every event
 * carries `ts` (ADR 0003), every event after the Contract carries the Attempt
 * number it belongs to (ADR 0003), the Contract fixes the Workspace (ticket 08
 * / ADR 0002 — the Owner chooses where the Gate runs, never the Agent), and
 * `claim_reported` replaces §2's `done_reported` (ADR 0003: the Agent makes a
 * Claim, never "done"). `attempt_accepted` is ADR 0002: only the Owner accepts,
 * and acceptance names one green Attempt. `fresh_eyes_written` is v0.0.2
 * (ticket 03): one advisory line between a green `gate_finished` and its
 * `report_written` — evidence for the Owner, never a second Verdict.
 * The choke events (`permit_allowed` / `permit_denied` / `git_blocked`,
 * v0.0.4) are task-scoped but NOT attempt-scoped: a permit ask belongs to
 * the work before any Claim, and a git block to any moment — so they carry
 * no `attempt`, and `git_blocked` may carry no `task` at all (the shim
 * refuses no matter who runs it; the ledger records what it can bind).
 * The spawn events (`spawn_dispatched` / `spawn_refused`, v0.0.5) are the
 * driver's arrival in the ledger: the plugin records one line per spawn
 * request — allowed or refused — before any agent exists, so they too carry
 * no `attempt` (ADR 0004's amendment: the driver never writes, the plugin
 * validates and records). `watch_written` is v0.0.6 (ticket 03): the
 * record-only Jev pass's one line — it lands beside `fresh_eyes_written`
 * on BOTH verdicts (the stuck-loop battery arm is red by construction),
 * and nothing downstream branches on it (record-only law).
 * `retro_written` is v0.0.7 (ticket 03): the first factory-level event — no
 * task, no attempt, like every Retro line — one per on-demand Retro pass,
 * written only when the pass produced its proposals file (file first, then
 * the line; a refused Retro writes no line at all).
 * `meter_written` is v0.0.8 (ticket 03): the Meter's one line per task per
 * driver run — task-scoped like the spawn lines, because usage spans the
 * whole run. The dollars it carries are live-only truth: the daemon keeps
 * usage in memory per agent and persists it nowhere, so the driver must
 * capture `lastUsage` at the task's terminal moment and submit it through
 * the spool (ADR 0004's third amendment) before the agent dies or the
 * daemon restarts — after that, the fact is gone for good.
 * v0.0.9 (ADR 0006) adds no event kinds: the two Owner acts gain field
 * stamps instead — `by` on `contract_set`, `accepted_by` on
 * `attempt_accepted` — each the submitting shell's identity ("the Ledger
 * always records who accepted"), so a delegated Owner seat's acts are
 * attributable line by line.
 * v0.0.10 opens the Lead seat (ADR 0006 §3–§4) with three kinds, all
 * task-scoped and attempt-less (the stall precedes any Claim — the choke and
 * spawn lines' own precedent) and all driver-sourced through the spool (the
 * meter precedent — the one-writer law holds): `repoke_dispatched` /
 * `repoke_refused` mirror the spawn pair (the plugin judges the Lead's one
 * spend, one line either way, the dispatch line IS the spent marker), and
 * `needs_human` is the named end for a stall that survived its re-poke
 * (ADR 0006 §4's first escalation kind). No `by:` stamp on any of the three:
 * the v0.0.9 stamps name delegated Owner acts, and the Lead's v1 loop is the
 * only writer of its kinds — the kind itself is the attribution.
 */

import type { LandingResult } from "./workspace.ts";
import type { PeerThinkingLevel } from "./lanes.ts";
import type { ProjectReleaseMode } from "./project-settings.ts";

export type Verdict = "red" | "green";

/** The Attempt ceiling (v0.0.12, ADR 0008 §1): a Task may open at most three Attempts — fixed in code, never configuration. */
export const MAX_ATTEMPTS = 3;

/**
 * The whole event vocabulary — single source for types and validation. The
 * first eight are the attempt-scoped loop in ledger order; the choke
 * vocabulary (v0.0.4) and the spawn vocabulary (v0.0.5) follow, appended
 * after their host loops; the driver's meter line (v0.0.8) and the Lead's
 * three lines (v0.0.10) ride beside the spawn events; `retro_written`
 * (v0.0.7) closes as the one factory-level event.
 */
export const EVENT_NAMES = [
  "ledger_schema",
  "contract_set",
  "gate_queued",
  "claim_reported",
  "gate_started",
  "gate_finished",
  "fresh_eyes_written",
  "watch_written",
  "report_written",
  "attempt_accepted",
  "permit_allowed",
  "permit_denied",
  "git_blocked",
  "spawn_dispatched",
  "spawn_refused",
  "meter_written",
  "repoke_dispatched",
  "repoke_refused",
  "respawn_dispatched",
  "respawn_refused",
  "peer_asked",
  "needs_human",
  "retro_written",
  "task_closed",
  "release_published",
  "release_failed",
  "store_release_started",
  "store_release_paused",
  "store_release_completed",
  "store_release_failed",
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

/**
 * The five SLP Peer dispositions (ADR 0053 §3, ADR 0096) — the Contract's optional role
 * stamp. Omitted reads as `"engineer"` everywhere the field is consumed; `"designer"` is
 * writable for pure visual/UX/Store-asset waves; the read-only three (`architect`,
 * `reviewer`, `scout`) are fenced from writing and close without a branch merge.
 */
export const PEER_DISPOSITIONS = ["engineer", "designer", "architect", "reviewer", "scout"] as const;
export type PeerDisposition = (typeof PEER_DISPOSITIONS)[number];

/**
 * The four SLP handoff outcomes (ADR 0053 §4) — the Peer's own one-word
 * summary of where the work stands when the lease goes back.
 */
export const PEER_HANDOFF_OUTCOMES = ["complete", "partial", "blocked", "reopen"] as const;
export type PeerHandoffOutcome = (typeof PEER_HANDOFF_OUTCOMES)[number];

/** Bounded reopening conditions attached to a Contract (ADR 0069). */
export const MAX_REOPEN_CONDITIONS = 8;
export const MAX_REOPEN_CONDITION_CHARS = 240;

/** Bounded prior-task reference handoff caps attached to a Contract. */
export const MAX_REFERENCE_TASKS = 4;
export const MAX_REFERENCE_TASK_BYTES = 8 * 1024;
export const MAX_REFERENCE_TOTAL_BYTES = 20 * 1024;

/** Two-tier verification gate classification: fast slice (`wave`) vs full milestone/release (`checkpoint`). */
export const CONTRACT_GATE_TIERS = ["wave", "checkpoint"] as const;
export type ContractGateTier = (typeof CONTRACT_GATE_TIERS)[number];

/** Peer feedback / challenge kinds recorded by `peer_asked` (ADR 0069). */
export const PEER_ASK_KINDS = ["reopen_premise", "gate_mismatch", "dependency", "clarify", "blocked", "partial"] as const;
export type PeerAskKind = (typeof PEER_ASK_KINDS)[number];

/** Architectural layers for `peer_asked` (ADR 0069). */
export const PEER_ASK_LAYERS = ["foundation", "dependency", "lifecycle", "API", "ownership", "verification"] as const;
export type PeerAskLayer = (typeof PEER_ASK_LAYERS)[number];

/** Admission sources for `peer_asked` (ADR 0069). */
export const PEER_ASK_SOURCES = ["agent_ask", "agent_claim", "legacy_blocker"] as const;
export type PeerAskSource = (typeof PEER_ASK_SOURCES)[number];

/** Repoke dispatch kinds (ADR 0069). */
export const REPOKE_KINDS = ["denial-stall", "ruling"] as const;
export type RepokeKind = (typeof REPOKE_KINDS)[number];
export const REPOKE_MESSAGE_MAX_CHARS = 1000;

/**
 * The Peer-authored half of the six-field handoff (ADR 0053 §4, spec lines
 * 66-77): `outcome`, `scope`, `verification`, and `unknowns` are required and
 * non-empty at admission; `ownership` is optional and defaults to
 * `"lease returned"`. The sixth field — `Snapshot` — is never Peer-supplied:
 * it is synthesized at render time from the attempt's own ledger facts (the
 * resolved commit, the `factory/<task>` branch, the Task worktree).
 */
export interface PeerHandoffFields {
  outcome: PeerHandoffOutcome;
  scope: string;
  verification: string;
  unknowns: string;
  ownership?: string;
}

/**
 * The read-only three (ADR 0053 §3, ticket 05): fenced from writing in the
 * Task worktree on every layer (the Layer-2 choke judges, the Layer-1
 * pre-tool hook, the Layer-3 git shim) and closed on accept without a branch
 * merge. `plugin/bin/git-shim.mjs` and `plugin/bin/agy-pre-tool-hook.mjs`
 * carry the same three names as plain-JS mirrors — neither can import this
 * module at exec time.
 */
export const READ_ONLY_PEER_DISPOSITIONS = ["architect", "reviewer", "scout"] as const;
export function isReadOnlyPeerDisposition(disposition: PeerDisposition | undefined): boolean {
  return (READ_ONLY_PEER_DISPOSITIONS as readonly string[]).includes(disposition ?? "");
}

/** Assigned by the ledger at append time — ISO 8601 UTC (ADR 0003). */
export type Timestamp = string;

/** Optional on readable legacy records; required by the v2 validator. */
export interface EventIdentityMetadata {
  schema_version?: 1 | 2;
  event_id?: string;
  epoch_id?: string;
  provenance?: { writer_id: string | null };
  /** Stable targets for numeric Ledger references (never Attempt/mailbox numbers). */
  references?: Partial<Record<LedgerReferenceField, string>>;
}

export const LEDGER_REFERENCE_KINDS = { denial: "permit_denied", repoke: "repoke_dispatched", gate: "gate_finished", spawn: "spawn_dispatched", respawn: "respawn_dispatched", contract: "contract_set" } as const;
export type LedgerReferenceField = keyof typeof LEDGER_REFERENCE_KINDS;

/** Unknown-Task dispatch refusals are factual records outside any Contract. */
export function eventAllowsUnboundEpoch(kind: string): boolean {
  return kind === "spawn_refused" || kind === "respawn_refused" || kind === "repoke_refused";
}

/** A newly assigned final sequence fences upgraded files from older writers.
 * Existing rows keep their original sequence addresses before this marker.
 */
export interface LedgerSchema extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "ledger_schema";
  schema_version: 2;
  version: 2;
  ledger_id: string;
  writer_id: string;
}

export interface ContractSet extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "contract_set";
  /** Historical: Scrum-era Ledgers recorded an execution binding here (ADR 0056). Read and ignored; never written. */
  execution?: unknown;
  task: string;
  /** The Workspace fixed by the Owner — the Gate's cwd and the artifact base. Absolute path. */
  workspace: string;
  gate: string;
  artifact: string;
  /** Path prefixes (workspace-relative) the task may touch. Omitted = unrestricted. */
  scope?: string[];
  /**
   * The commit the Workspace sat at when the Contract was set — the diff base
   * for the scope check and the fresh-eyes pass. Recorded on every Contract
   * since v0.0.2 (ticket 03 R2); pre-0.0.2 Contracts predate it.
   */
  base?: string;
  /** Marks the fresh-eyes pass ON for this task (ADR 0005 default: off). */
  freshEyes?: true;
  /**
   * Marks the watch pass ON for this task (v0.0.6; ADR 0005 symmetry — off
   * unless marked). The pass runs post-verdict on BOTH verdicts and is
   * record-only: no notification, no escalation, verdicts unchanged.
   */
  watch?: true;
  /**
   * The task's assignment in the Owner's own words (v0.0.6 description-slot
   * rider), fixed with the rest of the done-criteria before the Agent starts.
   * The driver's brief carries it — retiring the v0.0.5 TASK.md seed
   * workaround, where agents had to discover the assignment from the
   * workspace.
   */
  description?: string;
  /**
   * The SKILL.md workflows the working Agent must open first (v0.0.14, ADR
   * 0010 §6) — the Lead's way to mandate a method, not just an outcome. Skill
   * names, recorded verbatim; the driver's brief renders them at the top.
   * Pre-0.0.14 Contracts predate the field.
   */
  skills?: string[];
  /**
   * Who set the Contract (v0.0.9, ADR 0006): the submitting shell's stamp,
   * carried from the spool request — the delegated Owner agent's
   * `PASEO_AGENT_ID` where the daemon's env carried one, `owner` on the human
   * CLI path. Pre-0.0.9 Contracts predate the stamp.
   */
  by?: string;
  /**
   * The Peer's SLP disposition (ADR 0053 §3): exactly one of
   * `engineer | architect | reviewer | scout`. Omitted = the `engineer`
   * default — pre-0053 Contracts predate the field and are never migrated.
   */
  disposition?: PeerDisposition;
  /**
   * Optional per-Contract Gate timeout in seconds (`60..3600`, ADR 0068).
   * Omitted = `900` seconds (`DEFAULT_CONTRACT_TIMEOUT_SECONDS`); historical
   * `contract_set` lines predate this field and replay using the default.
   */
  timeoutSeconds?: number;
  /**
   * Optional explicit conditions under which the Peer should pause and ask/reopen
   * via `agent_ask` instead of forcing an implementation (ADR 0069).
   */
  reopenConditions?: string[];
  /**
   * Optional list of up to 4 completed Task IDs (typically `scout` or
   * `architect`) whose sanitized technical handoff findings are injected into
   * the Peer's prompt so it does not re-scout the repo.
   */
  referenceTasks?: string[];
  /**
   * Optional verification gate tier: `"wave"` (default on legacy/writable
   * contracts — fast compile/typecheck + targeted slice tests) or
   * `"checkpoint"` (full regression suite + build/E2E at milestones, shared-core
   * changes, or pre-release).
   */
  gateTier?: ContractGateTier;
}

export interface GateQueued extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "gate_queued";
  task: string;
  attempt: number;
  sha: string;
  /** Optional queue entry id assigned by the daemon's Gate queue. */
  id?: string;
  agent?: string;
  handoff?: PeerHandoffFields;
  mechanical?: "lead_verify";
}

export interface ClaimReported extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "claim_reported";
  task: string;
  /** The Attempt this Claim opened — assigned by the factory, numbered from 1 per task. */
  attempt: number;
  /** The Agent's raw claimed sha — its exact word, resolved later by the gate station. */
  sha: string;
  /**
   * Who claimed, when the plugin knows the submitter (spool claims stamped
   * with the agent id; direct CLI claims carry no spool, so no agent).
   */
  agent?: string;
  /**
   * The Peer's six-field handoff (ADR 0053 §4): the four required fields
   * verbatim plus `ownership` defaulted to `"lease returned"` by admission.
   * Optional on the line so pre-0053 claims stay valid on read; required at
   * admission from this change on. `snapshot` is never stored here — it is
   * synthesized from the attempt's own ledger facts at render time.
   */
  handoff?: PeerHandoffFields;
  /**
   * The Lead's `lead_verify` mechanical re-run — the one non-Peer claim
   * (ADR 0053 §4 scopes the handoff law to Peer claims): carried instead of
   * a handoff, never alongside one, so no Peer outcome is forged on the
   * Lead's own re-verification and any reader of the line can tell the two
   * apart.
   */
  mechanical?: "lead_verify";
}

export interface GateStarted extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "gate_started";
  task: string;
  attempt: number;
  cmd: string;
}

export interface GateFinished extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "gate_finished";
  task: string;
  attempt: number;
  /** Process exit code, or null when the gate was killed (timeout / signal) or never ran. */
  exit: number | null;
  verdict: Verdict;
  note: string;
  /** The full commit the Verdict attests — present whenever the claimed sha resolved (ADR 0002). */
  sha?: string;
  /**
   * The persisted full gate output (`gate-<task>-<attempt>.log` in stateDir),
   * present whenever the gate ran — the ledger alone can find the evidence
   * (ticket 02a). The `note` stays a one-line summary.
   */
  outputPath?: string;
}

/**
 * The fresh-eyes line (ticket 03): one read-only pass by a different model
 * after a green Verdict. `outcome` is the countable noise instrument; on
 * `failed`, `finding` carries the error — deaths are visible, never swallowed.
 */
export interface FreshEyesWritten extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "fresh_eyes_written";
  task: string;
  attempt: number;
  /** The model id actually used, from the plugin's eye config (ticket 04). */
  model: string;
  outcome: "concern" | "clear" | "failed";
  /** The eye's words, ≤ ~120 words — "what did the eye see". */
  finding: string;
  /** Pass latency, for the 0.0.2 live run's cost/noise questions. */
  durationMs: number;
}

/**
 * The watch line (v0.0.6, ticket 03; questions shrunk to four in v0.0.7
 * ticket 04 rider #1, back to five in v0.0.8 ticket 03 rider #1): one
 * record-only pass that asked the Watch questions of one Attempt — red and
 * green both. `answers` maps every question name to its yes-probability, or
 * null when the response did not answer it (a partially-answered response is
 * `outcome: "failed"` with `error` naming the missing — never a silent gap).
 * Priors are NOT here: the API has no prior field, and joining the §6 priors
 * is the operator's act at close-out. On `failed`, `error` carries the
 * reason — deaths are visible.
 */
export interface WatchWritten extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "watch_written";
  task: string;
  attempt: number;
  /**
   * The dated snapshot the response named (e.g. `typesafe/jev-1.13-20260917`),
   * recorded verbatim — drift is visible in the ledger. When the call never
   * got a response, the pinned request model stands in.
   */
  model: string;
  outcome: "written" | "failed";
  /** Present whenever a response arrived: every question name → noul double, or null. */
  answers?: Record<string, number | null>;
  /** Present whenever a response arrived: cost is the response's own, or the ÷MTok fallback. */
  usage?: { input_tokens: number; cost: number };
  /** Pass latency. */
  durationMs: number;
  /** On failed: the reason, named (timeline unavailable, missing answers, transport, budget). */
  error?: string;
}

export interface ReportWritten extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "report_written";
  task: string;
  attempt: number;
  path: string;
}

export interface AttemptAccepted extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "attempt_accepted";
  task: string;
  attempt: number;
  /**
   * Who accepted (v0.0.9, ADR 0006: "the Ledger always records who accepted")
   * — the submitting shell's stamp, the same law as the Contract's `by`:
   * the delegated Owner agent's id or `owner`. Pre-0.0.9 lines predate it.
   * Since v0.0.14 (ADR 0010 §3) the three seat names carry authority
   * semantics — `owner`/`supervisor` unconditional, `lead` conditional on a
   * green attempt outside needs_human (ADR 0030; `lead-accept-refused`
   * otherwise); any other string records verbatim with no seat privileges.
   */
  accepted_by?: string;
  /**
   * The local-landing outcome (v0.0.14, ADR 0010 §4), present only when the
   * task ran in a managed Task worktree: `landed` — claimedCommit is in
   * `<project-root>`'s local branch history and the temporary worktree is
   * removed — or `pending-conflict` — the acceptance recorded while the root
   * was dirty or the integration conflicted, with branch `factory/<task>`
   * and the worktree preserved for resolution. Never a `git push`: remote
   * landing stays a human act. Absent on the legacy shared-checkout path
   * and pre-0.0.14 lines. The vocabulary is LandingResult's (workspace.ts)
   * — one declaration, both halves of the landing.
   */
  landing?: LandingResult["landing"];
  /** The pending-conflict's reason — the conflict the Lead or Supervisor resolves. */
  landingNote?: string;
  /** Optional Watch soft-block acknowledgement reason (`>= 10` non-whitespace chars; ADR 0074). */
  watchAck?: string;
}

/**
 * The choke allowed a contracted agent's permit ask (v0.0.4). One line per
 * judged ask — allowed asks are the permit parade made countable; paseo
 * persists permission decisions nowhere, so this line is the only record.
 * v0.0.89 (ADR 0045 §3) makes the line LEAN: `{ task, agent, name, kind }`
 * without the command body, which stays strictly `permit_denied` /
 * `git_blocked` evidence — and `Supervisor`/`Lead` allowed asks record no
 * line at all (seats are deny-only in the Ledger). `command` remains an
 * optional field so historical Ledger lines carrying it stay valid on read;
 * no migration of existing lines.
 */
export interface PermitAllowed extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "permit_allowed";
  /** The task whose live Contract bound the asking agent to the choke. */
  task: string;
  /** The asking agent's id — a daemon agent, or the spool asker's name. */
  agent: string;
  /** The tool name from the ask (e.g. `Bash`, `Write`). */
  name: string;
  /** The ask kind: "tool" | "plan" | "question" | "mode" | "other". */
  kind: string;
  /** What the ask aimed at: the exact shell line (`detail.command`), or the write/edit ask's target file path. Historical lines carry it; v0.0.89 lean recording omits it on Peer `permit_allowed` and always on seat allows. */
  command?: string;
}

/** The choke denied a contracted agent's permit ask — one line, rule and reason named. */
export interface PermitDenied extends Omit<PermitAllowed, "event"> {
  event: "permit_denied";
  /** Which deny-list entry fired (e.g. `policy:S1-git-vocabulary`). */
  rule: string;
  /** One line saying what the rule caught. */
  reason: string;
}

/**
 * The git shim refused a dangerous argv at exec time (v0.0.4). Written by the
 * plugin from the shim's log line, deduplicated by `blockId` across plugin
 * lifetimes. `task` is present exactly when the refusal's cwd sat inside a
 * live Contract's workspace — the shim refuses regardless.
 */
export interface GitBlocked extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "git_blocked";
  task?: string;
  /** The agent whose shell ran the refused git, when the daemon stamped one. */
  agent?: string;
  /** The refused argv, joined back into one line. */
  command: string;
  /** Which refusal-list class fired (e.g. `git:force-push`). */
  rule: string;
  reason: string;
  /** The shell's cwd at the refusal — what bound it to a task, or did not. */
  cwd: string;
  /** The shim log line's id — ingestion's exactly-once key. */
  blockId: string;
}

/**
 * The plugin let a driver's spawn request through (v0.0.5, ADR 0004
 * amendment): the task's Contract checked out against the spawn rules —
 * known, unaccepted, scoped when the invocation runs parallel, workspace
 * clear of other live Contracts — and the driver may now create the agent.
 * The agent id is deliberately absent: the plugin writes this line before
 * the agent exists (the driver's RPC create comes after the ok).
 */
export interface SpawnDispatched extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "spawn_dispatched";
  task: string;
  /** The `provider[/model]` string the driver asked to run the task under. */
  provider: string;
  /** How many tasks the spawning invocation carried — the run's parallel width. */
  arity: number;
  /**
   * The managed Task worktree this run executes in (v0.0.14, ADR 0010 §4) —
   * `<projectStateDir>/worktrees/<task>` on branch `factory/<task>`, allocated
   * by the driver before this line exists. The `provider`/`arity` precedent
   * was recorded-never-interpreted; this field is the one deliberate
   * exception — `claim` executes against it, `liveContractFor` binds the
   * worktree agent's asks through it, and accept's landing reads it back.
   * Absent on the legacy shared-checkout path and pre-0.0.14 lines.
   */
  worktree?: string;
  /**
   * The per-dispatch reasoning-effort tier the Lead requested (v0.5.0, ADR
   * 0054 §4) — one of `low | medium | high | xhigh | max`. Recorded, and
   * resolved provider-adaptively at the spawn call site against the provider
   * catalog; absent when the dispatch rode the configured `worker` lane as-is.
   */
  thinking?: PeerThinkingLevel;
  /**
   * The Lead's one sentence explaining why the Task warrants `thinking` —
   * required whenever `thinking` is supplied (the refusal names the law).
   * Absent when no tier was requested.
   */
  thinkingReason?: string;
}

/**
 * The plugin refused a driver's spawn request — one line naming the rule
 * that fired, so a refused spawn is a recorded fact, not a CLI complaint.
 * No agent exists for this line; the driver reports it and moves on.
 */
export interface SpawnRefused extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "spawn_refused";
  task: string;
  provider: string;
  arity: number;
  /** Which spawn validation fired (e.g. `spawn:scope-mandatory`). */
  rule: string;
  /** One line saying what the rule caught. */
  reason: string;
}

/**
 * The daemon's usage snapshot as the Meter records it — the single source
 * for the shape (events.ts is the vocabulary's home): camelCase verbatim,
 * each field present only when the lane provided it. Claude meters tokens
 * plus a cumulative USD estimate (`totalCostUsd`); copilot counts tokens at
 * most — ACP has no cost field — and its dollars are a subscription fact,
 * never a measurement. An empty object is the honest "capture ran, the lane
 * reported nothing" (the all-null `watch_written.usage` trap this verbatim
 * rule avoids: absent means absent, nothing poses as zero).
 */
export interface MeterUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
}

/**
 * The Meter's one line (v0.0.8, ticket 03) — the post-verdict capture of
 * what one task's run cost its lane. The driver reads the daemon's
 * `lastUsage` off its terminal poll and submits it through the spool; the
 * plugin validates and appends (ADR 0004's one-writer law, third
 * amendment). One line per task per driver run — a re-run task lands a
 * second line, and the Cost read takes the latest. A recorder, never a
 * judge: no budgets, no alerts, verdicts unchanged.
 */
export interface MeterWritten extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "meter_written";
  task: string;
  /** The `provider[/model]` string the driver ran the task under — recorded verbatim, like `spawn_dispatched`. */
  provider: string;
  /** The daemon's own usage snapshot — see `MeterUsage`. */
  usage: MeterUsage;
  /** The metered agent's id, when the driver knows it (the report precedent). */
  agent?: string;
}

/**
 * The Lead's one act, spent (v0.0.10, ADR 0006 §3): the plugin let the
 * driver's re-poke request through — the task's Contract exists, is not
 * accepted, and no earlier `repoke_dispatched` sits in its slice. Exactly
 * one per task by this validation, structural and not hoped-for: the line
 * itself is the spent marker, and a driver crash re-reads it, never the
 * socket. Delivery truth is the timeline's message-id only; no delivery
 * event exists in v1 — the claim-or-restall outcome is the observable.
 * Since ADR 0053 Decision 3 a message-bearing repoke (the Lead's ruling
 * inside a live reconciliation loop) dispatches without that one-per-task
 * cap; the message body itself is delivery-only and never rides the line —
 * `agent` remains the act's one target stamp either way.
 */
export interface RepokeDispatched extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "repoke_dispatched";
  task: string;
  /** The stalled agent the re-poke text went to — the act names its target. */
  agent: string;
  /** Whether this repoke was a denial-stall nudge or a Lead ruling (ADR 0069). */
  kind?: RepokeKind;
  /** Trimmed Lead ruling message, truncated cleanly to <= 1,000 chars (ADR 0069). */
  message?: string;
}

/**
 * Durable record of a Peer's `agent_ask`, non-`complete` `agent_claim` handback,
 * or legacy blocker escalation within the current Contract epoch (ADR 0069).
 */
export interface PeerAsked extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "peer_asked";
  task: string;
  kind: PeerAskKind;
  layer?: PeerAskLayer;
  summary: string;
  source: PeerAskSource;
  agent?: string;
  reportPath?: string;
}

/**
 * The plugin refused a driver's re-poke request — one line naming the rule
 * that fired, mirroring `spawn_refused`: a refused re-poke is a recorded
 * fact, not a log complaint. The one the design pins is
 * `repoke:already-spent` (the one-per-task law lives plugin-side — the
 * driver cannot cheat its own authority), with `repoke:unknown-task`,
 * `repoke:accepted-task` and `repoke:invalid-request` beside it in the spawn
 * rules' own order.
 */
export interface RepokeRefused extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "repoke_refused";
  task: string;
  /** The agent the request named as its target. */
  agent: string;
  /** Which re-poke validation fired (e.g. `repoke:already-spent`). */
  rule: string;
  /** One line saying what the rule caught. */
  reason: string;
}

/**
 * Automatic recovery after `Substrate death` (v0.0.12, ADR 0008 §3): the
 * plugin let the driver's `respawn` request through — the task was spawned,
 * is not accepted, has not reached the Attempt ceiling, and has not already
 * spent a respawn since the latest progress marker (`spawn_dispatched` or
 * `gate_finished`). Recorded before the replacement agent is created.
 */
export interface RespawnDispatched extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "respawn_dispatched";
  task: string;
  provider: string;
  /** The dead agent whose substrate death triggered this replacement. */
  died_agent: string;
}

/**
 * The plugin refused a driver's `respawn` request — one line naming the rule
 * that fired (`respawn:already-spent`, `respawn:attempt-ceiling`,
 * `respawn:not-spawned`, `respawn:accepted-task`, `respawn:unknown-task`,
 * `respawn:invalid-task`, `respawn:invalid-request`), mirroring `spawn_refused`
 * and `repoke_refused`.
 */
export interface RespawnRefused extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "respawn_refused";
  task: string;
  provider: string;
  died_agent: string;
  rule: string;
  reason: string;
}

/** The five ways bounded automation ends — the fixed vocabulary (v0.0.10 §3, expanded in v0.0.12 ADR 0008 §4 and v0.45.0). */
export type NeedsHumanReason = "denied-again" | "silent-after-repoke" | "attempt-ceiling" | "died-after-respawn" | "stalled-life-signal";

/** The vocabulary as a runtime list — the single spelling every validator reads. */
export const NEEDS_HUMAN_REASONS = ["denied-again", "silent-after-repoke", "attempt-ceiling", "died-after-respawn", "stalled-life-signal"] as const;

/** The evidence fields a `needs_human` line keys its reason on, discriminated by reason (ADR 0008 §4). */
export type NeedsHumanEvidence =
  | { denial: number; repoke: number }
  | { attempt: number; gate: number }
  | { spawn: number; respawn: number }
  | { contract: number };

function posInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * The evidence's shape rule: positive integers matching the reason's own
 * keys (or any of the valid shapes when `reason` is omitted).
 */
export function needsHumanEvidenceIsValid(evidence: unknown, reason?: unknown): evidence is NeedsHumanEvidence {
  if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) return false;
  const rec = evidence as Record<string, unknown>;
  const keys = Object.keys(rec);
  const isDenialRepoke = keys.length === 2 && posInt(rec.denial) && posInt(rec.repoke);
  const isAttemptGate = keys.length === 2 && posInt(rec.attempt) && posInt(rec.gate);
  const isSpawnRespawn = keys.length === 2 && posInt(rec.spawn) && posInt(rec.respawn);
  const isContract = keys.length === 1 && posInt(rec.contract);
  if (reason === "denied-again" || reason === "silent-after-repoke") return isDenialRepoke;
  if (reason === "attempt-ceiling") return isAttemptGate;
  if (reason === "died-after-respawn") return isSpawnRespawn;
  if (reason === "stalled-life-signal") return isContract;
  if (reason !== undefined) return false;
  return isDenialRepoke || isAttemptGate || isSpawnRespawn || isContract;
}

/**
 * The Lead's named end (v0.0.10, ADR 0006 §4 — the first escalation kind):
 * the task's one re-poke is spent and the stall persisted, either by a new
 * denial after the poke (`denied-again`) or by silence since it
 * (`silent-after-repoke`). Terminal for the watch (the task ends `verdict=-`,
 * exit law unchanged); the Supervisor relays it to the Owner in words at its
 * next turn, batched at leisure — no push exists in v1. An Owner answer
 * wakes the task through the ordinary spawn path; only Acceptance closes it.
 */
export interface NeedsHuman extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "needs_human";
  task: string;
  reason: NeedsHumanReason;
  /** The seqs the reason keys on: the denial and the spent `repoke_dispatched`. */
  evidence: NeedsHumanEvidence;
}

/**
 * HISTORICAL (ADR 0056): the Retro was deleted in v0.6.0 and no new
 * `retro_written` line is ever written, but Ledgers that recorded one stay
 * readable, foldable and importable — this shape and its validation remain.
 *
 * The Retro's one line (v0.0.7, ticket 03) — the first factory-level event:
 * no task, no attempt, because the Retro reads the whole ledger, not any
 * task's slice of it. Mirrors `watch_written`'s shape: `model` is the pinned
 * Copilot seat (`copilot/gpt-5.4`), `outcome` is `written` (the proposals
 * file landed first, then this line — a death between leaves an orphan file
 * that never happened, a line without a file cannot occur) or `failed` (a
 * technical death — CLI error, timeout, parse failure — named in `error`,
 * no file written). `proposalsPath`/`proposalCount` ride only `written`.
 * A refused Retro (copilot unusable, same-day duplicate) writes no line at
 * all — nothing changed, so nothing is recorded.
 */
export interface RetroWritten extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "retro_written";
  /** `copilot/<model>` — the pinned seat, like the watch's `model` field. */
  model: string;
  outcome: "written" | "failed";
  durationMs: number;
  /** On failed: the reason, named (CLI error, budget, parse failure). */
  error?: string;
  /** On written: the proposals file this line attests. */
  proposalsPath?: string;
  /** On written: how many proposals the file carries. */
  proposalCount?: number;
}

/**
 * The Lead's clean Task retirement (v0.5.0, ADR 0054 §5, ticket 05): the
 * terminal answer for a superseded or split Task that will never be accepted.
 * Attempt-less and task-scoped like the Lead's v0.0.10 lines; one line per
 * Task per ledger (the second close is `already-closed`, the acceptance's own
 * `already-accepted` mirror). `closed_by` carries the same seat-stamp law as
 * `attempt_accepted`'s `accepted_by`: `lead` or `supervisor` through the
 * spool, `owner` from the CLI — never a working Agent (that refusal is the
 * factory's `agent-cannot-close`). The Plugin shell's cleanup half (Peer
 * cancel/archive, the temporary Paseo workspace) rides the same act; this
 * line is the durable record that the Task left the open set.
 */
export interface TaskClosed extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "task_closed";
  task: string;
  /** Why the Task was retired — the one free-text sentence the ledger keeps. */
  reason: string;
  /** Who closed — the submitting shell's seat stamp, the `accepted_by` law. */
  closed_by?: string;
}

/** Task-less Project-level Release success event (v0.14.0, ADR 0061). */
export interface ReleasePublished extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "release_published";
  projectSlug?: string;
  requirementRevisions?: string[];
  version: string;
  tag: string;
  commit: string;
  branch: string;
  url: string | null;
  mode: ProjectReleaseMode;
  skipped: string[];
}

/** Task-less Project-level Release failure event recorded after preconditions pass (v0.14.0, ADR 0061). */
export interface ReleaseFailed extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "release_failed";
  version: string;
  step: string;
  code: string;
  detail: string;
}

export const STORE_RELEASE_MODES = ["off", "on-request", "auto-staging"] as const;
export type StoreReleaseMode = (typeof STORE_RELEASE_MODES)[number];

export const STORE_RELEASE_ACTIONS = ["probe", "assets", "stage", "submit", "resume"] as const;
export type StoreReleaseAction = (typeof STORE_RELEASE_ACTIONS)[number];

export const STORE_RELEASE_FAILURE_CLASSES = ["app-repo", "tool-bug", "account-policy"] as const;
export type StoreReleaseFailureClass = (typeof STORE_RELEASE_FAILURE_CLASSES)[number];

/** Task-less Project-level Store release start event (ADR 0066). */
export interface StoreReleaseStarted extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "store_release_started";
  projectSlug?: string;
  requirementRevisions?: string[];
  runId: string;
  action: StoreReleaseAction;
  platforms: string[];
  mode: StoreReleaseMode;
  syncedBranch?: string;
  syncedCommit?: string;
}

/** Task-less Project-level Store release Hole pause event (ADR 0066). */
export interface StoreReleasePaused extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "store_release_paused";
  runId: string;
  holeKind: string;
  phase: string;
  hasConsoleGuide?: boolean;
  guidePath?: string;
}

/** Task-less Project-level Store release completion event (ADR 0066). */
export interface StoreReleaseCompleted extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "store_release_completed";
  projectSlug?: string;
  trackingRunId?: string;
  runId: string;
  action: StoreReleaseAction;
  platforms: string[];
  summary: string;
}

/** Task-less Project-level Store release failure event (ADR 0066). */
export interface StoreReleaseFailed extends EventIdentityMetadata {
  seq: number;
  ts: Timestamp;
  event: "store_release_failed";
  runId: string;
  action: StoreReleaseAction;
  failureClass: StoreReleaseFailureClass;
  code: string;
  detail: string;
  upstreamIssuePath?: string;
}

export type LedgerEvent =
  | LedgerSchema
  | ContractSet
  | GateQueued
  | ClaimReported
  | GateStarted
  | GateFinished
  | FreshEyesWritten
  | WatchWritten
  | ReportWritten
  | AttemptAccepted
  | PermitAllowed
  | PermitDenied
  | GitBlocked
  | SpawnDispatched
  | SpawnRefused
  | MeterWritten
  | RepokeDispatched
  | RepokeRefused
  | RespawnDispatched
  | RespawnRefused
  | PeerAsked
  | NeedsHuman
  | RetroWritten
  | TaskClosed
  | ReleasePublished
  | ReleaseFailed
  | StoreReleaseStarted
  | StoreReleasePaused
  | StoreReleaseCompleted
  | StoreReleaseFailed;

/** What callers hand to Ledger.append — same shape, `seq` and `ts` not yet assigned. */
type PendingOf<T> = T extends LedgerSchema ? never : T extends LedgerEvent ? Omit<T, "seq" | "ts" | keyof EventIdentityMetadata> : never;
export type PendingEvent = PendingOf<LedgerEvent>;
