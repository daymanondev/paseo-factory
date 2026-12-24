import {
  DEFAULT_CONTRACT_TIMEOUT_SECONDS,
  isValidContractTimeoutSeconds,
  isValidWatchAck,
  MAX_CONTRACT_TIMEOUT_SECONDS,
  MIN_CONTRACT_TIMEOUT_SECONDS,
  WATCH_ACK_MIN_CHARS,
} from "./constants.ts";
export {
  DEFAULT_CONTRACT_TIMEOUT_SECONDS,
  isValidContractTimeoutSeconds,
  isValidWatchAck,
  MAX_CONTRACT_TIMEOUT_SECONDS,
  MIN_CONTRACT_TIMEOUT_SECONDS,
  WATCH_ACK_MIN_CHARS,
};
import {
  CONTRACT_GATE_TIERS,
  eventAllowsUnboundEpoch,
  LEDGER_REFERENCE_KINDS,
  EVENT_NAMES,
  MAX_REFERENCE_TASKS,
  MAX_REOPEN_CONDITION_CHARS,
  MAX_REOPEN_CONDITIONS,
  NEEDS_HUMAN_REASONS,
  needsHumanEvidenceIsValid,
  PEER_ASK_KINDS,
  PEER_ASK_LAYERS,
  PEER_ASK_SOURCES,
  PEER_DISPOSITIONS,
  PEER_HANDOFF_OUTCOMES,
  REPOKE_KINDS,
  REPOKE_MESSAGE_MAX_CHARS,
  STORE_RELEASE_ACTIONS,
  STORE_RELEASE_FAILURE_CLASSES,
  STORE_RELEASE_MODES,
} from "./events.ts";
import { PEER_THINKING_LEVELS } from "./peer-thinking.ts";
import type { LedgerEvent } from "./events.ts";

/** Legacy records remain readable. V2 requires identities and a file-level writer fence. */
export function isValidLedgerEvent(value: unknown): value is LedgerEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  return (event.schema_version === undefined || event.schema_version === 1 || event.schema_version === 2) &&
    (event.schema_version !== 2 || identityMetadataIsValid(event)) &&
    Number.isSafeInteger(event.seq) && (event.seq as number) > 0 &&
    typeof event.ts === "string" && (event.schema_version !== 2 || utcTimestampIsValid(event.ts)) &&
    typeof event.event === "string" && (EVENT_NAMES as readonly string[]).includes(event.event) &&
    shapeIsValid(value as LedgerEvent) &&
    (event.schema_version !== 2 || v2PayloadIsValid(event));
}

/** A recorded time fact must name an actual calendar instant explicitly in UTC. */
function utcTimestampIsValid(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:?00)$/.test(value)) return false;
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 19) === value.slice(0, 19);
}

function nonempty(value: unknown): value is string { return typeof value === "string" && value.trim() !== ""; }

function identityMetadataIsValid(event: Record<string, unknown>): boolean {
  if (!nonempty(event.event_id)) return false;
  if (typeof event.provenance !== "object" || event.provenance === null || Array.isArray(event.provenance)) return false;
  const writer = (event.provenance as Record<string, unknown>).writer_id;
  if (writer !== null && !nonempty(writer)) return false;
  if (event.task !== undefined && !nonempty(event.epoch_id) && !(event.epoch_id === undefined && eventAllowsUnboundEpoch(String(event.event)))) return false;
  if (event.task === undefined && event.epoch_id !== undefined) return false;
  if (event.event === "contract_set" && event.epoch_id !== event.event_id) return false;
  if (event.references !== undefined) {
    if (event.event !== "needs_human" || typeof event.references !== "object" || event.references === null || Array.isArray(event.references)) return false;
    for (const [key, target] of Object.entries(event.references)) if (!Object.keys(LEDGER_REFERENCE_KINDS).includes(key) || !nonempty(target)) return false;
  }
  if (event.event === "needs_human") {
    if (event.references === undefined) return false;
    const evidence = event.evidence;
    if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) return false;
    const fields = Object.keys(evidence).filter((field) => field !== "attempt").sort();
    if (fields.join(",") !== Object.keys(event.references as object).sort().join(",")) return false;
  }
  return true;
}

export interface LedgerValidationOptions {
  /** Optional additional caller restriction; canonical integrity checks always apply. */
  validateEvent?: (event: Record<string, unknown>) => boolean;
}

/** Pure read of acknowledged JSONL records; the unterminated tail is never evidence. */
export function parseLedgerJsonl(raw: string, options: LedgerValidationOptions = {}): { events: LedgerEvent[]; corrupt?: never } | { corrupt: string; events?: never } {
  const lines = raw.split("\n");
  lines.pop();
  const events: LedgerEvent[] = [];
  let previousSeq = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const at = i + 1;
    if (line === "") return { corrupt: `blank line at line ${at}` };
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { return { corrupt: `line ${at} is not valid JSON` }; }
    const timestamped = value as { schema_version?: unknown; ts?: unknown } | null;
    if (timestamped !== null && typeof timestamped === "object" && timestamped.schema_version === 2 && (typeof timestamped.ts !== "string" || !utcTimestampIsValid(timestamped.ts))) return { corrupt: `line ${at} has an invalid ISO 8601 UTC timestamp` };
    if (!isValidLedgerEvent(value) || value.seq <= previousSeq ||
        (options.validateEvent !== undefined && !options.validateEvent(value as unknown as Record<string, unknown>))) {
      return { corrupt: `line ${at} is not a valid ledger event` };
    }
    previousSeq = value.seq;
    events.push(value);
  }
  const fences = events.filter((event) => event.event === "ledger_schema");
  const versioned = events.some((event) => event.schema_version === 2);
  if (fences.length > 1 || (versioned && fences.length !== 1) || (fences.length === 1 && events.some((event) => event.schema_version !== 2))) return { corrupt: "v2 history requires exactly one schema fence and identified records" };
  const ids = new Set<string>();
  for (const event of events) {
    if (event.event_id === undefined) continue;
    if (ids.has(event.event_id)) return { corrupt: `duplicate stable event identity at seq ${event.seq}` };
    ids.add(event.event_id);
  }
  if (versioned) {
    const epochs = new Map<string, string>();
    const prior = new Map<number, LedgerEvent>();
    for (const event of events) {
      if (event.event === "contract_set") epochs.set(event.task, event.event_id!);
      if ("task" in event && typeof event.task === "string" && epochs.get(event.task) !== event.epoch_id) return { corrupt: `seq ${event.seq} is outside its current Contract epoch` };
      if (event.event === "needs_human") {
        for (const [field, seq] of Object.entries(event.evidence)) {
          if (field === "attempt") continue;
          const target = prior.get(seq);
          const key = field as keyof typeof LEDGER_REFERENCE_KINDS;
          if (target === undefined || target.event !== LEDGER_REFERENCE_KINDS[key] || !("task" in target) || target.task !== event.task || target.epoch_id !== event.epoch_id || target.event_id !== event.references?.[key]) return { corrupt: `seq ${event.seq} has an unresolved ${field} reference` };
          if (field === "gate" && (target.event !== "gate_finished" || target.verdict !== "red" || target.attempt !== (event.evidence as { attempt?: number }).attempt)) return { corrupt: `seq ${event.seq} has invalid red Attempt evidence` };
        }
      }
      prior.set(event.seq, event);
    }
  }
  return { events };
}

/**
 * Per-event required shape. The attempt-scoped loop (ADR 0003) carries a
 * positive-integer Attempt on every post-Contract event; the v0.0.4 choke
 * events carry none — permit events need their task and agent, `git_blocked`
 * needs its command/rule/cwd/blockId and may lack a task entirely (the shim
 * refuses no matter who runs it, bindable or not). The v0.0.5 spawn events
 * carry none either — they precede any attempt — and need their task,
 * provider, arity, and (for a refusal) rule and reason. The v0.0.7
 * `retro_written` carries neither task nor attempt — the factory-level
 * event — and needs its model, outcome and duration. The v0.0.8
 * `meter_written` carries no attempt (usage spans the run) and needs its
 * task, provider, and a usage object of the four daemon fields. The v0.0.10
 * Lead lines carry no attempt either (the stall precedes any Claim): the
 * repoke pair needs task and agent (a refusal adds rule and reason, the
 * spawn pair's own law), and `needs_human` needs task, a fixed-vocabulary
 * reason, and its two evidence seqs (the vocabulary's own shape predicate,
 * events.ts).
 */
function shapeIsValid(evt: LedgerEvent): boolean {
  const asRecord = evt as unknown as Record<string, unknown>;
  const taskIsString = typeof asRecord.task === "string";
  if (evt.event === "ledger_schema") return asRecord.schema_version === 2 && asRecord.version === 2 && nonempty(asRecord.ledger_id) && nonempty(asRecord.writer_id) && (asRecord.provenance as Record<string, unknown> | undefined)?.writer_id === asRecord.writer_id;
  if (evt.event === "contract_set") {
    return (
      taskIsString &&
      (asRecord.timeoutSeconds === undefined || isValidContractTimeoutSeconds(asRecord.timeoutSeconds)) &&
      reopenConditionsAreValid(asRecord.reopenConditions) &&
      referenceTasksAreValid(asRecord.referenceTasks) &&
      gateTierIsValid(asRecord.gateTier)
    );
  }
  if (evt.event === "gate_queued") {
    const attempt = asRecord.attempt;
    return (
      taskIsString &&
      typeof attempt === "number" &&
      Number.isInteger(attempt) &&
      attempt >= 1 &&
      typeof asRecord.sha === "string" &&
      (asRecord.id === undefined || typeof asRecord.id === "string")
    );
  }
  if (evt.event === "retro_written") {
    return (
      typeof asRecord.model === "string" &&
      (asRecord.outcome === "written" || asRecord.outcome === "failed") &&
      typeof asRecord.durationMs === "number" &&
      Number.isFinite(asRecord.durationMs) &&
      asRecord.durationMs >= 0
    );
  }
  if (evt.event === "permit_allowed" || evt.event === "permit_denied") {
    return taskIsString && typeof asRecord.agent === "string" && (evt.event === "permit_allowed" || typeof asRecord.rule === "string");
  }
  if (evt.event === "git_blocked") {
    return (
      (asRecord.task === undefined || taskIsString) &&
      (asRecord.agent === undefined || typeof asRecord.agent === "string") &&
      typeof asRecord.command === "string" &&
      typeof asRecord.rule === "string" &&
      typeof asRecord.cwd === "string" &&
      typeof asRecord.blockId === "string"
    );
  }
  if (evt.event === "spawn_dispatched" || evt.event === "spawn_refused") {
    return (
      taskIsString &&
      typeof asRecord.provider === "string" &&
      typeof asRecord.arity === "number" &&
      Number.isInteger(asRecord.arity) &&
      asRecord.arity >= 1 &&
      (evt.event === "spawn_dispatched" || (typeof asRecord.rule === "string" && typeof asRecord.reason === "string"))
    );
  }
  if (evt.event === "meter_written") {
    return (
      taskIsString &&
      typeof asRecord.provider === "string" &&
      (asRecord.agent === undefined || typeof asRecord.agent === "string") &&
      usageIsValid(asRecord.usage)
    );
  }
  if (evt.event === "repoke_dispatched" || evt.event === "repoke_refused") {
    return (
      taskIsString &&
      typeof asRecord.agent === "string" &&
      (evt.event === "repoke_dispatched"
        ? repokeMetadataIsValid(asRecord.kind, asRecord.message)
        : typeof asRecord.rule === "string" && typeof asRecord.reason === "string")
    );
  }
  if (evt.event === "peer_asked") {
    return peerAskedShapeIsValid(asRecord);
  }
  if (evt.event === "respawn_dispatched" || evt.event === "respawn_refused") {
    return (
      taskIsString &&
      typeof asRecord.provider === "string" &&
      typeof asRecord.died_agent === "string" &&
      (evt.event === "respawn_dispatched" || (typeof asRecord.rule === "string" && typeof asRecord.reason === "string"))
    );
  }
  if (evt.event === "needs_human") {
    return (
      taskIsString &&
      typeof asRecord.reason === "string" &&
      (NEEDS_HUMAN_REASONS as readonly string[]).includes(asRecord.reason) &&
      needsHumanEvidenceIsValid(asRecord.evidence, asRecord.reason)
    );
  }
  if (evt.event === "task_closed") {
    // v0.5.0 (ADR 0054 §5): attempt-less and refusal-less — the one clean
    // retirement line needs its task and reason; `closed_by` is the
    // `accepted_by` seat stamp, optional exactly like it.
    return (
      taskIsString &&
      typeof asRecord.reason === "string" &&
      (asRecord.closed_by === undefined || typeof asRecord.closed_by === "string")
    );
  }
  if (evt.event === "release_published") {
    return (
      asRecord.task === undefined &&
      asRecord.attempt === undefined &&
      typeof asRecord.version === "string" &&
      typeof asRecord.tag === "string" &&
      typeof asRecord.commit === "string" &&
      typeof asRecord.branch === "string" &&
      (asRecord.url === null || typeof asRecord.url === "string") &&
      typeof asRecord.mode === "string" &&
      Array.isArray(asRecord.skipped) &&
      asRecord.skipped.every((s) => typeof s === "string")
    );
  }
  if (evt.event === "release_failed") {
    return (
      asRecord.task === undefined &&
      asRecord.attempt === undefined &&
      typeof asRecord.version === "string" &&
      typeof asRecord.step === "string" &&
      typeof asRecord.code === "string" &&
      typeof asRecord.detail === "string"
    );
  }
  if (evt.event === "store_release_started") {
    return (
      asRecord.task === undefined &&
      asRecord.attempt === undefined &&
      typeof asRecord.runId === "string" &&
      typeof asRecord.action === "string" &&
      Array.isArray(asRecord.platforms) &&
      asRecord.platforms.every((p) => typeof p === "string") &&
      typeof asRecord.mode === "string" &&
      (asRecord.syncedBranch === undefined ||
        (typeof asRecord.syncedBranch === "string" && asRecord.syncedBranch.trim() !== "")) &&
      (asRecord.syncedCommit === undefined ||
        (typeof asRecord.syncedCommit === "string" && asRecord.syncedCommit.trim() !== ""))
    );
  }
  if (evt.event === "store_release_paused") {
    return (
      asRecord.task === undefined &&
      asRecord.attempt === undefined &&
      typeof asRecord.runId === "string" &&
      typeof asRecord.holeKind === "string" &&
      typeof asRecord.phase === "string" &&
      (asRecord.hasConsoleGuide === undefined || typeof asRecord.hasConsoleGuide === "boolean") &&
      (asRecord.guidePath === undefined || typeof asRecord.guidePath === "string")
    );
  }
  if (evt.event === "store_release_completed") {
    return (
      asRecord.task === undefined &&
      asRecord.attempt === undefined &&
      typeof asRecord.runId === "string" &&
      typeof asRecord.action === "string" &&
      Array.isArray(asRecord.platforms) &&
      asRecord.platforms.every((p) => typeof p === "string") &&
      typeof asRecord.summary === "string"
    );
  }
  if (evt.event === "store_release_failed") {
    return (
      asRecord.task === undefined &&
      asRecord.attempt === undefined &&
      typeof asRecord.runId === "string" &&
      typeof asRecord.action === "string" &&
      typeof asRecord.failureClass === "string" &&
      typeof asRecord.code === "string" &&
      typeof asRecord.detail === "string" &&
      (asRecord.upstreamIssuePath === undefined || typeof asRecord.upstreamIssuePath === "string")
    );
  }
  const attempt = asRecord.attempt;
  return taskIsString && typeof attempt === "number" && Number.isInteger(attempt) && attempt >= 1;
}

function reopenConditionsAreValid(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > MAX_REOPEN_CONDITIONS) return false;
  return value.every((item) => typeof item === "string" && item.trim() !== "" && item.length <= MAX_REOPEN_CONDITION_CHARS);
}

function referenceTasksAreValid(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > MAX_REFERENCE_TASKS) return false;
  return value.every((item) => typeof item === "string" && item.trim() !== "");
}

function gateTierIsValid(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && (CONTRACT_GATE_TIERS as readonly string[]).includes(value));
}

function repokeMetadataIsValid(kind: unknown, message: unknown): boolean {
  if (kind !== undefined && (typeof kind !== "string" || !(REPOKE_KINDS as readonly string[]).includes(kind))) return false;
  if (message !== undefined && (typeof message !== "string" || message.length > REPOKE_MESSAGE_MAX_CHARS)) return false;
  return true;
}

function peerAskedShapeIsValid(event: Record<string, unknown>): boolean {
  return (
    nonempty(event.task) &&
    typeof event.kind === "string" &&
    (PEER_ASK_KINDS as readonly string[]).includes(event.kind) &&
    (event.layer === undefined || (typeof event.layer === "string" && (PEER_ASK_LAYERS as readonly string[]).includes(event.layer))) &&
    nonempty(event.summary) &&
    typeof event.source === "string" &&
    (PEER_ASK_SOURCES as readonly string[]).includes(event.source) &&
    (event.agent === undefined || typeof event.agent === "string") &&
    (event.reportPath === undefined || typeof event.reportPath === "string")
  );
}

/**
 * The Meter's usage slot (v0.0.8): an object (possibly empty — the honest
 * "the lane reported nothing") whose keys are exactly the daemon's four
 * metered fields, each a finite number when present. Anything else is a
 * corrupted line, never a guessed-at reading.
 */
export function usageIsValid(usage: unknown): boolean {
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return false;
  for (const [key, value] of Object.entries(usage)) {
    if (!["inputTokens", "cachedInputTokens", "outputTokens", "totalCostUsd"].includes(key)) return false;
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
  }
  return true;
}

/**
 * ADR 0053 §4: the six-field handoff rides `claim_reported` when the claim
 * carried one — absent on pre-0053 lines, shaped when present (the four
 * Peer-authored fields strings, `outcome` one of the four SLP values,
 * `ownership` an optional string; the factory's own admission is stricter).
 */
function handoffIsValid(handoff: unknown): boolean {
  if (handoff === undefined) return true;
  if (typeof handoff !== "object" || handoff === null || Array.isArray(handoff)) return false;
  const fields = handoff as Record<string, unknown>;
  return typeof fields.outcome === "string" && (PEER_HANDOFF_OUTCOMES as readonly string[]).includes(fields.outcome) &&
    ["scope", "verification", "unknowns", "ownership"].every((key) => fields[key] === undefined || typeof fields[key] === "string");
}

/**
 * ADR 0053 §4 scopes the handoff law to Peer claims: the Lead's `lead_verify`
 * mechanical re-run rides `mechanical: "lead_verify"` instead of a handoff —
 * never both on one line, so no Peer outcome is forged on the re-verification.
 */
function mechanicalClaimIsValid(event: Record<string, unknown>): boolean {
  if (event.mechanical === undefined) return true;
  return event.mechanical === "lead_verify" && event.handoff === undefined;
}

/** Identified history promises typed evidence; legacy readers retain their historical shape contract. */
function v2PayloadIsValid(event: Record<string, unknown>): boolean {
  const string = (key: string) => typeof event[key] === "string";
  const optionalString = (key: string) => event[key] === undefined || string(key);
  const strings = (key: string) => event[key] === undefined || Array.isArray(event[key]) && event[key].every((item: unknown) => typeof item === "string");
  const duration = () => typeof event.durationMs === "number" && Number.isFinite(event.durationMs) && event.durationMs >= 0;
  if (event.task !== undefined && !nonempty(event.task)) return false;
  if (event.attempt !== undefined && (!Number.isSafeInteger(event.attempt) || (event.attempt as number) < 1)) return false;
  if (event.attempt !== undefined && !["gate_queued", "claim_reported", "gate_started", "gate_finished", "fresh_eyes_written", "watch_written", "report_written", "attempt_accepted"].includes(event.event as string)) return false;
  if (event.event === "needs_human" && record(event.evidence) && !Object.values(event.evidence).every(value => Number.isSafeInteger(value) && (value as number) > 0)) return false;
  if (event.arity !== undefined && (!Number.isSafeInteger(event.arity) || (event.arity as number) < 1)) return false;
  if (event.event === "ledger_schema" || event.event === "retro_written" || event.event === "release_published" || event.event === "release_failed" || event.event === "store_release_started" || event.event === "store_release_paused" || event.event === "store_release_completed" || event.event === "store_release_failed") {
    if (event.task !== undefined || event.attempt !== undefined) return false;
  }
  switch (event.event) {
    case "ledger_schema": return true;
    case "contract_set": return string("workspace") && string("gate") && string("artifact") &&
      strings("scope") && strings("skills") && optionalString("base") && optionalString("description") && optionalString("by") &&
      (event.freshEyes === undefined || event.freshEyes === true) && (event.watch === undefined || event.watch === true) &&
      (event.disposition === undefined || (PEER_DISPOSITIONS as readonly string[]).includes(event.disposition as string)) &&
      (event.timeoutSeconds === undefined || isValidContractTimeoutSeconds(event.timeoutSeconds)) &&
      reopenConditionsAreValid(event.reopenConditions) &&
      referenceTasksAreValid(event.referenceTasks) &&
      gateTierIsValid(event.gateTier);
    case "gate_queued": return string("sha") && (event.id === undefined || nonempty(event.id)) && optionalString("agent") && handoffIsValid(event.handoff) && mechanicalClaimIsValid(event);
    case "claim_reported": return string("sha") && optionalString("agent") && handoffIsValid(event.handoff) && mechanicalClaimIsValid(event);
    case "gate_started": return string("cmd");
    case "gate_finished": return (event.exit === null || Number.isSafeInteger(event.exit)) &&
      (event.verdict === "red" || event.verdict === "green") &&
      (event.verdict !== "green" || event.exit === 0 && nonempty(event.sha)) &&
      string("note") && optionalString("sha") && optionalString("outputPath");
    case "fresh_eyes_written": return string("model") && ["concern", "clear", "failed"].includes(event.outcome as string) && string("finding") && duration();
    case "watch_written": {
      if (!string("model") || !["written", "failed"].includes(event.outcome as string) || !duration() || !optionalString("error")) return false;
      if (event.answers !== undefined && (!record(event.answers) || !Object.values(event.answers).every(value => value === null || typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1))) return false;
      if (event.usage !== undefined && (!record(event.usage) || ![event.usage.input_tokens, event.usage.cost].every(value => typeof value === "number" && Number.isFinite(value) && value >= 0))) return false;
      return event.outcome !== "failed" || string("error");
    }
    case "report_written": return string("path");
    case "attempt_accepted": return optionalString("accepted_by") && optionalString("landingNote") && (event.landing === undefined || event.landing === "landed" || event.landing === "pending-conflict") && (event.watchAck === undefined || isValidWatchAck(event.watchAck));
    case "task_closed": return string("reason") && optionalString("closed_by");
    case "permit_allowed": case "permit_denied": return string("name") && string("kind") && optionalString("command") && (event.event !== "permit_denied" || string("reason"));
    case "git_blocked": return string("reason");
    case "spawn_dispatched": return optionalString("worktree") &&
      (event.thinking === undefined || (PEER_THINKING_LEVELS as readonly string[]).includes(event.thinking as string)) &&
      optionalString("thinkingReason");
    case "retro_written": return string("model") && duration() && optionalString("error") && optionalString("proposalsPath") &&
      (event.proposalCount === undefined || Number.isSafeInteger(event.proposalCount) && (event.proposalCount as number) >= 0) &&
      (event.outcome === "written" ? string("proposalsPath") && event.proposalCount !== undefined : event.outcome === "failed" && string("error"));
    case "release_published":
      return (
        nonempty(event.version) &&
        nonempty(event.tag) &&
        nonempty(event.commit) &&
        nonempty(event.branch) &&
        (event.url === null || string("url")) &&
        typeof event.mode === "string" &&
        ["off", "on-request", "auto"].includes(event.mode) &&
        Array.isArray(event.skipped) &&
        event.skipped.every((item: unknown) => typeof item === "string")
      );
    case "release_failed":
      return nonempty(event.version) && nonempty(event.step) && nonempty(event.code) && string("detail");
    case "store_release_started":
      return (
        nonempty(event.runId) &&
        typeof event.action === "string" &&
        (STORE_RELEASE_ACTIONS as readonly string[]).includes(event.action) &&
        Array.isArray(event.platforms) &&
        event.platforms.every((item: unknown) => nonempty(item)) &&
        typeof event.mode === "string" &&
        (STORE_RELEASE_MODES as readonly string[]).includes(event.mode)
      );
    case "store_release_paused":
      return (
        nonempty(event.runId) &&
        nonempty(event.holeKind) &&
        nonempty(event.phase) &&
        (event.hasConsoleGuide === undefined || typeof event.hasConsoleGuide === "boolean") &&
        (event.guidePath === undefined || nonempty(event.guidePath))
      );
    case "store_release_completed":
      return (
        nonempty(event.runId) &&
        typeof event.action === "string" &&
        (STORE_RELEASE_ACTIONS as readonly string[]).includes(event.action) &&
        Array.isArray(event.platforms) &&
        event.platforms.every((item: unknown) => nonempty(item)) &&
        string("summary")
      );
    case "store_release_failed":
      return (
        nonempty(event.runId) &&
        typeof event.action === "string" &&
        (STORE_RELEASE_ACTIONS as readonly string[]).includes(event.action) &&
        typeof event.failureClass === "string" &&
        (STORE_RELEASE_FAILURE_CLASSES as readonly string[]).includes(event.failureClass) &&
        nonempty(event.code) &&
        string("detail") &&
        optionalString("upstreamIssuePath")
      );
    case "repoke_dispatched": return string("agent") && repokeMetadataIsValid(event.kind, event.message);
    case "peer_asked": return peerAskedShapeIsValid(event);
    default: return true; // Remaining required fields are checked by the historical shape predicate.
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
