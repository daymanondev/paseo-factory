/**
 * Pure-Node Project Docs Alignment Engine & Repo Manifest (ADR 0100).
 *
 * Zero Paseo or `plugin/` imports by design so `scripts/sync-plugin-core.mjs`
 * mirrors this file verbatim into `plugin/server/core/docs-alignment.ts`.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { FactoryError } from "./errors.ts";
import { scanSecretPatterns } from "./factory-setup.ts";
import { atomicJson, readOptionalJson, stateMutation } from "./json-store.ts";
import { projectStateDir } from "./project.ts";
import { safeId } from "./safe-id.ts";

const GIT_TIMEOUT_MS = 10_000;
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export const REPO_MANIFEST_PATH = ".paseo-factory/manifest.json" as const;
export const REPO_DOCS_PROFILE = "paseo-factory-v1" as const;
export const DOCS_ALIGNMENT_STATE_FILE = "docs-alignment.json" as const;
export const DOCS_ALIGNMENT_WORKTREES_DIR = "docs-alignment-worktrees" as const;
export const DOCS_ALIGNMENT_BRANCH_PREFIX = "factory/docs-alignment-" as const;

export const DOCS_ALIGNMENT_BOOTSTRAP_COMMIT_SUBJECT =
  "chore(factory): bootstrap repo docs and manifest" as const;
export const DOCS_ALIGNMENT_ALIGN_COMMIT_SUBJECT =
  "chore(factory): align repo docs and manifest" as const;

export const DOCS_ALIGNMENT_MAX_ATTEMPTS = 3 as const;
export const DOCS_ALIGNMENT_DEFAULT_TIMEOUT_MS = 300_000 as const;
export const DOCS_ALIGNMENT_MAX_TURN_TIMEOUT_MS = 1_200_000 as const;

// Anti-bloat caps enforced by Mechanical Docs Gate (ADR 0100 Q6, .scratch §3.4)
export const DOCS_ALIGNMENT_AGENTS_MAX_LINES = 100 as const;
export const DOCS_ALIGNMENT_AGENTS_MAX_BYTES = 6_144 as const;
export const DOCS_ALIGNMENT_ARCH_MAX_LINES = 160 as const;
export const DOCS_ALIGNMENT_ARCH_MAX_BYTES = 12_288 as const;
export const DOCS_ALIGNMENT_PRE_SCAN_AGENTS_DRIFT_LINES = 200 as const;
export const DOCS_ALIGNMENT_MANIFEST_MAX_BYTES = 65_536 as const;

export const DOCS_ALIGNMENT_FORBIDDEN_MANIFEST_KEYS = [
  "release",
  "storeRelease",
  "repoMcpTrust",
  "helperMcps",
  "lanes",
  "profiles",
  "secrets",
  "vault",
] as const;

export const DOCS_ALIGNMENT_TOPOLOGY_FORBIDDEN_TERMS = [
  "supervisor_dispatch_lead",
  "lead_set_contract",
  "factory-claim",
  "GateQueue",
  "ledger.jsonl",
  "paseo-factory_",
  "agent_claim",
  "agent_ask",
] as const;

export const DOCS_ALIGNMENT_LEGACY_VENDOR_FILES = [
  ".github/copilot-instructions.md",
  "GEMINI.md",
  ".cursorrules",
] as const;

export const DOCS_ALIGNMENT_ALLOWED_RELATIVE_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "ARCHITECTURE.md",
  "CONTEXT.md",
  ".paseo-factory/manifest.json",
  "docs/product-spec.md",
] as const;

export const DOCS_ALIGNMENT_ERROR_CODES = [
  "not-git-repo",
  "invalid-project-root",
  "docs-alignment-busy",
  "project-root-dirty",
  "peers-live",
  "missing-lead-lane",
  "provider-unavailable",
  "worktree-failed",
  "worker-failed",
  "worker-timeout",
  "gate-failed",
  "land-failed",
  "cancelled",
] as const;

export type DocsAlignmentErrorCode = (typeof DOCS_ALIGNMENT_ERROR_CODES)[number];

export type RepoManifestMode = "bootstrap" | "aligned";

export interface RepoManifestDocs {
  /** Always "AGENTS.md" for paseo-factory-v1. */
  entry: string;
  /** Always "CLAUDE.md" (strict 1-line "@AGENTS.md" shim). */
  claudeShim: string;
  /** "ARCHITECTURE.md" for new repos, or "CONTEXT.md" if repo already used it. */
  architecture?: string;
  /** Optional living product spec (e.g., "docs/product-spec.md"). */
  productSpec?: string;
}

export interface RepoManifestVerification {
  /** Fast slice command for Peer TDD loops (never full cumulative Gate). */
  fastSlice?: string;
  /** Full verification command for Lead to use as Contract.gate. */
  fullGate?: string;
  /** Optional sequential runner flag (e.g., "--runInBand", "--no-file-parallelism"). */
  sequentialFlag?: string;
}

export interface RepoManifestDefaults {
  /** Advisory/initial skill packs; only auto-applied if Project has no skillPacks set. */
  recommendedSkillPacks?: string[];
  /** Advisory only — never auto-copies secret files. */
  worktreeInclude?: string[];
}

export interface RepoManifest {
  schemaVersion: 1;
  docsProfile: typeof REPO_DOCS_PROFILE;
  mode: RepoManifestMode;
  alignedAt: string; // ISO-8601 UTC stamped by server
  docs: RepoManifestDocs;
  verification: RepoManifestVerification;
  defaults: RepoManifestDefaults;
  docsDigest: string; // lowercase 64-hex sha256 stamped by server
}

export type DocsAlignmentStatus =
  | "not-aligned"
  | "bootstrap"
  | "aligned"
  | "drifted"
  | "running"
  | "failed";

export interface DocsAlignmentRunRecord {
  runId: string;
  status: "running" | "succeeded" | "failed";
  mode: RepoManifestMode;
  startedAt: string;
  finishedAt?: string;
  attempts: number; // 0 for bootstrap, 1..3 for worker runs
  commitSha?: string;
  lane: string; // resolved from lanes.lead or "deterministic-bootstrap"
  errorCode?: DocsAlignmentErrorCode;
  error?: string;
  gateFailures?: string[];
  warnings: string[]; // e.g., legacy vendor docs conflicts
  notes?: string; // 1-line summary of ambiguities or trimmed conflicts
}

export interface DocsAlignmentState {
  schemaVersion: 1;
  activeRun?: DocsAlignmentRunRecord;
  lastRun?: DocsAlignmentRunRecord;
}

export interface DocsAlignmentPreScan {
  projectRoot: string;
  isGitRepo: boolean;
  hasCommits: boolean; // false on unborn repo (0 commits)
  headSha: string | null;
  hasCodeOrBuildManifest: boolean;
  hasContextMd: boolean;
  hasArchitectureMd: boolean;
  hasProductSpecMd: boolean;
  agentsLines: number | null;
  claudeShimValid: boolean;
  legacyVendorDocs: string[]; // present files from DOCS_ALIGNMENT_LEGACY_VENDOR_FILES
  warnings: string[];
  manifest: RepoManifest | null;
  manifestError: string | null;
  computedDocsDigest: string | null;
  driftReasons: string[];
}

export interface DocsAlignmentInspection {
  status: DocsAlignmentStatus;
  projectRoot: string;
  stateDir: string | null;
  projectSlug: string | null;
  manifest: RepoManifest | null;
  manifestError: string | null;
  state: DocsAlignmentState | null;
  preScan: DocsAlignmentPreScan;
  driftReasons: string[];
  warnings: string[];
  notes: string | null;
  bootstrapHint: string | null; // non-null when status === "bootstrap" && hasCodeOrBuildManifest
  summary: string; // compact 1-line bounded summary
}

export interface DocsAlignmentGateResult {
  ok: boolean;
  errors: string[];
  changedFiles: string[];
  parsedManifest?: RepoManifest;
}

const BUILD_MANIFEST_FILENAMES = new Set([
  "package.json",
  "Cargo.toml",
  "go.mod",
  "pyproject.toml",
  "Gemfile",
  "pubspec.yaml",
  "app.json",
  "Makefile",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Package.swift",
]);

const FORBIDDEN_MANIFEST_KEY_SET: ReadonlySet<string> = new Set(DOCS_ALIGNMENT_FORBIDDEN_MANIFEST_KEYS);
const ALLOWED_RELATIVE_FILE_SET: ReadonlySet<string> = new Set(DOCS_ALIGNMENT_ALLOWED_RELATIVE_FILES);
const ERROR_CODE_SET: ReadonlySet<string> = new Set(DOCS_ALIGNMENT_ERROR_CODES);

const ABSOLUTE_UNIX_PREFIX_RE =
  /(?:^|[\s"'`=:(])\/(?:Users|home|var|tmp|opt|etc|usr|bin|sbin|private|Volumes|root|mnt|srv)(?:\/|$|\s|["'`),;:])/;
const WINDOWS_DRIVE_RE = /(?:^|[\s"'`=:(])[A-Za-z]:[/\\]/;
const UNC_PATH_RE = /(?:^|[\s"'`=:(])\\\\/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertValidSlug(projectSlug: string): void {
  if (!safeId(projectSlug)) {
    throw new FactoryError("invalid-project-slug", `Invalid project slug "${String(projectSlug)}"`);
  }
}

function assertValidRunId(runId: string): void {
  if (
    !safeId(runId) ||
    runId.includes("..") ||
    runId.includes("/") ||
    runId.includes("\\")
  ) {
    throw new FactoryError("invalid-run-id", `Invalid docs alignment runId "${String(runId)}"`);
  }
}

function normalizeTextForDigest(content: string): string {
  const lf = content.replace(/\r\n?/g, "\n");
  const lines = lf.split("\n").map((line) => line.replace(/[ \t]+$/g, ""));
  const joined = lines.join("\n").replace(/\n+$/g, "");
  return joined === "" ? "\n" : `${joined}\n`;
}

function countLines(content: string): number {
  if (content === "") return 0;
  const lf = content.replace(/\r\n?/g, "\n");
  const stripped = lf.endsWith("\n") ? lf.slice(0, -1) : lf;
  return stripped === "" ? 0 : stripped.split("\n").length;
}

function truncateSingleLine(text: string, maxChars = 180): string {
  const single = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  if (maxChars <= 1) return "…";
  return `${single.slice(0, maxChars - 1)}…`;
}

function isSafeRelativePath(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value === "" || value !== value.trim()) return false;
  if (ASCII_CONTROL_RE.test(value)) return false;
  if (value.includes("\\")) return false;
  if (containsAbsolutePath(value)) return false;
  if (value.startsWith("/") || value.endsWith("/")) return false;
  const segments = value.split("/");
  return segments.every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function isSafeWorktreeIncludePattern(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value === "" || value !== value.trim()) return false;
  if (ASCII_CONTROL_RE.test(value)) return false;
  if (containsAbsolutePath(value)) return false;
  if (value.startsWith("/")) return false;
  const normalized = value.replace(/\\/g, "/");
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (seg === ".." || seg === ".") return false;
  }
  return true;
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

type FileProbe =
  | { exists: false }
  | { exists: true; isSymlink: boolean; isFile: boolean; escapesRoot: boolean; size: number };

function probeRepoFile(projectRoot: string, relPath: string): FileProbe {
  if (!isSafeRelativePath(relPath)) {
    return { exists: false };
  }
  const fullPath = resolve(projectRoot, relPath);
  let rootReal: string;
  try {
    rootReal = realpathSync(projectRoot);
  } catch {
    return { exists: false };
  }
  if (!isInsideRoot(resolve(projectRoot), fullPath)) {
    return { exists: false };
  }
  let lstat;
  try {
    lstat = lstatSync(fullPath);
  } catch {
    return { exists: false };
  }
  const isSymlink = lstat.isSymbolicLink();
  if (isSymlink) {
    return { exists: true, isSymlink: true, isFile: false, escapesRoot: false, size: lstat.size };
  }
  if (!lstat.isFile()) {
    return { exists: true, isSymlink: false, isFile: false, escapesRoot: false, size: lstat.size };
  }
  try {
    const fileReal = realpathSync(fullPath);
    if (!isInsideRoot(rootReal, fileReal)) {
      return { exists: true, isSymlink: false, isFile: true, escapesRoot: true, size: lstat.size };
    }
  } catch {
    return { exists: true, isSymlink: false, isFile: false, escapesRoot: true, size: lstat.size };
  }
  return { exists: true, isSymlink: false, isFile: true, escapesRoot: false, size: lstat.size };
}

function readCleanRepoFile(projectRoot: string, relPath: string): { ok: true; content: string; size: number } | { ok: false; reason: string } {
  const probe = probeRepoFile(projectRoot, relPath);
  if (!probe.exists) {
    return { ok: false, reason: `${relPath} is missing` };
  }
  if (probe.isSymlink) {
    return { ok: false, reason: `${relPath} must not be a symlink` };
  }
  if (probe.escapesRoot) {
    return { ok: false, reason: `${relPath} resolves outside project root` };
  }
  if (!probe.isFile) {
    return { ok: false, reason: `${relPath} is not a regular file` };
  }
  const fullPath = resolve(projectRoot, relPath);
  const content = readFileSync(fullPath, "utf8");
  return { ok: true, content, size: Buffer.byteLength(content, "utf8") };
}

function isDocsAlignmentRunRecord(value: unknown): value is DocsAlignmentRunRecord {
  if (!isPlainObject(value)) return false;
  if (typeof value.runId !== "string" || value.runId.trim() === "") return false;
  if (value.status !== "running" && value.status !== "succeeded" && value.status !== "failed") return false;
  if (value.mode !== "bootstrap" && value.mode !== "aligned") return false;
  if (typeof value.startedAt !== "string" || value.startedAt.trim() === "") return false;
  if (value.finishedAt !== undefined && typeof value.finishedAt !== "string") return false;
  if (typeof value.attempts !== "number" || !Number.isInteger(value.attempts) || value.attempts < 0) return false;
  if (value.commitSha !== undefined && typeof value.commitSha !== "string") return false;
  if (typeof value.lane !== "string" || value.lane.trim() === "") return false;
  if (value.errorCode !== undefined && (typeof value.errorCode !== "string" || !ERROR_CODE_SET.has(value.errorCode))) {
    return false;
  }
  if (value.error !== undefined && typeof value.error !== "string") return false;
  if (
    value.gateFailures !== undefined &&
    (!Array.isArray(value.gateFailures) || !value.gateFailures.every((entry) => typeof entry === "string"))
  ) {
    return false;
  }
  if (!Array.isArray(value.warnings) || !value.warnings.every((entry) => typeof entry === "string")) {
    return false;
  }
  if (value.notes !== undefined && typeof value.notes !== "string") return false;
  return true;
}

function normalizeRunRecord(record: DocsAlignmentRunRecord): DocsAlignmentRunRecord {
  return {
    runId: record.runId,
    status: record.status,
    mode: record.mode,
    startedAt: record.startedAt,
    ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
    attempts: record.attempts,
    ...(record.commitSha !== undefined ? { commitSha: record.commitSha } : {}),
    lane: record.lane,
    ...(record.errorCode !== undefined ? { errorCode: record.errorCode } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    ...(record.gateFailures !== undefined ? { gateFailures: [...record.gateFailures] } : {}),
    warnings: [...record.warnings],
    ...(record.notes !== undefined ? { notes: record.notes } : {}),
  };
}

function isDocsAlignmentState(value: unknown): value is DocsAlignmentState {
  if (!isPlainObject(value)) return false;
  if (value.schemaVersion !== 1) return false;
  if (value.activeRun !== undefined && !isDocsAlignmentRunRecord(value.activeRun)) return false;
  if (value.lastRun !== undefined && !isDocsAlignmentRunRecord(value.lastRun)) return false;
  return true;
}

// ---- 1. Path & State Helpers --------------------------------------------------------------------

export function docsAlignmentStatePath(stateDir: string, projectSlug: string): string {
  assertValidSlug(projectSlug);
  return join(projectStateDir(stateDir, projectSlug), DOCS_ALIGNMENT_STATE_FILE);
}

export function docsAlignmentWorktreeDir(stateDir: string, projectSlug: string): string {
  assertValidSlug(projectSlug);
  return join(projectStateDir(stateDir, projectSlug), DOCS_ALIGNMENT_WORKTREES_DIR);
}

export function docsAlignmentWorktreePath(stateDir: string, projectSlug: string, runId: string): string {
  assertValidSlug(projectSlug);
  assertValidRunId(runId);
  return join(docsAlignmentWorktreeDir(stateDir, projectSlug), runId);
}

export function repoManifestPath(projectRoot: string): string {
  return join(projectRoot, REPO_MANIFEST_PATH);
}

export function readDocsAlignmentState(stateDir: string, projectSlug: string): DocsAlignmentState | undefined {
  const path = docsAlignmentStatePath(stateDir, projectSlug);
  let raw: unknown;
  try {
    raw = readOptionalJson(path, "docs-alignment-state-invalid");
  } catch {
    return undefined;
  }
  if (raw === undefined || !isDocsAlignmentState(raw)) return undefined;
  return {
    schemaVersion: 1,
    ...(raw.activeRun !== undefined ? { activeRun: normalizeRunRecord(raw.activeRun) } : {}),
    ...(raw.lastRun !== undefined ? { lastRun: normalizeRunRecord(raw.lastRun) } : {}),
  };
}

export function writeDocsAlignmentState(
  stateDir: string,
  projectSlug: string,
  state: DocsAlignmentState,
): DocsAlignmentState {
  const path = docsAlignmentStatePath(stateDir, projectSlug);
  if (!isDocsAlignmentState(state)) {
    throw new FactoryError("docs-alignment-state-invalid", `docs-alignment-state-invalid: ${path}`);
  }
  const normalized: DocsAlignmentState = {
    schemaVersion: 1,
    ...(state.activeRun !== undefined ? { activeRun: normalizeRunRecord(state.activeRun) } : {}),
    ...(state.lastRun !== undefined ? { lastRun: normalizeRunRecord(state.lastRun) } : {}),
  };
  return stateMutation(stateDir, () => {
    atomicJson(path, normalized);
    return normalized;
  });
}

export function clearDocsAlignmentState(stateDir: string, projectSlug: string): boolean {
  const path = docsAlignmentStatePath(stateDir, projectSlug);
  return stateMutation(stateDir, () => {
    const existed = existsSync(path);
    rmSync(path, { force: true });
    return existed;
  });
}

export function recoverInterruptedDocsAlignmentState(
  stateDir: string,
  projectSlug: string,
  nowIso?: string,
): DocsAlignmentState | undefined {
  const initial = readDocsAlignmentState(stateDir, projectSlug);
  if (initial === undefined || initial.activeRun?.status !== "running") {
    return initial;
  }
  return stateMutation(stateDir, () => {
    const current = readDocsAlignmentState(stateDir, projectSlug);
    if (current === undefined || current.activeRun?.status !== "running") {
      return current;
    }
    const finishedAt = nowIso?.trim() || new Date().toISOString();
    const failedRun: DocsAlignmentRunRecord = {
      ...normalizeRunRecord(current.activeRun),
      status: "failed",
      finishedAt,
      error: "Docs alignment interrupted by daemon restart",
    };
    const next: DocsAlignmentState = {
      schemaVersion: 1,
      lastRun: failedRun,
    };
    atomicJson(docsAlignmentStatePath(stateDir, projectSlug), next);
    return next;
  });
}

// ---- 2. Manifest Parsing, Validation & Canonical Digest -----------------------------------------

export function containsAbsolutePath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  const trimmedStart = value.trimStart();
  if (trimmedStart.startsWith("/")) return true;
  if (/^[A-Za-z]:[/\\]/.test(trimmedStart)) return true;
  if (trimmedStart.startsWith("\\\\")) return true;
  if (ABSOLUTE_UNIX_PREFIX_RE.test(value)) return true;
  if (WINDOWS_DRIVE_RE.test(value)) return true;
  if (UNC_PATH_RE.test(value)) return true;
  return false;
}

function collectForbiddenManifestKeyPaths(value: unknown, path: string, out: string[]): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectForbiddenManifestKeyPaths(value[i], `${path}[${i}]`, out);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    const nextPath = path === "" ? key : `${path}.${key}`;
    if (FORBIDDEN_MANIFEST_KEY_SET.has(key)) {
      out.push(nextPath);
    }
    collectForbiddenManifestKeyPaths(value[key], nextPath, out);
  }
}

function parseRepoManifestInternal(
  raw: unknown,
  options?: { allowPlaceholderProvenance?: boolean; allowForeignDocsProfile?: boolean },
): { ok: true; manifest: RepoManifest } | { ok: false; errors: string[] } {
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ["Manifest must be a JSON object"] };
  }

  const errors: string[] = [];

  const forbiddenPaths: string[] = [];
  collectForbiddenManifestKeyPaths(raw, "", forbiddenPaths);
  for (const forbiddenPath of forbiddenPaths) {
    errors.push(`Forbidden manifest key "${forbiddenPath}" is not allowed`);
  }

  if (raw.schemaVersion !== 1) {
    errors.push(`schemaVersion must be 1 (got ${String(raw.schemaVersion)})`);
  }

  let docsProfile: string = REPO_DOCS_PROFILE;
  if (typeof raw.docsProfile !== "string" || raw.docsProfile.trim() === "") {
    errors.push(`docsProfile must be "${REPO_DOCS_PROFILE}"`);
  } else if (raw.docsProfile !== REPO_DOCS_PROFILE) {
    if (options?.allowForeignDocsProfile === true) {
      docsProfile = raw.docsProfile;
    } else {
      errors.push(`docsProfile must be "${REPO_DOCS_PROFILE}" (got "${raw.docsProfile}")`);
    }
  }

  if (raw.mode !== "bootstrap" && raw.mode !== "aligned") {
    errors.push(`mode must be "bootstrap" or "aligned" (got ${String(raw.mode)})`);
  }

  const allowPlaceholder = options?.allowPlaceholderProvenance === true;
  let alignedAt = "";
  if (raw.alignedAt === undefined) {
    if (!allowPlaceholder) {
      errors.push("alignedAt is required");
    }
  } else if (typeof raw.alignedAt !== "string") {
    errors.push("alignedAt must be an ISO-8601 string");
  } else if (!allowPlaceholder) {
    const trimmed = raw.alignedAt.trim();
    if (!ISO_8601_RE.test(trimmed) || Number.isNaN(Date.parse(trimmed))) {
      errors.push("alignedAt must be a valid ISO-8601 timestamp");
    } else {
      alignedAt = trimmed;
    }
  } else {
    alignedAt = raw.alignedAt;
  }

  let docsDigest = "";
  if (raw.docsDigest === undefined) {
    if (!allowPlaceholder) {
      errors.push("docsDigest is required");
    }
  } else if (typeof raw.docsDigest !== "string") {
    errors.push("docsDigest must be a string");
  } else if (!allowPlaceholder) {
    if (!SHA256_HEX_RE.test(raw.docsDigest)) {
      errors.push("docsDigest must be a 64-character lowercase hex SHA-256 digest");
    } else {
      docsDigest = raw.docsDigest;
    }
  } else {
    docsDigest = raw.docsDigest;
  }

  const docs: RepoManifestDocs = {
    entry: "AGENTS.md",
    claudeShim: "CLAUDE.md",
  };
  if (!isPlainObject(raw.docs)) {
    errors.push("docs must be an object");
  } else {
    if (raw.docs.entry !== "AGENTS.md") {
      errors.push(`docs.entry must be "AGENTS.md" (got ${String(raw.docs.entry)})`);
    }
    if (raw.docs.claudeShim !== "CLAUDE.md") {
      errors.push(`docs.claudeShim must be "CLAUDE.md" (got ${String(raw.docs.claudeShim)})`);
    }
    if (raw.docs.architecture !== undefined) {
      if (raw.docs.architecture !== "ARCHITECTURE.md" && raw.docs.architecture !== "CONTEXT.md") {
        errors.push(`docs.architecture must be "ARCHITECTURE.md" or "CONTEXT.md" (got ${String(raw.docs.architecture)})`);
      } else {
        docs.architecture = raw.docs.architecture;
      }
    }
    if (raw.docs.productSpec !== undefined) {
      if (typeof raw.docs.productSpec !== "string" || !isSafeRelativePath(raw.docs.productSpec)) {
        errors.push(`docs.productSpec must be a safe relative path (got ${String(raw.docs.productSpec)})`);
      } else {
        docs.productSpec = raw.docs.productSpec;
      }
    }
  }

  const verification: RepoManifestVerification = {};
  if (raw.verification !== undefined) {
    if (!isPlainObject(raw.verification)) {
      errors.push("verification must be an object");
    } else {
      for (const field of ["fastSlice", "fullGate", "sequentialFlag"] as const) {
        const val = raw.verification[field];
        if (val === undefined) continue;
        if (typeof val !== "string" || val.trim() === "" || ASCII_CONTROL_RE.test(val)) {
          errors.push(`verification.${field} must be a non-empty single-line string without control characters`);
        } else {
          verification[field] = val.trim();
        }
      }
    }
  }

  const defaults: RepoManifestDefaults = {};
  if (raw.defaults !== undefined) {
    if (!isPlainObject(raw.defaults)) {
      errors.push("defaults must be an object");
    } else {
      if (raw.defaults.recommendedSkillPacks !== undefined) {
        if (!Array.isArray(raw.defaults.recommendedSkillPacks)) {
          errors.push("defaults.recommendedSkillPacks must be an array of strings");
        } else {
          const packs: string[] = [];
          for (let i = 0; i < raw.defaults.recommendedSkillPacks.length; i += 1) {
            const pack = raw.defaults.recommendedSkillPacks[i];
            if (typeof pack !== "string" || pack.trim() === "" || ASCII_CONTROL_RE.test(pack)) {
              errors.push(`defaults.recommendedSkillPacks[${i}] must be a non-empty string`);
            } else {
              packs.push(pack.trim());
            }
          }
          defaults.recommendedSkillPacks = packs;
        }
      }
      if (raw.defaults.worktreeInclude !== undefined) {
        if (!Array.isArray(raw.defaults.worktreeInclude)) {
          errors.push("defaults.worktreeInclude must be an array of relative paths");
        } else {
          const includes: string[] = [];
          for (let i = 0; i < raw.defaults.worktreeInclude.length; i += 1) {
            const item = raw.defaults.worktreeInclude[i];
            if (typeof item !== "string" || !isSafeWorktreeIncludePattern(item)) {
              errors.push(`defaults.worktreeInclude[${i}] must be a safe relative path without ".." or absolute paths`);
            } else {
              includes.push(item);
            }
          }
          defaults.worktreeInclude = includes;
        }
      }
    }
  }

  let serialized = "";
  try {
    serialized = JSON.stringify(raw) ?? "";
  } catch {
    errors.push("Manifest could not be serialized as JSON");
  }
  if (serialized !== "") {
    for (const hit of scanSecretPatterns(serialized)) {
      errors.push(`Manifest contains potential secret pattern: ${hit.label}`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      docsProfile: docsProfile as typeof REPO_DOCS_PROFILE,
      mode: raw.mode as RepoManifestMode,
      alignedAt,
      docs,
      verification,
      defaults,
      docsDigest,
    },
  };
}

export function parseRepoManifest(
  raw: unknown,
  options?: { allowPlaceholderProvenance?: boolean },
): { ok: true; manifest: RepoManifest } | { ok: false; errors: string[] } {
  return parseRepoManifestInternal(raw, options);
}

export function readRepoManifest(
  projectRoot: string,
): { ok: true; manifest: RepoManifest } | { ok: false; code: "missing" | "invalid"; error: string } {
  const path = repoManifestPath(projectRoot);
  let lstat;
  try {
    lstat = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, code: "missing", error: `Manifest not found at ${REPO_MANIFEST_PATH}` };
    }
    return { ok: false, code: "invalid", error: `Unable to stat ${REPO_MANIFEST_PATH}: ${String(error)}` };
  }
  if (lstat.isSymbolicLink()) {
    return { ok: false, code: "invalid", error: `${REPO_MANIFEST_PATH} must not be a symlink` };
  }
  if (!lstat.isFile()) {
    return { ok: false, code: "invalid", error: `${REPO_MANIFEST_PATH} is not a regular file` };
  }
  try {
    const rootReal = realpathSync(projectRoot);
    const fileReal = realpathSync(path);
    if (!isInsideRoot(rootReal, fileReal)) {
      return { ok: false, code: "invalid", error: `${REPO_MANIFEST_PATH} resolves outside project root` };
    }
  } catch (error) {
    return { ok: false, code: "invalid", error: `Unable to resolve ${REPO_MANIFEST_PATH}: ${String(error)}` };
  }
  if (lstat.size > DOCS_ALIGNMENT_MANIFEST_MAX_BYTES) {
    return {
      ok: false,
      code: "invalid",
      error: `${REPO_MANIFEST_PATH} exceeds ${DOCS_ALIGNMENT_MANIFEST_MAX_BYTES} bytes (${lstat.size} bytes)`,
    };
  }
  let rawText: string;
  try {
    rawText = readFileSync(path, "utf8");
  } catch (error) {
    return { ok: false, code: "invalid", error: `Unable to read ${REPO_MANIFEST_PATH}: ${String(error)}` };
  }
  const actualBytes = Buffer.byteLength(rawText, "utf8");
  if (actualBytes > DOCS_ALIGNMENT_MANIFEST_MAX_BYTES) {
    return {
      ok: false,
      code: "invalid",
      error: `${REPO_MANIFEST_PATH} exceeds ${DOCS_ALIGNMENT_MANIFEST_MAX_BYTES} bytes (${actualBytes} bytes)`,
    };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    return { ok: false, code: "invalid", error: `Invalid JSON in ${REPO_MANIFEST_PATH}: ${String(error)}` };
  }
  const parsed = parseRepoManifest(parsedJson);
  if (!parsed.ok) {
    return { ok: false, code: "invalid", error: parsed.errors.join("; ") };
  }
  return { ok: true, manifest: parsed.manifest };
}

function computeDocsDigestFromEntries(entries: ReadonlyArray<{ path: string; content: string }>): string {
  const normalized = entries.map((entry) => ({
    path: entry.path,
    normalizedContent: normalizeTextForDigest(entry.content),
  }));
  return createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex");
}

export function computeDocsDigest(projectRoot: string, docs: RepoManifestDocs): string {
  const orderedPaths = [docs.entry, docs.claudeShim, docs.architecture, docs.productSpec].filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  const entries: Array<{ path: string; content: string }> = [];
  for (const relPath of orderedPaths) {
    const read = readCleanRepoFile(projectRoot, relPath);
    if (!read.ok) {
      throw new FactoryError("docs-alignment-digest-failed", `Cannot compute docsDigest: ${read.reason}`);
    }
    entries.push({ path: relPath, content: read.content });
  }
  return computeDocsDigestFromEntries(entries);
}

export function stampRepoManifestProvenance(
  manifest: RepoManifest,
  projectRoot: string,
  alignedAt?: string,
): RepoManifest {
  const stampedAt = alignedAt?.trim() || new Date().toISOString();
  const docsDigest = computeDocsDigest(projectRoot, manifest.docs);
  return {
    ...manifest,
    alignedAt: stampedAt,
    docsDigest,
  };
}

// ---- 3. Pre-Scan & Status Derivation (<50ms, Pure Node) -----------------------------------------

function isExcludedFromCodeDetection(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized === "") return true;
  if (normalized === ".git" || normalized.startsWith(".git/")) return true;
  if (normalized === ".paseo-factory" || normalized.startsWith(".paseo-factory/")) return true;
  if (normalized === "docs" || normalized.startsWith("docs/")) return true;
  if (
    normalized === "AGENTS.md" ||
    normalized === "CLAUDE.md" ||
    normalized === "ARCHITECTURE.md" ||
    normalized === "CONTEXT.md" ||
    normalized === ".gitignore" ||
    normalized === ".worktreeinclude" ||
    normalized === ".github/copilot-instructions.md" ||
    normalized === "GEMINI.md" ||
    normalized === ".cursorrules"
  ) {
    return true;
  }
  if (!normalized.includes("/") && /^README/i.test(normalized)) {
    return true;
  }
  return false;
}

function isBuildManifestFilename(name: string): boolean {
  return BUILD_MANIFEST_FILENAMES.has(name) || name.endsWith(".csproj");
}

function walkForCodeOrManifest(rootDir: string, relPrefix = ""): boolean {
  let entries;
  try {
    entries = readdirSync(join(rootDir, relPrefix), { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const relPath = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (
        entry.name === ".git" ||
        entry.name === ".paseo-factory" ||
        entry.name === "node_modules" ||
        entry.name === "docs"
      ) {
        continue;
      }
      if (walkForCodeOrManifest(rootDir, relPath)) return true;
      continue;
    }
    if (isBuildManifestFilename(entry.name)) return true;
    if (!isExcludedFromCodeDetection(relPath)) return true;
  }
  return false;
}

export function detectHasCodeOrBuildManifest(projectRoot: string): boolean {
  if (!existsSync(projectRoot)) return false;
  try {
    const topEntries = readdirSync(projectRoot, { withFileTypes: true });
    for (const entry of topEntries) {
      if (!entry.isDirectory() && isBuildManifestFilename(entry.name)) {
        return true;
      }
    }
  } catch {
    return false;
  }

  try {
    const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const files = out.split("\0").filter(Boolean);
    for (const relPath of files) {
      const name = basename(relPath);
      if (isBuildManifestFilename(name)) return true;
      if (!isExcludedFromCodeDetection(relPath)) return true;
    }
    return false;
  } catch {
    return walkForCodeOrManifest(projectRoot);
  }
}

function probeGitRepoState(projectRoot: string): { isGitRepo: boolean; hasCommits: boolean; headSha: string | null } {
  try {
    const inside = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (inside !== "true") {
      return { isGitRepo: false, hasCommits: false, headSha: null };
    }
  } catch {
    return { isGitRepo: false, hasCommits: false, headSha: null };
  }

  try {
    const sha = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (/^[0-9a-f]{40}$/i.test(sha)) {
      return { isGitRepo: true, hasCommits: true, headSha: sha };
    }
  } catch {
    // unborn repo (0 commits)
  }
  return { isGitRepo: true, hasCommits: false, headSha: null };
}

function legacyVendorWarningFor(relPath: string): string {
  switch (relPath) {
    case ".github/copilot-instructions.md":
      return ".github/copilot-instructions.md exists and may override AGENTS.md in Copilot";
    case "GEMINI.md":
      return "GEMINI.md exists and may override AGENTS.md in Gemini/Antigravity";
    case ".cursorrules":
      return ".cursorrules exists and may diverge from AGENTS.md in Cursor";
    default:
      return `${relPath} exists and may diverge from AGENTS.md`;
  }
}

function tryReadForeignProfileManifest(projectRoot: string): RepoManifest | null {
  const path = repoManifestPath(projectRoot);
  try {
    const lstat = lstatSync(path);
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > DOCS_ALIGNMENT_MANIFEST_MAX_BYTES) {
      return null;
    }
    const rootReal = realpathSync(projectRoot);
    const fileReal = realpathSync(path);
    if (!isInsideRoot(rootReal, fileReal)) {
      return null;
    }
    const rawText = readFileSync(path, "utf8");
    if (Buffer.byteLength(rawText, "utf8") > DOCS_ALIGNMENT_MANIFEST_MAX_BYTES) {
      return null;
    }
    const parsedJson = JSON.parse(rawText) as unknown;
    if (!isPlainObject(parsedJson) || typeof parsedJson.docsProfile !== "string" || parsedJson.docsProfile === REPO_DOCS_PROFILE) {
      return null;
    }
    const res = parseRepoManifestInternal(parsedJson, { allowForeignDocsProfile: true });
    return res.ok ? res.manifest : null;
  } catch {
    return null;
  }
}

export function scanRepoForDocsAlignment(projectRoot: string): DocsAlignmentPreScan {
  const gitState = probeGitRepoState(projectRoot);
  const hasCodeOrBuildManifest = detectHasCodeOrBuildManifest(projectRoot);

  const contextProbe = probeRepoFile(projectRoot, "CONTEXT.md");
  const archProbe = probeRepoFile(projectRoot, "ARCHITECTURE.md");
  const productSpecProbe = probeRepoFile(projectRoot, "docs/product-spec.md");

  const hasContextMd = contextProbe.exists && !contextProbe.isSymlink && !contextProbe.escapesRoot && contextProbe.isFile;
  const hasArchitectureMd = archProbe.exists && !archProbe.isSymlink && !archProbe.escapesRoot && archProbe.isFile;
  const hasProductSpecMd =
    productSpecProbe.exists && !productSpecProbe.isSymlink && !productSpecProbe.escapesRoot && productSpecProbe.isFile;

  const agentsRead = readCleanRepoFile(projectRoot, "AGENTS.md");
  const agentsLines = agentsRead.ok ? countLines(agentsRead.content) : null;

  const claudeRead = readCleanRepoFile(projectRoot, "CLAUDE.md");
  const claudeShimValid = claudeRead.ok && claudeRead.content.trim() === "@AGENTS.md";

  const legacyVendorDocs: string[] = [];
  const warnings: string[] = [];
  for (const relPath of DOCS_ALIGNMENT_LEGACY_VENDOR_FILES) {
    if (existsSync(join(projectRoot, relPath))) {
      legacyVendorDocs.push(relPath);
      warnings.push(legacyVendorWarningFor(relPath));
    }
  }

  let manifest: RepoManifest | null = null;
  let manifestError: string | null = null;
  const manifestRes = readRepoManifest(projectRoot);
  if (manifestRes.ok) {
    manifest = manifestRes.manifest;
  } else if (manifestRes.code === "invalid") {
    const foreign = tryReadForeignProfileManifest(projectRoot);
    if (foreign !== null) {
      manifest = foreign;
    } else {
      manifestError = manifestRes.error;
    }
  }

  const driftReasons: string[] = [];
  let computedDocsDigest: string | null = null;

  if (manifest !== null) {
    if (manifest.docsProfile !== REPO_DOCS_PROFILE) {
      driftReasons.push(`manifest docsProfile is "${manifest.docsProfile}" (expected "${REPO_DOCS_PROFILE}")`);
    }

    if (!agentsRead.ok) {
      driftReasons.push(agentsRead.reason);
    } else if (agentsLines !== null && agentsLines > DOCS_ALIGNMENT_PRE_SCAN_AGENTS_DRIFT_LINES) {
      driftReasons.push(
        `AGENTS.md has ${agentsLines} lines (exceeds ${DOCS_ALIGNMENT_PRE_SCAN_AGENTS_DRIFT_LINES}-line drift threshold)`,
      );
    }

    if (!claudeRead.ok) {
      driftReasons.push(claudeRead.reason);
    } else if (!claudeShimValid) {
      driftReasons.push('CLAUDE.md must be a strict 1-line "@AGENTS.md" shim');
    }

    if (manifest.docs.architecture !== undefined) {
      const refArch = readCleanRepoFile(projectRoot, manifest.docs.architecture);
      if (!refArch.ok) {
        driftReasons.push(`manifest.docs.architecture (${refArch.reason})`);
      }
    }

    if (manifest.docs.productSpec !== undefined) {
      const refSpec = readCleanRepoFile(projectRoot, manifest.docs.productSpec);
      if (!refSpec.ok) {
        driftReasons.push(`manifest.docs.productSpec (${refSpec.reason})`);
      }
    }

    try {
      computedDocsDigest = computeDocsDigest(projectRoot, manifest.docs);
      if (computedDocsDigest !== manifest.docsDigest) {
        driftReasons.push("docsDigest mismatch (aligned docs changed on disk)");
      }
    } catch {
      computedDocsDigest = null;
    }
  }

  return {
    projectRoot,
    isGitRepo: gitState.isGitRepo,
    hasCommits: gitState.hasCommits,
    headSha: gitState.headSha,
    hasCodeOrBuildManifest,
    hasContextMd,
    hasArchitectureMd,
    hasProductSpecMd,
    agentsLines,
    claudeShimValid,
    legacyVendorDocs,
    warnings,
    manifest,
    manifestError,
    computedDocsDigest,
    driftReasons,
  };
}

export function inspectProjectDocsAlignment(
  projectRoot: string,
  stateDir?: string,
  projectSlug?: string,
  options?: { isRunActive?: (runId: string) => boolean },
): DocsAlignmentInspection {
  const preScan = scanRepoForDocsAlignment(projectRoot);

  let state: DocsAlignmentState | null = null;
  if (stateDir !== undefined && stateDir !== "" && projectSlug !== undefined && projectSlug !== "") {
    state = readDocsAlignmentState(stateDir, projectSlug) ?? null;
    if (state?.activeRun?.status === "running" && options?.isRunActive !== undefined) {
      if (!options.isRunActive(state.activeRun.runId)) {
        state = recoverInterruptedDocsAlignmentState(stateDir, projectSlug) ?? null;
      }
    }
  }

  let status: DocsAlignmentStatus;
  if (state?.activeRun?.status === "running") {
    status = "running";
  } else if (
    state?.lastRun?.status === "failed" &&
    (preScan.manifest === null ||
      preScan.manifest.alignedAt <= (state.lastRun.finishedAt ?? state.lastRun.startedAt))
  ) {
    status = "failed";
  } else if (preScan.manifest === null) {
    status = "not-aligned";
  } else if (preScan.driftReasons.length > 0) {
    status = "drifted";
  } else if (preScan.manifest.mode === "bootstrap") {
    status = "bootstrap";
  } else {
    status = "aligned";
  }

  const bootstrapHint =
    status === "bootstrap" && preScan.hasCodeOrBuildManifest
      ? "Code or build manifests detected; re-align docs to generate project-specific AGENTS.md and verification commands."
      : null;

  const extraWarnings =
    status === "running"
      ? (state?.activeRun?.warnings ?? [])
      : status === "failed"
        ? (state?.lastRun?.warnings ?? [])
        : [];
  const warnings = [...new Set([...preScan.warnings, ...extraWarnings])];

  const notes =
    status === "running"
      ? (state?.activeRun?.notes ?? null)
      : (state?.lastRun?.notes ?? null);

  let summary: string;
  switch (status) {
    case "running": {
      const attempt = state?.activeRun?.attempts ?? 1;
      summary = `Running docs alignment (attempt ${attempt}/${DOCS_ALIGNMENT_MAX_ATTEMPTS})`;
      break;
    }
    case "failed": {
      const errMsg = state?.lastRun?.error ?? state?.lastRun?.gateFailures?.[0] ?? "docs alignment failed";
      summary = truncateSingleLine(`Docs alignment failed: ${errMsg}`);
      break;
    }
    case "not-aligned":
      summary =
        preScan.manifestError !== null
          ? truncateSingleLine(`Not aligned (invalid manifest: ${preScan.manifestError})`)
          : "Not aligned (missing .paseo-factory/manifest.json)";
      break;
    case "drifted":
      summary = truncateSingleLine(`Drifted: ${preScan.driftReasons[0] ?? "docs out of sync with manifest"}`);
      break;
    case "bootstrap":
      summary = bootstrapHint
        ? "Bootstrap docs present (code detected; re-align recommended)"
        : "Bootstrap docs present (greenfield scaffold)";
      break;
    case "aligned":
      summary = `Aligned (${REPO_DOCS_PROFILE})`;
      break;
  }

  return {
    status,
    projectRoot,
    stateDir: stateDir ?? null,
    projectSlug: projectSlug ?? null,
    manifest: preScan.manifest,
    manifestError: preScan.manifestError,
    state,
    preScan,
    driftReasons: preScan.driftReasons,
    warnings,
    notes,
    bootstrapHint,
    summary,
  };
}

// ---- 4. Greenfield Bootstrap Renderer & Worker Prompt -------------------------------------------

export function renderBootstrapDocs(
  projectRoot: string,
  projectName?: string,
): {
  files: Record<"AGENTS.md" | "CLAUDE.md" | ".paseo-factory/manifest.json", string>;
  manifest: RepoManifest;
} {
  const title = (projectName?.trim() || basename(resolve(projectRoot)) || "Project")
    .replace(/[\r\n]+/g, " ")
    .trim();

  const agentsContent = [
    `# ${title}`,
    "",
    "Repository bootstrapped with `paseo-factory-v1` docs profile.",
    "",
    "## Verification",
    "- Re-align project docs once source files, build manifests, and test scripts exist.",
    "",
    "## Invariants",
    "- Keep `CLAUDE.md` as a single-line `@AGENTS.md` shim.",
    "- Keep this file concise (`<= 100` lines); move architecture details to `ARCHITECTURE.md`.",
    "",
  ].join("\n");

  const claudeContent = "@AGENTS.md\n";
  const docs: RepoManifestDocs = {
    entry: "AGENTS.md",
    claudeShim: "CLAUDE.md",
  };
  const docsDigest = computeDocsDigestFromEntries([
    { path: "AGENTS.md", content: agentsContent },
    { path: "CLAUDE.md", content: claudeContent },
  ]);

  const manifest: RepoManifest = {
    schemaVersion: 1,
    docsProfile: REPO_DOCS_PROFILE,
    mode: "bootstrap",
    alignedAt: new Date().toISOString(),
    docs,
    verification: {},
    defaults: {},
    docsDigest,
  };

  return {
    files: {
      "AGENTS.md": agentsContent,
      "CLAUDE.md": claudeContent,
      ".paseo-factory/manifest.json": `${JSON.stringify(manifest, null, 2)}\n`,
    },
    manifest,
  };
}

function readLegacySnippet(root: string, relPath: string, maxChars = 1200): string | null {
  try {
    const read = readCleanRepoFile(root, relPath);
    if (!read.ok) return null;
    const trimmed = read.content.trim();
    if (trimmed === "") return null;
    return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars)}\n... [truncated]`;
  } catch {
    return null;
  }
}

export function buildDocsAlignmentWorkerPrompt(input: {
  projectSlug: string;
  projectRoot: string;
  worktreePath: string;
  branchName?: string;
  preScan: DocsAlignmentPreScan;
  availableSkillPackIds: readonly string[];
  packageScripts: Record<string, string>;
}): string {
  const { projectSlug, worktreePath, branchName, preScan, availableSkillPackIds, packageScripts } = input;
  const archFile = preScan.hasContextMd ? "CONTEXT.md" : "ARCHITECTURE.md";
  const scriptEntries = Object.entries(packageScripts);

  const locationLine =
    branchName !== undefined && branchName.trim() !== ""
      ? `Work ONLY inside worktree \`${worktreePath}\` on branch \`${branchName}\`. Do NOT commit or push; the server commits after the Mechanical Docs Gate passes.`
      : `Work ONLY inside repository \`${worktreePath}\`. Do NOT commit, push, or modify any product source/config files; the server validates the Mechanical Docs Gate and commits after you finish.`;

  const lines: string[] = [
    `Align repository documentation and \`.paseo-factory/manifest.json\` for project \`${projectSlug}\`.`,
    locationLine,
    "",
    "## Pre-Scan Summary",
    `- hasContextMd: ${preScan.hasContextMd} (rule: ${preScan.hasContextMd ? "edit CONTEXT.md; do NOT create ARCHITECTURE.md" : "create/edit ARCHITECTURE.md; do NOT create CONTEXT.md"})`,
    `- hasArchitectureMd: ${preScan.hasArchitectureMd}`,
    `- hasProductSpecMd: ${preScan.hasProductSpecMd}`,
    `- agentsLines: ${preScan.agentsLines === null ? "missing" : preScan.agentsLines}`,
    `- claudeShimValid: ${preScan.claudeShimValid}`,
    `- legacyVendorDocs (READ-ONLY): ${preScan.legacyVendorDocs.length > 0 ? preScan.legacyVendorDocs.join(", ") : "none"}`,
  ];
  if (preScan.manifestError !== null) {
    lines.push(`- manifestError: ${preScan.manifestError}`);
  }
  if (preScan.driftReasons.length > 0) {
    lines.push(`- driftReasons: ${preScan.driftReasons.join("; ")}`);
  }

  lines.push("", "## Package Scripts");
  if (scriptEntries.length === 0) {
    lines.push("- No package.json scripts detected (inspect Cargo.toml, go.mod, pyproject.toml, Makefile, etc. if present).");
  } else {
    for (const [name, cmd] of scriptEntries) {
      lines.push(`- \`${name}\`: \`${cmd}\``);
    }
  }

  if (preScan.legacyVendorDocs.length > 0) {
    lines.push(
      "",
      "## Legacy Vendor Docs (STRICTLY READ-ONLY — absorb domain facts, DO NOT edit or delete)",
    );
    for (const relPath of preScan.legacyVendorDocs) {
      const snippet = readLegacySnippet(worktreePath, relPath) ?? readLegacySnippet(preScan.projectRoot, relPath);
      lines.push(`### ${relPath}`);
      lines.push(snippet ?? "(unreadable or empty)");
    }
  }

  lines.push(
    "",
    "## Mandatory Rules & Mechanical Docs Gate Checks",
    "1. **Strict write scope**: You may ONLY create or edit:",
    "   - `AGENTS.md`",
    "   - `CLAUDE.md`",
    `   - \`${archFile}\` (${preScan.hasContextMd ? "do NOT create ARCHITECTURE.md" : "do NOT create CONTEXT.md"})`,
    "   - `.paseo-factory/manifest.json`",
    "   - `docs/product-spec.md` (OPTIONAL — only if repo already has product spec/feature docs or needs alignment)",
    "   Do NOT touch `.github/copilot-instructions.md`, `GEMINI.md`, `.cursorrules`, or any product source/config file.",
    "   - Keep repository inspection fast and targeted: read existing docs, build/test manifests, and top-level directory layout rather than exhaustively reading every source file.",
    "2. **Preserve-first + anti-bloat caps**:",
    "   - Preserve real domain facts, non-obvious commands, runtime quirks, and landmines.",
    "   - Trim discoverable boilerplate and remove rules conflicting with isolated worktree development or fast-slice vs. full-gate verification.",
    `   - \`AGENTS.md\`: \`<= ${DOCS_ALIGNMENT_AGENTS_MAX_LINES}\` lines and \`<= ${DOCS_ALIGNMENT_AGENTS_MAX_BYTES}\` UTF-8 bytes.`,
    `   - \`${archFile}\`: \`<= ${DOCS_ALIGNMENT_ARCH_MAX_LINES}\` lines and \`<= ${DOCS_ALIGNMENT_ARCH_MAX_BYTES}\` UTF-8 bytes.`,
    `   - Structure \`${archFile}\` as a concise Architecture Blueprint: module/folder ownership & dependency boundaries, key runtime/data invariants, and any oversized hotspot files (>1,000 LOC) that should be sliced rather than expanded.`,
    "3. **Multi-provider parity**:",
    "   - `CLAUDE.md` must exist and contain strictly `@AGENTS.md` (single line).",
    "4. **Topology-blind & secret hygiene**:",
    `   - Markdown docs MUST NOT mention any of these case-insensitive terms: ${DOCS_ALIGNMENT_TOPOLOGY_FORBIDDEN_TERMS.join(", ")}.`,
    "   - Never include secrets, tokens, keys, or machine-local absolute paths.",
    "5. **Manifest schema (`.paseo-factory/manifest.json`)**:",
    `   - \`schemaVersion\`: \`1\`, \`docsProfile\`: \`"${REPO_DOCS_PROFILE}"\`, \`mode\`: \`"aligned"\`.`,
    `   - \`docs\`: \`{ "entry": "AGENTS.md", "claudeShim": "CLAUDE.md", "architecture": "${archFile}"${preScan.hasProductSpecMd ? ', "productSpec": "docs/product-spec.md"' : ""} }\` (omit \`productSpec\` if \`docs/product-spec.md\` does not exist).`,
    "   - `verification`: `{ fastSlice?, fullGate?, sequentialFlag? }` (omit unknown fields rather than guessing).",
    `   - \`defaults\`: \`{ recommendedSkillPacks?, worktreeInclude? }\` (only recommend skill pack IDs from: ${availableSkillPackIds.length > 0 ? availableSkillPackIds.join(", ") : "none available"}; \`worktreeInclude\` must contain only safe relative paths).`,
    `   - NEVER include forbidden keys (${DOCS_ALIGNMENT_FORBIDDEN_MANIFEST_KEYS.join(", ")}) or absolute paths.`,
    "   - Leave `alignedAt` and `docsDigest` as placeholder empty strings `\"\"` (or current ISO/hex) — the server stamps authoritative provenance after Gate GREEN.",
    "",
    "## Final Output",
    "When finished, reply with a concise JSON summary object:",
    "`{\"merged\": [...], \"removed\": [...], \"warnings\": [...], \"notes\": \"one-line summary\"}`",
  );

  return lines.join("\n");
}

// ---- 5. Mechanical Docs Gate (Pure Node, <100ms, 5 Checks) --------------------------------------

function collectWorktreeChangedFiles(
  worktreePath: string,
  baseSha: string | null,
): { ok: true; files: string[] } | { ok: false; error: string } {
  let statusOut: string;
  try {
    statusOut = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      cwd: worktreePath,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return { ok: false, error: `git status failed in worktree: ${error instanceof Error ? error.message : String(error)}` };
  }

  const changed = new Set<string>();
  const tokens = statusOut.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "") continue;
    const x = token[0];
    const y = token[1];
    const file1 = token.slice(3);
    if (file1 !== "") changed.add(file1);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const file2 = tokens[i + 1];
      if (file2 !== undefined && file2 !== "") {
        changed.add(file2);
      }
      i += 1;
    }
  }

  if (baseSha !== null) {
    let headSha: string;
    try {
      headSha = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
        cwd: worktreePath,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch (error) {
      return { ok: false, error: `git rev-parse HEAD failed in worktree: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (headSha !== baseSha) {
      try {
        const diffOut = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${baseSha}..HEAD`], {
          cwd: worktreePath,
          encoding: "utf8",
          timeout: GIT_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "pipe"],
        });
        for (const entry of diffOut.split("\0")) {
          if (entry !== "") changed.add(entry);
        }
      } catch (error) {
        return { ok: false, error: `git diff failed in worktree: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
  }

  return { ok: true, files: [...changed].sort() };
}

export function runMechanicalDocsGate(options: {
  worktreePath: string;
  baseSha: string | null;
  hadContextMdAtBase: boolean;
  maxFileBytes?: number;
  ignoredPreExistingPaths?: ReadonlySet<string>;
}): DocsAlignmentGateResult {
  const { worktreePath, baseSha, hadContextMdAtBase, maxFileBytes, ignoredPreExistingPaths } = options;
  const errors: string[] = [];

  // Check 1: Scope lock
  const diffRes = collectWorktreeChangedFiles(worktreePath, baseSha);
  if (!diffRes.ok) {
    return { ok: false, errors: [`scope-violation: ${diffRes.error}`], changedFiles: [] };
  }
  const changedFiles =
    ignoredPreExistingPaths !== undefined && ignoredPreExistingPaths.size > 0
      ? diffRes.files.filter((filePath) => {
          const normalized = filePath.replace(/\\/g, "/");
          return !(ignoredPreExistingPaths.has(normalized) && !ALLOWED_RELATIVE_FILE_SET.has(normalized));
        })
      : diffRes.files;
  if (changedFiles.length === 0) {
    errors.push("scope-violation: no doc or manifest changes detected");
  }
  for (const filePath of changedFiles) {
    const normalized = filePath.replace(/\\/g, "/");
    if (!ALLOWED_RELATIVE_FILE_SET.has(normalized)) {
      errors.push(`scope-violation: disallowed path "${filePath}"`);
      continue;
    }
    if (hadContextMdAtBase && normalized === "ARCHITECTURE.md") {
      errors.push("scope-violation: ARCHITECTURE.md cannot be modified or created when CONTEXT.md existed at base");
    } else if (!hadContextMdAtBase && normalized === "CONTEXT.md") {
      errors.push("scope-violation: CONTEXT.md cannot be modified or created when CONTEXT.md did not exist at base");
    }
  }

  const agentsMaxBytes =
    maxFileBytes !== undefined ? Math.min(DOCS_ALIGNMENT_AGENTS_MAX_BYTES, maxFileBytes) : DOCS_ALIGNMENT_AGENTS_MAX_BYTES;
  const archMaxBytes =
    maxFileBytes !== undefined ? Math.min(DOCS_ALIGNMENT_ARCH_MAX_BYTES, maxFileBytes) : DOCS_ALIGNMENT_ARCH_MAX_BYTES;
  const manifestMaxBytes =
    maxFileBytes !== undefined ? Math.min(DOCS_ALIGNMENT_MANIFEST_MAX_BYTES, maxFileBytes) : DOCS_ALIGNMENT_MANIFEST_MAX_BYTES;

  // Check 2: Anti-bloat caps (+ Check 4 topology-blind & secret scan across docs)
  const agentsRead = readCleanRepoFile(worktreePath, "AGENTS.md");
  if (!agentsRead.ok) {
    errors.push(`anti-bloat: ${agentsRead.reason}`);
  } else {
    const lines = countLines(agentsRead.content);
    if (lines > DOCS_ALIGNMENT_AGENTS_MAX_LINES) {
      errors.push(`anti-bloat: AGENTS.md has ${lines} lines (max ${DOCS_ALIGNMENT_AGENTS_MAX_LINES})`);
    }
    if (agentsRead.size > agentsMaxBytes) {
      errors.push(`anti-bloat: AGENTS.md is ${agentsRead.size} UTF-8 bytes (max ${agentsMaxBytes})`);
    }
  }

  const archCandidates = ["ARCHITECTURE.md", "CONTEXT.md"] as const;
  for (const archRel of archCandidates) {
    const probe = probeRepoFile(worktreePath, archRel);
    if (!probe.exists) continue;
    const archRead = readCleanRepoFile(worktreePath, archRel);
    if (!archRead.ok) {
      errors.push(`anti-bloat: ${archRead.reason}`);
    } else {
      const lines = countLines(archRead.content);
      if (lines > DOCS_ALIGNMENT_ARCH_MAX_LINES) {
        errors.push(`anti-bloat: ${archRel} has ${lines} lines (max ${DOCS_ALIGNMENT_ARCH_MAX_LINES})`);
      }
      if (archRead.size > archMaxBytes) {
        errors.push(`anti-bloat: ${archRel} is ${archRead.size} UTF-8 bytes (max ${archMaxBytes})`);
      }
    }
  }

  const productSpecProbe = probeRepoFile(worktreePath, "docs/product-spec.md");
  if (productSpecProbe.exists) {
    const specRead = readCleanRepoFile(worktreePath, "docs/product-spec.md");
    if (!specRead.ok) {
      errors.push(`anti-bloat: ${specRead.reason}`);
    } else if (maxFileBytes !== undefined && specRead.size > maxFileBytes) {
      errors.push(`anti-bloat: docs/product-spec.md is ${specRead.size} UTF-8 bytes (max ${maxFileBytes})`);
    }
  }

  // Check 3: Multi-provider parity (CLAUDE.md strict 1-line @AGENTS.md shim)
  const claudeRead = readCleanRepoFile(worktreePath, "CLAUDE.md");
  if (!claudeRead.ok) {
    errors.push(`multi-provider-parity: ${claudeRead.reason}`);
  } else if (claudeRead.content.trim() !== "@AGENTS.md") {
    errors.push('multi-provider-parity: CLAUDE.md must contain strictly "@AGENTS.md"');
  }

  // Check 4: Topology-blind & secret hygiene
  const topologyScanFiles = ["AGENTS.md", "ARCHITECTURE.md", "CONTEXT.md", "docs/product-spec.md"] as const;
  for (const relPath of topologyScanFiles) {
    const probe = probeRepoFile(worktreePath, relPath);
    if (!probe.exists) continue;
    const read = readCleanRepoFile(worktreePath, relPath);
    if (!read.ok) {
      errors.push(`hygiene: ${read.reason}`);
      continue;
    }
    const lower = read.content.toLowerCase();
    for (const term of DOCS_ALIGNMENT_TOPOLOGY_FORBIDDEN_TERMS) {
      if (lower.includes(term.toLowerCase())) {
        errors.push(`topology-hygiene: ${relPath} contains forbidden Factory term "${term}"`);
      }
    }
    for (const hit of scanSecretPatterns(read.content)) {
      errors.push(`secret-hygiene: ${relPath} contains potential secret (${hit.label})`);
    }
  }

  if (claudeRead.ok) {
    for (const hit of scanSecretPatterns(claudeRead.content)) {
      errors.push(`secret-hygiene: CLAUDE.md contains potential secret (${hit.label})`);
    }
  }

  // Check 5: Manifest schema validity
  let parsedManifest: RepoManifest | undefined;
  const manifestRead = readCleanRepoFile(worktreePath, REPO_MANIFEST_PATH);
  if (!manifestRead.ok) {
    errors.push(`manifest-invalid: ${manifestRead.reason}`);
  } else if (manifestRead.size > manifestMaxBytes) {
    errors.push(`manifest-invalid: ${REPO_MANIFEST_PATH} exceeds ${manifestMaxBytes} bytes (${manifestRead.size} bytes)`);
  } else {
    for (const hit of scanSecretPatterns(manifestRead.content)) {
      errors.push(`secret-hygiene: ${REPO_MANIFEST_PATH} contains potential secret (${hit.label})`);
    }
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(manifestRead.content);
    } catch (error) {
      errors.push(`manifest-invalid: invalid JSON in ${REPO_MANIFEST_PATH}: ${String(error)}`);
      rawJson = undefined;
    }
    if (rawJson !== undefined) {
      const parsed = parseRepoManifest(rawJson, { allowPlaceholderProvenance: true });
      if (!parsed.ok) {
        for (const err of parsed.errors) {
          errors.push(`manifest-invalid: ${err}`);
        }
      } else {
        const candidate = parsed.manifest;
        if (candidate.mode !== "aligned") {
          errors.push(`manifest-invalid: manifest.mode must be "aligned" (got "${candidate.mode}")`);
        }
        if (hadContextMdAtBase && candidate.docs.architecture === "ARCHITECTURE.md") {
          errors.push('manifest-invalid: docs.architecture cannot be "ARCHITECTURE.md" when CONTEXT.md existed at base');
        }
        if (!hadContextMdAtBase && candidate.docs.architecture === "CONTEXT.md") {
          errors.push('manifest-invalid: docs.architecture cannot be "CONTEXT.md" when CONTEXT.md did not exist at base');
        }
        const referenced = [
          candidate.docs.entry,
          candidate.docs.claudeShim,
          candidate.docs.architecture,
          candidate.docs.productSpec,
        ].filter((p): p is string => typeof p === "string" && p.length > 0);
        for (const relPath of referenced) {
          const refRead = readCleanRepoFile(worktreePath, relPath);
          if (!refRead.ok) {
            errors.push(`manifest-invalid: referenced doc ${relPath} invalid (${refRead.reason})`);
          }
        }
        if (errors.length === 0) {
          parsedManifest = candidate;
        }
      }
    }
  }

  // Also ensure no changed file in changedFiles is a symlink (even if e.g. deleted/changed)
  for (const relPath of changedFiles) {
    const probe = probeRepoFile(worktreePath, relPath);
    if (probe.exists && (probe.isSymlink || probe.escapesRoot)) {
      const msg = `hygiene: ${relPath} must not be a symlink or escape worktree`;
      if (!errors.includes(msg)) errors.push(msg);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, changedFiles };
  }

  return {
    ok: true,
    errors: [],
    changedFiles,
    ...(parsedManifest !== undefined ? { parsedManifest } : {}),
  };
}
