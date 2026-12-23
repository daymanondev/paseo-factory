/**
 * Pure Core Revivable Seat Store, Archive Markers, & Shared Revive Seam (ADR 0090).
 *
 * Pure Node, zero `@getpaseo/*` imports — synced verbatim into
 * `plugin/server/core/revivable-seats.ts` via `scripts/sync-plugin-core.mjs`.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FactoryError } from "./errors.ts";
import { atomicJson } from "./json-store.ts";
import { productDir } from "./products.ts";
import { projectStateDir } from "./project.ts";
import { safeId } from "./safe-id.ts";

export type RevivableSeatKind = "supervisor" | "product-supervisor" | "lead" | "peer";

export interface RevivablePersistenceHandle {
  provider: string;
  sessionId: string;
  nativeHandle?: string;
  metadata?: Record<string, unknown>;
}

export interface RevivableSeatRecord {
  version: 1;
  seatKind: RevivableSeatKind;
  agentId: string;
  /** Required for lead/supervisor/peer; optional primaryProject for product-supervisor. */
  projectSlug?: string;
  /** Required for product-supervisor. */
  productSlug?: string;
  /** Required for peer. */
  task?: string;
  /** e.g. "pi/zai/glm-5.3" or "claude" */
  provider: string;
  /** Resolved via resolveEffectiveProviderFamily (e.g. "pi" | "claude" | "codex" | "opencode"). */
  providerFamily: string;
  model: string | null;
  thinkingOptionId: string | null;
  /** Normalized "<provider>/<model>" or provider string at archive time. */
  lane: string;
  cwd: string;
  workspaceId: string | null;
  title: string | null;
  labels: Record<string, string>;
  accountSlotId?: string | null;
  persistence: RevivablePersistenceHandle | null;
  /** True iff agent was status === "running" | "initializing" (or active in-flight turn) at archive. */
  wasRunningAtArchive: boolean;
  /** ISO 8601 */
  archivedAt: string;
  reason: "outside-archive";
  /** Relative filename, e.g. "lead-handoff.md", "supervisor-handoff.md", "peer-handoff-<task>.md". */
  handoverPath?: string;
}

export interface LeadAutoReviveGuard {
  version: 1;
  /** Incremented on automatic Lead revive; reset to 0 on completed Lead turn. */
  countSinceCompletedTurn: number;
  lastAutoRevivedAt: string | null;
  lastRevivedAgentId: string | null;
  lastCompletedTurnAt: string | null;
}

/** Injectable daemon revive/fetch seam shared across daemon-cli, lead-mailbox, peer-watchdog, and surface-rpc without modifying SurfaceDaemonApi. */
export interface ReviveAgentOverrides {
  provider?: string;
  cwd?: string;
  modeId?: string;
  model?: string;
  thinkingOptionId?: string;
  title?: string;
  mcpServers?: Record<string, unknown>;
}

export interface ImportRevivableAgentInput {
  provider?: string;
  providerId?: string;
  sessionId?: string;
  providerHandleId?: string;
  cwd?: string;
  workspaceId?: string;
  newWorkspace?: boolean;
  labels?: Record<string, string>;
}

export interface RevivableFetchedAgent {
  id: string;
  provider: string;
  model: string | null;
  thinkingOptionId?: string | null;
  status: string;
  title: string | null;
  cwd: string;
  workspaceId?: string | null;
  labels?: Record<string, string>;
  archivedAt: string | null;
  persistence: RevivablePersistenceHandle | null;
}

export type ReviveAgentOutcome =
  | { ok: true; agent: RevivableFetchedAgent }
  | { ok: false; error: string; errorCode?: string };

export interface ReviveDaemonBridge {
  fetchAgent?(agentId: string): Promise<RevivableFetchedAgent | null>;
  resumeAgent?(input: { handle: RevivablePersistenceHandle | null; overrides?: ReviveAgentOverrides }): Promise<ReviveAgentOutcome>;
  importAgent?(input: ImportRevivableAgentInput): Promise<ReviveAgentOutcome>;
}

export type ReviveSeatResult =
  | {
      ok: true;
      seat: RevivableSeatKind;
      agentId: string;
      revived: boolean;
      fallbackReplaced?: boolean;
      summary: string;
    }
  | {
      ok: false;
      code: string;
      error: string;
    };

export type RevivableSeatTarget =
  | { seatKind: "lead" | "supervisor"; projectSlug: string }
  | { seatKind: "product-supervisor"; productSlug: string }
  | { seatKind: "peer"; projectSlug: string; task: string };

const REVIVABLE_SEAT_KINDS: readonly RevivableSeatKind[] = [
  "supervisor",
  "product-supervisor",
  "lead",
  "peer",
];

const REVIVABLE_PEER_PREFIX = "revivable-peer-";
const REVIVABLE_PEER_SUFFIX = ".json";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertSafeSegment(value: unknown, label: string): string {
  if (!safeId(value) || value.includes("..")) {
    throw new FactoryError(
      "invalid-revivable-id",
      `${label} "${String(value)}" must be a path-safe identifier without traversal`,
    );
  }
  return value;
}

function readJsonSafe(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function removeFileForce(path: string): boolean {
  const existed = existsSync(path);
  rmSync(path, { force: true });
  return existed;
}

// ---- Path helpers -------------------------------------------------------------------------------

export function revivableLeadPath(stateDir: string, projectSlug: string): string {
  return join(projectStateDir(stateDir, assertSafeSegment(projectSlug, "projectSlug")), "revivable-lead.json");
}

export function revivableSupervisorPath(stateDir: string, projectSlug: string): string {
  return join(projectStateDir(stateDir, assertSafeSegment(projectSlug, "projectSlug")), "revivable-supervisor.json");
}

export function productRevivableSupervisorPath(stateDir: string, productSlug: string): string {
  assertSafeSegment(productSlug, "productSlug");
  return join(productDir(stateDir, productSlug), "revivable-supervisor.json");
}

export function revivablePeerPath(stateDir: string, projectSlug: string, task: string): string {
  const safeProject = assertSafeSegment(projectSlug, "projectSlug");
  const safeTask = assertSafeSegment(task, "task");
  return join(projectStateDir(stateDir, safeProject), `${REVIVABLE_PEER_PREFIX}${safeTask}${REVIVABLE_PEER_SUFFIX}`);
}

export function leadReviveGuardPath(stateDir: string, projectSlug: string): string {
  return join(projectStateDir(stateDir, assertSafeSegment(projectSlug, "projectSlug")), "lead-revive-guard.json");
}

export function pluginArchiveMarkersPath(stateDir: string): string {
  return join(stateDir, "plugin-archive-markers.json");
}

export function revivableSeatPath(stateDir: string, target: RevivableSeatTarget): string {
  switch (target.seatKind) {
    case "lead":
      return revivableLeadPath(stateDir, target.projectSlug);
    case "supervisor":
      return revivableSupervisorPath(stateDir, target.projectSlug);
    case "product-supervisor":
      return productRevivableSupervisorPath(stateDir, target.productSlug);
    case "peer":
      return revivablePeerPath(stateDir, target.projectSlug, target.task);
  }
}

// ---- Parsing & validation -----------------------------------------------------------------------

function parsePersistenceHandle(raw: unknown): RevivablePersistenceHandle | null | undefined {
  if (raw === null) return null;
  if (!isPlainObject(raw)) return undefined;
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
  if (provider === "" || sessionId === "") return undefined;
  const nativeHandle =
    typeof raw.nativeHandle === "string" && raw.nativeHandle !== "" ? raw.nativeHandle : undefined;
  const metadata = isPlainObject(raw.metadata) ? { ...raw.metadata } : undefined;
  return {
    provider,
    sessionId,
    ...(nativeHandle !== undefined ? { nativeHandle } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function normalizeLabels(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function parseRevivableSeatRecord(
  raw: unknown,
  expectedTarget?: RevivableSeatTarget,
): RevivableSeatRecord | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (raw.version !== 1) return undefined;
  const seatKind = raw.seatKind;
  if (typeof seatKind !== "string" || !(REVIVABLE_SEAT_KINDS as readonly string[]).includes(seatKind)) {
    return undefined;
  }
  const typedSeatKind = seatKind as RevivableSeatKind;
  if (expectedTarget !== undefined && typedSeatKind !== expectedTarget.seatKind) {
    return undefined;
  }
  const agentId = typeof raw.agentId === "string" ? raw.agentId.trim() : "";
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const providerFamily = typeof raw.providerFamily === "string" ? raw.providerFamily.trim() : "";
  const archivedAt = typeof raw.archivedAt === "string" ? raw.archivedAt.trim() : "";
  if (agentId === "" || provider === "" || providerFamily === "" || archivedAt === "") return undefined;
  if (raw.reason !== "outside-archive") return undefined;
  if (typeof raw.wasRunningAtArchive !== "boolean") return undefined;
  if (typeof raw.lane !== "string" || typeof raw.cwd !== "string") return undefined;
  if (raw.model !== null && typeof raw.model !== "string") return undefined;
  if (raw.thinkingOptionId !== null && typeof raw.thinkingOptionId !== "string") return undefined;
  if (raw.workspaceId !== null && typeof raw.workspaceId !== "string") return undefined;
  if (raw.title !== null && typeof raw.title !== "string") return undefined;

  const labels = normalizeLabels(raw.labels);
  if (labels === undefined) return undefined;

  const persistence = parsePersistenceHandle(raw.persistence);
  if (persistence === undefined) return undefined;

  const projectSlug =
    typeof raw.projectSlug === "string" && safeId(raw.projectSlug) && !raw.projectSlug.includes("..")
      ? raw.projectSlug
      : undefined;
  const productSlug =
    typeof raw.productSlug === "string" && safeId(raw.productSlug) && !raw.productSlug.includes("..")
      ? raw.productSlug
      : undefined;
  const task =
    typeof raw.task === "string" && safeId(raw.task) && !raw.task.includes("..")
      ? raw.task
      : undefined;

  if (typedSeatKind === "lead" || typedSeatKind === "supervisor") {
    if (projectSlug === undefined) return undefined;
    if (
      expectedTarget !== undefined &&
      (expectedTarget.seatKind === "lead" || expectedTarget.seatKind === "supervisor") &&
      projectSlug !== expectedTarget.projectSlug
    ) {
      return undefined;
    }
  } else if (typedSeatKind === "product-supervisor") {
    if (productSlug === undefined) return undefined;
    if (
      expectedTarget !== undefined &&
      expectedTarget.seatKind === "product-supervisor" &&
      productSlug !== expectedTarget.productSlug
    ) {
      return undefined;
    }
  } else if (typedSeatKind === "peer") {
    if (projectSlug === undefined || task === undefined) return undefined;
    if (
      expectedTarget !== undefined &&
      expectedTarget.seatKind === "peer" &&
      (projectSlug !== expectedTarget.projectSlug || task !== expectedTarget.task)
    ) {
      return undefined;
    }
  }

  const handoverPath =
    typeof raw.handoverPath === "string" && raw.handoverPath.trim() !== "" ? raw.handoverPath : undefined;
  const accountSlotId =
    raw.accountSlotId === null
      ? null
      : typeof raw.accountSlotId === "string" && raw.accountSlotId.trim() !== ""
        ? raw.accountSlotId.trim()
        : undefined;

  return {
    version: 1,
    seatKind: typedSeatKind,
    agentId,
    ...(projectSlug !== undefined ? { projectSlug } : {}),
    ...(productSlug !== undefined ? { productSlug } : {}),
    ...(task !== undefined ? { task } : {}),
    provider,
    providerFamily,
    model: raw.model,
    thinkingOptionId: raw.thinkingOptionId,
    lane: raw.lane,
    cwd: raw.cwd,
    workspaceId: raw.workspaceId,
    title: raw.title,
    labels,
    ...(accountSlotId !== undefined ? { accountSlotId } : {}),
    persistence,
    wasRunningAtArchive: raw.wasRunningAtArchive,
    archivedAt,
    reason: "outside-archive",
    ...(handoverPath !== undefined ? { handoverPath } : {}),
  };
}

function targetFromRecord(record: RevivableSeatRecord): RevivableSeatTarget {
  switch (record.seatKind) {
    case "lead":
      return { seatKind: "lead", projectSlug: assertSafeSegment(record.projectSlug, "projectSlug") };
    case "supervisor":
      return { seatKind: "supervisor", projectSlug: assertSafeSegment(record.projectSlug, "projectSlug") };
    case "product-supervisor":
      return { seatKind: "product-supervisor", productSlug: assertSafeSegment(record.productSlug, "productSlug") };
    case "peer":
      return {
        seatKind: "peer",
        projectSlug: assertSafeSegment(record.projectSlug, "projectSlug"),
        task: assertSafeSegment(record.task, "task"),
      };
  }
}

// ---- Atomic read / write / clear functions ------------------------------------------------------

export function readRevivableSeat(
  stateDir: string,
  target: RevivableSeatTarget,
): RevivableSeatRecord | undefined {
  const path = revivableSeatPath(stateDir, target);
  const parsed = readJsonSafe(path);
  if (parsed === undefined) return undefined;
  return parseRevivableSeatRecord(parsed, target);
}

export function writeRevivableSeat(stateDir: string, record: RevivableSeatRecord): RevivableSeatRecord {
  const target = targetFromRecord(record);
  const normalized = parseRevivableSeatRecord(record, target);
  if (normalized === undefined) {
    throw new FactoryError("invalid-revivable-record", `Invalid revivable seat record for ${record.seatKind}`);
  }
  atomicJson(revivableSeatPath(stateDir, target), normalized);
  return normalized;
}

export function clearRevivableSeat(stateDir: string, target: RevivableSeatTarget): boolean {
  return removeFileForce(revivableSeatPath(stateDir, target));
}

export function readRevivablePeer(
  stateDir: string,
  projectSlug: string,
  task: string,
): RevivableSeatRecord | undefined {
  return readRevivableSeat(stateDir, { seatKind: "peer", projectSlug, task });
}

export function writeRevivablePeer(stateDir: string, record: RevivableSeatRecord): RevivableSeatRecord {
  if (record.seatKind !== "peer") {
    throw new FactoryError("invalid-revivable-record", `Expected seatKind "peer", got "${String(record.seatKind)}"`);
  }
  return writeRevivableSeat(stateDir, record);
}

export function clearRevivablePeer(stateDir: string, projectSlug: string, task: string): boolean {
  return clearRevivableSeat(stateDir, { seatKind: "peer", projectSlug, task });
}

export function listRevivablePeerRecords(stateDir: string, projectSlug: string): RevivableSeatRecord[] {
  const safeProject = assertSafeSegment(projectSlug, "projectSlug");
  const dir = projectStateDir(stateDir, safeProject);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const records: RevivableSeatRecord[] = [];
  for (const name of entries) {
    if (!name.startsWith(REVIVABLE_PEER_PREFIX) || !name.endsWith(REVIVABLE_PEER_SUFFIX)) continue;
    const task = name.slice(REVIVABLE_PEER_PREFIX.length, -REVIVABLE_PEER_SUFFIX.length);
    if (!safeId(task) || task.includes("..")) continue;
    const record = readRevivablePeer(stateDir, safeProject, task);
    if (record !== undefined) records.push(record);
  }
  return records.sort((a, b) => (a.task ?? "").localeCompare(b.task ?? ""));
}

export const listRevivablePeers = listRevivablePeerRecords;

function parseLeadAutoReviveGuard(raw: unknown): LeadAutoReviveGuard | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (raw.version !== 1) return undefined;
  if (
    typeof raw.countSinceCompletedTurn !== "number" ||
    !Number.isInteger(raw.countSinceCompletedTurn) ||
    raw.countSinceCompletedTurn < 0
  ) {
    return undefined;
  }
  const lastAutoRevivedAt =
    raw.lastAutoRevivedAt === null || typeof raw.lastAutoRevivedAt === "string"
      ? raw.lastAutoRevivedAt
      : null;
  const lastRevivedAgentId =
    raw.lastRevivedAgentId === null || typeof raw.lastRevivedAgentId === "string"
      ? raw.lastRevivedAgentId
      : null;
  const lastCompletedTurnAt =
    raw.lastCompletedTurnAt === null || typeof raw.lastCompletedTurnAt === "string"
      ? raw.lastCompletedTurnAt
      : null;
  return {
    version: 1,
    countSinceCompletedTurn: raw.countSinceCompletedTurn,
    lastAutoRevivedAt,
    lastRevivedAgentId,
    lastCompletedTurnAt,
  };
}

export function readLeadAutoReviveGuard(
  stateDir: string,
  projectSlug: string,
): LeadAutoReviveGuard | undefined {
  const path = leadReviveGuardPath(stateDir, projectSlug);
  const parsed = readJsonSafe(path);
  if (parsed === undefined) return undefined;
  return parseLeadAutoReviveGuard(parsed);
}

export function writeLeadAutoReviveGuard(
  stateDir: string,
  projectSlug: string,
  guard: LeadAutoReviveGuard,
): LeadAutoReviveGuard {
  const normalized = parseLeadAutoReviveGuard(guard);
  if (normalized === undefined) {
    throw new FactoryError("invalid-revive-guard", `Invalid LeadAutoReviveGuard for project "${projectSlug}"`);
  }
  atomicJson(leadReviveGuardPath(stateDir, projectSlug), normalized);
  return normalized;
}

export function clearLeadAutoReviveGuard(stateDir: string, projectSlug: string): boolean {
  return removeFileForce(leadReviveGuardPath(stateDir, projectSlug));
}

// ---- Persisted plugin archive markers -----------------------------------------------------------

export function readPluginArchiveMarkers(stateDir: string): Set<string> {
  const parsed = readJsonSafe(pluginArchiveMarkersPath(stateDir));
  if (!Array.isArray(parsed)) return new Set();
  const out = new Set<string>();
  for (const item of parsed) {
    if (typeof item === "string" && item.trim() !== "") {
      out.add(item.trim());
    }
  }
  return out;
}

function writePluginArchiveMarkers(stateDir: string, ids: Set<string>): void {
  atomicJson(pluginArchiveMarkersPath(stateDir), [...ids]);
}

export function markPluginArchiveMarker(stateDir: string, agentId: string): boolean {
  const trimmed = typeof agentId === "string" ? agentId.trim() : "";
  if (trimmed === "") return false;
  const markers = readPluginArchiveMarkers(stateDir);
  if (!markers.has(trimmed)) {
    markers.add(trimmed);
    writePluginArchiveMarkers(stateDir, markers);
  }
  return true;
}

export function clearPluginArchiveMarker(stateDir: string, agentId: string): boolean {
  const trimmed = typeof agentId === "string" ? agentId.trim() : "";
  if (trimmed === "") return false;
  const markers = readPluginArchiveMarkers(stateDir);
  if (!markers.delete(trimmed)) return false;
  writePluginArchiveMarkers(stateDir, markers);
  return true;
}

export function consumePluginArchiveMarker(stateDir: string, agentId: string): boolean {
  const trimmed = typeof agentId === "string" ? agentId.trim() : "";
  if (trimmed === "") return false;
  const markers = readPluginArchiveMarkers(stateDir);
  if (!markers.has(trimmed)) return false;
  markers.delete(trimmed);
  writePluginArchiveMarkers(stateDir, markers);
  return true;
}

export function hasPluginArchiveMarker(stateDir: string, agentId: string): boolean {
  const trimmed = typeof agentId === "string" ? agentId.trim() : "";
  if (trimmed === "") return false;
  return readPluginArchiveMarkers(stateDir).has(trimmed);
}

// ---- Shared in-flight revive lock ----------------------------------------------------------------

export interface InFlightReviveScope {
  stateDir?: string;
  seat?: RevivableSeatKind | "agent";
  projectSlug?: string;
  productSlug?: string;
  task?: string;
  agentId?: string;
  sessionId?: string;
}

interface InFlightReviveEntry {
  token: string;
  rawKey?: string;
  stateDir?: string;
  seat?: "supervisor" | "lead" | "peer";
  projectSlug?: string;
  productSlug?: string;
  task?: string;
  agentId?: string;
  sessionId?: string;
}

const activeInFlightRevives = new Map<string, InFlightReviveEntry>();

function normalizeReviveSeat(seat: RevivableSeatKind | "agent" | undefined): "supervisor" | "lead" | "peer" | undefined {
  if (seat === undefined) return undefined;
  if (seat === "product-supervisor" || seat === "supervisor") return "supervisor";
  if (seat === "agent" || seat === "peer") return "peer";
  return "lead";
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Acquires an in-flight revive lock before invoking `resumeAgent` / `importAgent`.
 * Returns an opaque token to pass to `endInFlightRevive(token)` inside `finally`.
 */
export function beginInFlightRevive(scope: InFlightReviveScope | string): string {
  const token = randomUUID();
  if (typeof scope === "string") {
    const rawKey = nonEmpty(scope) ?? token;
    activeInFlightRevives.set(token, { token, rawKey });
    return token;
  }
  const seat = normalizeReviveSeat(scope.seat);
  const stateDir = nonEmpty(scope.stateDir);
  const projectSlug = nonEmpty(scope.projectSlug);
  const productSlug = nonEmpty(scope.productSlug);
  const task = nonEmpty(scope.task);
  const agentId = nonEmpty(scope.agentId);
  const sessionId = nonEmpty(scope.sessionId);
  activeInFlightRevives.set(token, {
    token,
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(seat !== undefined ? { seat } : {}),
    ...(projectSlug !== undefined ? { projectSlug } : {}),
    ...(productSlug !== undefined ? { productSlug } : {}),
    ...(task !== undefined ? { task } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  });
  return token;
}

/** Releases an in-flight revive lock by returned token or string key. */
export function endInFlightRevive(tokenOrKey: string): boolean {
  if (activeInFlightRevives.delete(tokenOrKey)) return true;
  let removed = false;
  for (const [token, entry] of activeInFlightRevives) {
    if (entry.rawKey === tokenOrKey) {
      activeInFlightRevives.delete(token);
      removed = true;
    }
  }
  return removed;
}

/**
 * Checks whether a matching revive is currently in flight so `agent.open.before`,
 * `supervisorSessionOpenedUnlocked`, and `resumePumpTimer` skip duplicate kickoff /
 * premature mail pumping while post-revive re-association completes.
 */
export function isReviveInFlight(query: InFlightReviveScope | string): boolean {
  if (typeof query === "string") {
    const needle = nonEmpty(query);
    if (needle === undefined) return false;
    for (const entry of activeInFlightRevives.values()) {
      if (
        entry.token === needle ||
        entry.rawKey === needle ||
        entry.agentId === needle ||
        entry.sessionId === needle
      ) {
        return true;
      }
    }
    return false;
  }

  const qStateDir = nonEmpty(query.stateDir);
  const qSeat = normalizeReviveSeat(query.seat);
  const qProjectSlug = nonEmpty(query.projectSlug);
  const qProductSlug = nonEmpty(query.productSlug);
  const qTask = nonEmpty(query.task);
  const qAgentId = nonEmpty(query.agentId);
  const qSessionId = nonEmpty(query.sessionId);

  for (const entry of activeInFlightRevives.values()) {
    if (entry.stateDir !== undefined && qStateDir !== undefined && entry.stateDir !== qStateDir) {
      continue;
    }
    if (entry.seat !== undefined && qSeat !== undefined && entry.seat !== qSeat) {
      continue;
    }
    if (entry.sessionId !== undefined && qSessionId !== undefined && entry.sessionId === qSessionId) {
      return true;
    }
    if (entry.agentId !== undefined && qAgentId !== undefined && entry.agentId === qAgentId) {
      return true;
    }
    if (entry.productSlug !== undefined && qProductSlug !== undefined && entry.productSlug === qProductSlug) {
      return true;
    }
    if (entry.projectSlug !== undefined && qProjectSlug !== undefined && entry.projectSlug === qProjectSlug) {
      if (entry.seat === "peer" || qSeat === "peer") {
        if (entry.task !== undefined && qTask !== undefined && entry.task !== qTask) {
          continue;
        }
      }
      return true;
    }
  }
  return false;
}
