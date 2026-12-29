/**
 * Persistent `waitFor` dependency DAG and bounded `Contract Handoff Digest`
 * store (`<stateDir>/products/<slug>/dispatch-deps.json`, ADR 0085).
 *
 * Zero Paseo imports — synced verbatim into `plugin/server/core/product-dispatch-deps.ts`.
 */
import { randomUUID } from "node:crypto";
import { FactoryError } from "./errors.ts";
import { atomicJson, readOptionalJson } from "./json-store.ts";
import { productDispatchDepsPath } from "./products.ts";
import { safeId } from "./safe-id.ts";

export type ProductDispatchStatus = "waiting" | "dispatched" | "satisfied" | "blocked" | "canceled";

export const MAX_CONTRACT_HANDOFF_DIGEST_BYTES = 2048;
export const MAX_CONTRACT_HANDOFF_HEADER_BYTES = 4096;
export const MAX_TERMINAL_PRODUCT_DISPATCHES = 200;

export interface SpoolReleaseIntent {
  version?: string;
}

export interface SpoolStoreReleaseIntent {
  target: "assets" | "staging" | "production";
  platforms?: Array<"android" | "ios">;
  executionTarget?: "local" | "github-actions";
  screenshots?: import("./project-settings.ts").ScreenshotPlan;
  resumeRunId?: string;
  resolution?: unknown;
}

export interface ContractHandoffDigest {
  dispatchId?: string;
  fromProject: string;
  headSha: string;
  contractFiles: string[];
  summary: string;
  breakingChanges?: string[];
  exports?: string[];
  migrationNotes?: string[];
  recordedAt: string;
}

export interface ProductDispatchNode {
  dispatchId: string;
  targetProject: string;
  message: string;
  baseHeadSha?: string;
  release?: SpoolReleaseIntent;
  storeRelease?: SpoolStoreReleaseIntent;
  waitFor: string[];
  status: ProductDispatchStatus;
  blockReason?: string;
  createdAt: string;
  dispatchedAt?: string;
  satisfiedAt?: string;
  mailId?: string;
  digest?: ContractHandoffDigest;
}

export interface ProductDispatchDepsFile {
  schemaVersion: 1;
  dispatches: Record<string, ProductDispatchNode>;
}

const TERMINAL_STATUSES = new Set<ProductDispatchStatus>(["satisfied", "blocked", "canceled"]);
const ALL_STATUSES = new Set<ProductDispatchStatus>(["waiting", "dispatched", "satisfied", "blocked", "canceled"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Char-boundary-safe UTF-8 truncation matching `readProjectNotebook`. */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  const ellipsis = "…";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  if (maxBytes <= ellipsisBytes) {
    let cut = maxBytes;
    while (cut > 0 && (bytes[cut]! & 0b1100_0000) === 0b1000_0000) cut -= 1;
    return bytes.subarray(0, cut).toString("utf8");
  }
  let cut = maxBytes - ellipsisBytes;
  while (cut > 0 && (bytes[cut]! & 0b1100_0000) === 0b1000_0000) cut -= 1;
  return `${bytes.subarray(0, cut).toString("utf8")}${ellipsis}`;
}

export function isTerminalDispatchStatus(status: ProductDispatchStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function readDispatchDeps(stateDir: string, productSlug: string): ProductDispatchDepsFile {
  const path = productDispatchDepsPath(stateDir, productSlug);
  const raw = readOptionalJson(path, "dispatch-deps-invalid");
  if (raw === undefined) {
    return { schemaVersion: 1, dispatches: {} };
  }
  if (!isPlainObject(raw) || raw.schemaVersion !== 1 || !isPlainObject(raw.dispatches)) {
    throw new FactoryError("dispatch-deps-invalid", `dispatch-deps-invalid: ${path}`);
  }
  const dispatches: Record<string, ProductDispatchNode> = {};
  for (const [id, nodeRaw] of Object.entries(raw.dispatches)) {
    if (!isPlainObject(nodeRaw)) continue;
    const status = nodeRaw.status;
    if (
      typeof nodeRaw.dispatchId !== "string" ||
      nodeRaw.dispatchId !== id ||
      typeof nodeRaw.targetProject !== "string" ||
      typeof nodeRaw.message !== "string" ||
      typeof status !== "string" ||
      !ALL_STATUSES.has(status as ProductDispatchStatus) ||
      !Array.isArray(nodeRaw.waitFor)
    ) {
      throw new FactoryError("dispatch-deps-invalid", `dispatch-deps-invalid: malformed node "${id}" in ${path}`);
    }
    dispatches[id] = nodeRaw as unknown as ProductDispatchNode;
  }
  return { schemaVersion: 1, dispatches };
}

export function pruneTerminalDispatches(
  dispatches: Record<string, ProductDispatchNode>,
  maxTerminal = MAX_TERMINAL_PRODUCT_DISPATCHES,
): Record<string, ProductDispatchNode> {
  const entries = Object.entries(dispatches);
  const terminal = entries.filter(([, node]) => isTerminalDispatchStatus(node.status));
  if (terminal.length <= maxTerminal) {
    return { ...dispatches };
  }
  const referencedByActive = new Set<string>();
  for (const [, node] of entries) {
    if (!isTerminalDispatchStatus(node.status)) {
      for (const dep of node.waitFor) referencedByActive.add(dep);
    }
  }
  const prunable = terminal
    .filter(([id]) => !referencedByActive.has(id))
    .sort(([, a], [, b]) => {
      const aTime = a.satisfiedAt ?? a.dispatchedAt ?? a.createdAt;
      const bTime = b.satisfiedAt ?? b.dispatchedAt ?? b.createdAt;
      if (aTime !== bTime) return aTime < bTime ? -1 : 1;
      return a.dispatchId.localeCompare(b.dispatchId);
    });

  const toDrop = terminal.length - maxTerminal;
  const droppedIds = new Set(prunable.slice(0, toDrop).map(([id]) => id));
  const out: Record<string, ProductDispatchNode> = {};
  for (const [id, node] of entries) {
    if (!droppedIds.has(id)) out[id] = node;
  }
  return out;
}

export function writeDispatchDeps(
  stateDir: string,
  productSlug: string,
  file: ProductDispatchDepsFile,
): ProductDispatchDepsFile {
  const pruned: ProductDispatchDepsFile = {
    schemaVersion: 1,
    dispatches: pruneTerminalDispatches(file.dispatches),
  };
  atomicJson(productDispatchDepsPath(stateDir, productSlug), pruned);
  return pruned;
}

function formatDigestRaw(digest: ContractHandoffDigest): string {
  const shortSha = digest.headSha !== "" ? digest.headSha.slice(0, 7) : "unknown";
  const lines: string[] = [
    `## Contract Handoff Digest (${digest.fromProject}@${shortSha})`,
    `- Contract files: ${digest.contractFiles.length > 0 ? digest.contractFiles.join(", ") : "(none)"}`,
    `- Summary: ${digest.summary}`,
  ];
  if (digest.breakingChanges !== undefined && digest.breakingChanges.length > 0) {
    lines.push(`- Breaking changes: ${digest.breakingChanges.join("; ")}`);
  }
  if (digest.exports !== undefined && digest.exports.length > 0) {
    lines.push(`- Exports: ${digest.exports.join("; ")}`);
  }
  if (digest.migrationNotes !== undefined && digest.migrationNotes.length > 0) {
    lines.push(`- Migration notes: ${digest.migrationNotes.join("; ")}`);
  }
  return lines.join("\n");
}

/** Formats one `ContractHandoffDigest`, guaranteed `<= 2048` UTF-8 bytes. */
export function formatContractHandoffDigest(digest: ContractHandoffDigest): string {
  return truncateUtf8Bytes(formatDigestRaw(digest), MAX_CONTRACT_HANDOFF_DIGEST_BYTES);
}

/** Formats one or more upstream `ContractHandoffDigest`s, guaranteed `<= 4096` UTF-8 bytes total. */
export function formatContractHandoffHeader(digests: readonly ContractHandoffDigest[]): string {
  if (digests.length === 0) return "";
  const formatted = digests.map(formatContractHandoffDigest).join("\n\n");
  return truncateUtf8Bytes(formatted, MAX_CONTRACT_HANDOFF_HEADER_BYTES);
}

function cleanStringList(raw: unknown, maxItems = 12, maxItemChars = 240): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxItemChars);
    if (trimmed !== "" && !out.includes(trimmed)) {
      out.push(trimmed);
      if (out.length >= maxItems) break;
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Builds a bounded `ContractHandoffDigest` whose formatted output stays
 * `<= 2048` UTF-8 bytes.
 */
export function buildContractHandoffDigest(input: {
  dispatchId?: string;
  fromProject: string;
  headSha: string;
  contractFiles?: readonly string[];
  summary: string;
  breakingChanges?: readonly string[];
  exports?: readonly string[];
  migrationNotes?: readonly string[];
  recordedAt?: string;
}): ContractHandoffDigest {
  const contractFiles = (cleanStringList(input.contractFiles, 25, 200) ?? []);
  const breakingChanges = cleanStringList(input.breakingChanges, 8, 200);
  const exportsList = cleanStringList(input.exports, 12, 160);
  const migrationNotes = cleanStringList(input.migrationNotes, 8, 200);
  const recordedAt = input.recordedAt ?? new Date().toISOString();

  let summary = input.summary.trim().replace(/\s+/g, " ");
  if (summary === "") summary = "Completed upstream wave.";
  summary = truncateUtf8Bytes(summary, 1024);

  const digest: ContractHandoffDigest = {
    ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
    fromProject: input.fromProject,
    headSha: input.headSha,
    contractFiles,
    summary,
    ...(breakingChanges !== undefined ? { breakingChanges } : {}),
    ...(exportsList !== undefined ? { exports: exportsList } : {}),
    ...(migrationNotes !== undefined ? { migrationNotes } : {}),
    recordedAt,
  };

  if (Buffer.byteLength(formatDigestRaw(digest), "utf8") <= MAX_CONTRACT_HANDOFF_DIGEST_BYTES) {
    return digest;
  }

  // Progressively trim optional/list fields so the stored digest fits inside 2048 B too.
  digest.summary = truncateUtf8Bytes(digest.summary, 400);
  if (digest.contractFiles.length > 8) {
    digest.contractFiles = digest.contractFiles.slice(0, 8);
  }
  if (Buffer.byteLength(formatDigestRaw(digest), "utf8") > MAX_CONTRACT_HANDOFF_DIGEST_BYTES) {
    delete digest.migrationNotes;
    delete digest.exports;
    digest.summary = truncateUtf8Bytes(digest.summary, 240);
  }
  return digest;
}

/**
 * Checks whether adding `candidateId -> waitFor` creates a cycle in `dispatches`.
 * Throws `FactoryError("dispatch-cycle", ...)` on self-dependency or cycle.
 */
export function detectDispatchCycle(
  dispatches: Readonly<Record<string, ProductDispatchNode>>,
  candidateId: string,
  waitFor: readonly string[],
): void {
  for (const dep of waitFor) {
    if (dep === candidateId) {
      throw new FactoryError(
        "dispatch-cycle",
        `Dispatch "${candidateId}" cannot waitFor itself`,
      );
    }
  }
  // Check if candidateId is reachable from any `dep` along waitFor edges.
  const visited = new Set<string>();
  const stack = [...waitFor];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === candidateId) {
      throw new FactoryError(
        "dispatch-cycle",
        `Dispatch "${candidateId}" introduces a waitFor cycle`,
      );
    }
    if (visited.has(cur)) continue;
    visited.add(cur);
    const node = dispatches[cur];
    if (node !== undefined) {
      for (const next of node.waitFor) {
        if (!visited.has(next)) stack.push(next);
      }
    }
  }
}

export interface QueueOrReadyDispatchInput {
  dispatchId?: string;
  targetProject: string;
  message: string;
  baseHeadSha?: string;
  release?: SpoolReleaseIntent;
  storeRelease?: SpoolStoreReleaseIntent;
  waitFor?: readonly string[];
  now?: string;
}

export type QueueOrReadyDispatchResult =
  | {
      outcome: "ready";
      node: ProductDispatchNode;
      digestHeader: string;
      idempotent: boolean;
    }
  | {
      outcome: "waiting";
      node: ProductDispatchNode;
      blockedOn: string[];
      idempotent: boolean;
    };

function sameWaitFor(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Registers a Product Lead dispatch in `dispatch-deps.json`, returning
 * `"ready"` (when all `waitFor` dependencies are `"satisfied"` or empty) or
 * `"waiting"` (when one or more upstream dispatches are still `"waiting"` or
 * `"dispatched"`). Fails closed on cycles (`dispatch-cycle`), unknown waitFor
 * IDs (`unknown-waitfor-dispatch`), duplicate mismatched IDs
 * (`duplicate-dispatch-id`), or failed upstream dependencies
 * (`waitfor-upstream-failed`).
 */
export function queueOrReadyProductDispatch(
  stateDir: string,
  productSlug: string,
  input: QueueOrReadyDispatchInput,
): QueueOrReadyDispatchResult {
  const file = readDispatchDeps(stateDir, productSlug);
  const dispatches = file.dispatches;

  let dispatchId: string;
  if (input.dispatchId !== undefined && input.dispatchId.trim() !== "") {
    if (!safeId(input.dispatchId.trim())) {
      throw new FactoryError(
        "invalid-dispatch-id",
        `dispatchId "${input.dispatchId}" must be a safe identifier`,
      );
    }
    dispatchId = input.dispatchId.trim();
  } else {
    dispatchId = `dsp_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  }

  const waitFor: string[] = [];
  if (Array.isArray(input.waitFor)) {
    for (const rawDep of input.waitFor) {
      if (typeof rawDep !== "string" || !safeId(rawDep.trim())) {
        throw new FactoryError(
          "invalid-waitfor-dispatch",
          `waitFor entry "${String(rawDep)}" must be a safe dispatchId`,
        );
      }
      const dep = rawDep.trim();
      if (!waitFor.includes(dep)) waitFor.push(dep);
    }
  }

  const existing = dispatches[dispatchId];
  if (existing !== undefined) {
    if (
      existing.targetProject === input.targetProject &&
      existing.message === input.message &&
      sameWaitFor(existing.waitFor, waitFor)
    ) {
      if (existing.status === "waiting") {
        const blockedOn = existing.waitFor.filter((id) => dispatches[id]?.status !== "satisfied");
        return { outcome: "waiting", node: existing, blockedOn, idempotent: true };
      }
      if (existing.status === "blocked" || existing.status === "canceled") {
        throw new FactoryError(
          "waitfor-upstream-failed",
          `dispatchId "${dispatchId}" is already terminal ${existing.status}${existing.blockReason ? ` (${existing.blockReason})` : ""}`,
        );
      }
      const digests = existing.waitFor
        .map((id) => dispatches[id]?.digest)
        .filter((d): d is ContractHandoffDigest => d !== undefined);
      return {
        outcome: "ready",
        node: existing,
        digestHeader: formatContractHandoffHeader(digests),
        idempotent: true,
      };
    }
    throw new FactoryError(
      "duplicate-dispatch-id",
      `dispatchId "${dispatchId}" already exists with a different target or message`,
    );
  }

  for (const depId of waitFor) {
    const upstream = dispatches[depId];
    if (upstream === undefined) {
      throw new FactoryError(
        "unknown-waitfor-dispatch",
        `waitFor dispatch "${depId}" does not exist in Product "${productSlug}"`,
      );
    }
    if (upstream.status === "blocked" || upstream.status === "canceled") {
      throw new FactoryError(
        "waitfor-upstream-failed",
        `waitFor dispatch "${depId}" is already ${upstream.status}${upstream.blockReason ? ` (${upstream.blockReason})` : ""}`,
      );
    }
  }

  detectDispatchCycle(dispatches, dispatchId, waitFor);

  const now = input.now ?? new Date().toISOString();
  const unresolved = waitFor.filter((id) => dispatches[id]?.status !== "satisfied");

  if (unresolved.length === 0) {
    const digests = waitFor
      .map((id) => dispatches[id]?.digest)
      .filter((d): d is ContractHandoffDigest => d !== undefined);
    const node: ProductDispatchNode = {
      dispatchId,
      targetProject: input.targetProject,
      message: input.message,
      ...(input.baseHeadSha !== undefined ? { baseHeadSha: input.baseHeadSha } : {}),
      ...(input.release !== undefined ? { release: input.release } : {}),
      ...(input.storeRelease !== undefined ? { storeRelease: input.storeRelease } : {}),
      waitFor,
      status: "dispatched",
      createdAt: now,
      dispatchedAt: now,
    };
    dispatches[dispatchId] = node;
    writeDispatchDeps(stateDir, productSlug, file);
    return {
      outcome: "ready",
      node,
      digestHeader: formatContractHandoffHeader(digests),
      idempotent: false,
    };
  }

  const node: ProductDispatchNode = {
    dispatchId,
    targetProject: input.targetProject,
    message: input.message,
    ...(input.baseHeadSha !== undefined ? { baseHeadSha: input.baseHeadSha } : {}),
    ...(input.release !== undefined ? { release: input.release } : {}),
    ...(input.storeRelease !== undefined ? { storeRelease: input.storeRelease } : {}),
    waitFor,
    status: "waiting",
    createdAt: now,
  };
  dispatches[dispatchId] = node;
  writeDispatchDeps(stateDir, productSlug, file);
  return {
    outcome: "waiting",
    node,
    blockedOn: unresolved,
    idempotent: false,
  };
}

export function attachDispatchMailId(
  stateDir: string,
  productSlug: string,
  dispatchId: string,
  mailId: string,
): ProductDispatchNode | undefined {
  const file = readDispatchDeps(stateDir, productSlug);
  const node = file.dispatches[dispatchId];
  if (node === undefined) return undefined;
  node.mailId = mailId;
  writeDispatchDeps(stateDir, productSlug, file);
  return node;
}

export interface SettledDispatchRelease {
  node: ProductDispatchNode;
  digestHeader: string;
}

export interface SettleProductDispatchesResult {
  settledIds: string[];
  released: SettledDispatchRelease[];
}

/**
 * Marks matching upstream `"dispatched"` node(s) `"satisfied"` with `digest`
 * and promotes any `"waiting"` downstream nodes whose `waitFor` dependencies
 * are now 100% `"satisfied"` to `"dispatched"`.
 */
export function settleProductDispatches(
  stateDir: string,
  productSlug: string,
  input: {
    projectSlug: string;
    dispatchId?: string;
    digest: ContractHandoffDigest;
    now?: string;
  },
): SettleProductDispatchesResult {
  const file = readDispatchDeps(stateDir, productSlug);
  const now = input.now ?? new Date().toISOString();
  const settledIds: string[] = [];

  for (const node of Object.values(file.dispatches)) {
    if (node.status !== "dispatched") continue;
    if (input.dispatchId !== undefined) {
      if (node.dispatchId !== input.dispatchId || node.targetProject !== input.projectSlug) continue;
    } else if (node.targetProject !== input.projectSlug) {
      continue;
    }
    node.status = "satisfied";
    node.satisfiedAt = now;
    node.digest = { ...input.digest, dispatchId: node.dispatchId };
    settledIds.push(node.dispatchId);
  }

  const released: SettledDispatchRelease[] = [];
  if (settledIds.length > 0) {
    for (const node of Object.values(file.dispatches)) {
      if (node.status !== "waiting") continue;
      if (node.waitFor.length === 0) continue;
      const allSatisfied = node.waitFor.every((depId) => file.dispatches[depId]?.status === "satisfied");
      if (!allSatisfied) continue;
      const digests = node.waitFor
        .map((depId) => file.dispatches[depId]?.digest)
        .filter((d): d is ContractHandoffDigest => d !== undefined);
      node.status = "dispatched";
      node.dispatchedAt = now;
      released.push({
        node: { ...node },
        digestHeader: formatContractHandoffHeader(digests),
      });
    }
    writeDispatchDeps(stateDir, productSlug, file);
  }

  return { settledIds, released };
}

export interface CascadeUpstreamFailureResult {
  affectedIds: string[];
  directIds: string[];
  cascadedIds: string[];
}

/**
 * Transitions matching `"waiting" | "dispatched"` upstream nodes to terminal
 * `"blocked"` or `"canceled"` and fails closed all transitive `"waiting"`
 * dependents.
 */
export function cascadeUpstreamFailure(
  stateDir: string,
  productSlug: string,
  input: {
    status: "blocked" | "canceled";
    projectSlug?: string;
    dispatchId?: string;
    reason: string;
  },
): CascadeUpstreamFailureResult {
  const file = readDispatchDeps(stateDir, productSlug);
  const directIds: string[] = [];
  const failedSet = new Set<string>();

  for (const node of Object.values(file.dispatches)) {
    if (node.status !== "waiting" && node.status !== "dispatched") continue;
    const matches =
      (input.dispatchId !== undefined && node.dispatchId === input.dispatchId && (input.projectSlug===undefined || node.targetProject===input.projectSlug)) ||
      (input.dispatchId === undefined && input.projectSlug !== undefined && node.targetProject === input.projectSlug);
    if (!matches) continue;
    node.status = input.status;
    node.blockReason = input.reason;
    directIds.push(node.dispatchId);
    failedSet.add(node.dispatchId);
  }

  // Also include pre-existing blocked/canceled nodes so any straggling waiting nodes fail closed.
  for (const node of Object.values(file.dispatches)) {
    if (node.status === "blocked" || node.status === "canceled") {
      failedSet.add(node.dispatchId);
    }
  }

  const cascadedIds: string[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of Object.values(file.dispatches)) {
      if (node.status !== "waiting") continue;
      const failedDep = node.waitFor.find((depId) => failedSet.has(depId));
      if (failedDep === undefined) continue;
      node.status = input.status;
      node.blockReason = `upstream ${failedDep} ${input.status}: ${input.reason}`;
      failedSet.add(node.dispatchId);
      cascadedIds.push(node.dispatchId);
      changed = true;
    }
  }

  if (directIds.length > 0 || cascadedIds.length > 0) {
    writeDispatchDeps(stateDir, productSlug, file);
  }

  return {
    affectedIds: [...directIds, ...cascadedIds],
    directIds,
    cascadedIds,
  };
}
