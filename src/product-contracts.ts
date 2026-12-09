/**
 * Read-only Cross-Repo Contract normalization, secret exclusion, clean landed
 * `HEAD` resolution, and `linked_list_files` / `linked_read_file` enforcement
 * (ADR 0085).
 *
 * Zero Paseo imports — synced verbatim into `plugin/server/core/product-contracts.ts`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { FactoryError } from "./errors.ts";
import type { LinkedProjectManifestEntry } from "./peer-prompt.ts";
import type { KickoffProductTopology } from "./preflight.ts";
import {
  findProductByProject,
  readProductRegistration,
  resolveProductMember,
  type ProductRegistration,
} from "./products.ts";
import { readProjectRegistration } from "./project.ts";
import { safeId } from "./safe-id.ts";
import { normalizeScopePath, scopeCoversFile } from "./scope-policy.ts";

const GIT_TIMEOUT_MS = 5_000;
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const BINARY_PROBE_BYTES = 8_192;
export const LINKED_READ_MAX_LINES = 800;
export const LINKED_READ_MAX_BYTES = 46_080;
export const LINKED_LIST_DEFAULT_LIMIT = 500;
export const LINKED_LIST_MAX_LIMIT = 1_000;

const SECRET_EXTENSIONS = [".pem", ".key", ".p8", ".p12", ".pfx", ".jks", ".keystore"] as const;
const SECRET_EXACT_BASENAMES = new Set([
  "keystore.properties",
  "credentials.json",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".dockercfg",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "vault-config.json",
]);
const SECRET_KEY_PREFIXES = ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "release.keystore"] as const;
const SECRET_SEGMENTS = new Set([".git", ".secrets", "vault-runtime", "plugin-state"]);

/**
 * Expanded secret-exclusion filter (ADR 0085 §2.3): denies `.git/**`, `.env*`,
 * private keys, keystores, credential/auth files, and Factory/Vault runtime
 * internals at both contractPath validation and runtime list/read.
 */
export function isExcludedSecretPath(candidatePath: string, stateDir?: string): boolean {
  const normalized = candidatePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
  if (normalized === "") return false;

  const segments = normalized.split("/").filter((s) => s !== "");
  for (const seg of segments) {
    const lowerSeg = seg.toLowerCase();
    if (SECRET_SEGMENTS.has(lowerSeg)) return true;
    if (lowerSeg.startsWith(".env")) {
      return true;
    }
  }

  const base = segments.at(-1) ?? "";
  const lowerBase = base.toLowerCase();
  if (SECRET_EXACT_BASENAMES.has(lowerBase)) return true;
  if (SECRET_EXTENSIONS.some((ext) => lowerBase.endsWith(ext))) return true;
  if (SECRET_KEY_PREFIXES.some((prefix) => lowerBase.startsWith(prefix))) return true;
  if (
    lowerBase.endsWith(".json") &&
    (lowerBase.includes("service-account") || lowerBase.includes("service_account"))
  ) {
    return true;
  }

  if (stateDir !== undefined && stateDir.trim() !== "") {
    try {
      const realState = realpathSafe(resolve(stateDir));
      const resolvedCandidate = resolve(candidatePath);
      if (isPathInsideRoot(resolvedCandidate, realState)) return true;
    } catch {
      // ignore unresolvable stateDir checks on relative paths
    }
  }
  return false;
}

function validateLexicalRelativePath(rawPath: unknown, errorCode: string, label: string): string {
  if (typeof rawPath !== "string") {
    throw new FactoryError(errorCode, `${label} must be a string`);
  }
  if (ASCII_CONTROL_RE.test(rawPath)) {
    throw new FactoryError(errorCode, `${label} cannot contain control characters`);
  }
  const trimmed = rawPath.trim();
  if (trimmed === "") {
    throw new FactoryError(errorCode, `${label} cannot be empty`);
  }
  if (trimmed.includes("\\")) {
    throw new FactoryError(errorCode, `${label} "${trimmed}" cannot contain backslashes`);
  }
  if (trimmed.startsWith("/") || isAbsolute(trimmed)) {
    throw new FactoryError(errorCode, `${label} "${trimmed}" must be workspace-relative`);
  }
  const normalized = normalizeScopePath(trimmed);
  if (normalized === "") {
    throw new FactoryError(errorCode, `${label} "${trimmed}" cannot be empty or root "."`);
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new FactoryError(errorCode, `${label} "${trimmed}" contains invalid path traversal segment`);
  }
  return normalized;
}

/**
 * Validates and normalizes `contractPaths` at write time. Allows `[]` cleanly
 * (no exposed contracts yet / clearing contracts); rejects traversal,
 * leading `/`, `\`, control chars, `.git`, and excluded secret patterns.
 */
export function normalizeContractPaths(rawPaths: unknown): string[] {
  if (!Array.isArray(rawPaths)) {
    throw new FactoryError("invalid-contract-paths", "contractPaths must be an array of relative paths");
  }
  const out: string[] = [];
  for (const entry of rawPaths) {
    const normalized = validateLexicalRelativePath(entry, "invalid-contract-paths", "contractPath");
    if (isExcludedSecretPath(normalized)) {
      throw new FactoryError(
        "invalid-contract-paths",
        `contractPath "${normalized}" matches an excluded secret or runtime pattern`,
      );
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

export interface LinkedContractCapability {
  enabled: boolean;
  productSlug: string | null;
  memberCount: number;
  topologyRevision: number;
  product?: ProductRegistration;
}

export function resolveLinkedContractCapability(
  stateDir: string,
  projectSlug?: string,
): LinkedContractCapability {
  if (typeof projectSlug !== "string" || !safeId(projectSlug)) {
    return { enabled: false, productSlug: null, memberCount: 0, topologyRevision: 0 };
  }
  const product = findProductByProject(stateDir, projectSlug);
  if (product === undefined) {
    return { enabled: false, productSlug: null, memberCount: 0, topologyRevision: 0 };
  }
  return {
    enabled: product.members.length >= 2,
    productSlug: product.slug,
    memberCount: product.members.length,
    topologyRevision: product.topologyRevision,
    product,
  };
}

function realpathSafe(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function isPathInsideRoot(candidate: string, realRoot: string): boolean {
  const cleanRoot = realRoot.endsWith(sep) ? realRoot.slice(0, -1) : realRoot;
  return candidate === cleanRoot || candidate.startsWith(`${cleanRoot}${sep}`);
}

function runGitText(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function runGitBuffer(cwd: string, args: readonly string[]): Buffer | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: null,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

export function resolveHeadShaFast(root: string): string | null {
  if (!existsSync(root)) return null;
  const realRoot = realpathSafe(root);
  const out = runGitText(realRoot, ["rev-parse", "--verify", "HEAD"]);
  return out !== null && out.trim() !== "" ? out.trim() : null;
}

/**
 * Builds the SLP-blind Linked Projects Manifest entries for siblings of
 * `callerProjectSlug` (omitting `callerProjectSlug` itself, empty for N=1).
 */
export function buildLinkedSiblingManifest(
  stateDir: string,
  callerProjectSlug: string,
): LinkedProjectManifestEntry[] {
  const product = findProductByProject(stateDir, callerProjectSlug);
  if (product === undefined || product.members.length < 2) return [];
  const entries: LinkedProjectManifestEntry[] = [];
  for (const member of product.members) {
    if (member.slug === callerProjectSlug) continue;
    const reg = readProjectRegistration(stateDir, member.slug);
    const root = reg?.root ?? "";
    entries.push({
      slug: member.slug,
      ...(member.role !== undefined ? { role: member.role } : {}),
      dependsOn: [...member.dependsOn],
      root,
      headSha: root !== "" ? resolveHeadShaFast(root) : null,
      contractPaths: [...member.contractPaths],
      isPrimary: member.slug === product.primaryProject,
    });
  }
  return entries;
}

/**
 * Builds the full `KickoffProductTopology` for `Supervisor` / `Lead` seat kickoff packets.
 */
export function buildKickoffProductTopology(
  stateDir: string,
  productSlug: string,
): KickoffProductTopology | undefined {
  const product = readProductRegistration(stateDir, productSlug);
  if (product === undefined) return undefined;
  return {
    slug: product.slug,
    name: product.name,
    primaryProject: product.primaryProject,
    topologyRevision: product.topologyRevision,
    members: product.members.map((member) => {
      const reg = readProjectRegistration(stateDir, member.slug);
      const root = reg?.root ?? "";
      return {
        slug: member.slug,
        ...(member.role !== undefined ? { role: member.role } : {}),
        dependsOn: [...member.dependsOn],
        root,
        headSha: root !== "" ? resolveHeadShaFast(root) : null,
        contractPaths: [...member.contractPaths],
        isPrimary: member.slug === product.primaryProject,
      };
    }),
  };
}

function parsePorcelainStatusZ(raw: string): Set<string> {
  const dirty = new Set<string>();
  if (raw === "") return dirty;
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    if (path !== "") dirty.add(path);
    if (xy.includes("R") || xy.includes("C")) {
      const orig = tokens[i + 1];
      if (orig !== undefined && orig !== "") dirty.add(orig);
      i += 1;
    }
  }
  return dirty;
}

interface ResolvedTargetContext {
  product: ProductRegistration;
  targetSlug: string;
  contractPaths: string[];
  realRoot: string;
  headSha: string;
  dirtyPaths: Set<string>;
  dirtyContractPaths: string[];
}

const ALLOWED_CALLER_SEATS = new Set(["supervisor", "lead", "agent"]);

function resolveLinkedTargetContext(input: {
  stateDir: string;
  callerProjectSlug: string;
  callerSeat: string;
  project: string;
}): ResolvedTargetContext {
  if (!ALLOWED_CALLER_SEATS.has(input.callerSeat)) {
    throw new FactoryError(
      "linked-access-denied",
      `Seat "${input.callerSeat}" is not permitted to inspect linked Product contracts`,
    );
  }
  const cap = resolveLinkedContractCapability(input.stateDir, input.callerProjectSlug);
  if (!cap.enabled || cap.product === undefined) {
    throw new FactoryError(
      "not-in-multi-repo-product",
      "linked contract tools are only available inside a Product with >= 2 members",
    );
  }
  const targetMember = resolveProductMember(input.stateDir, cap.product, input.project);
  if (targetMember === undefined) {
    throw new FactoryError(
      "cross-product-refused",
      `Project "${input.project}" is not a member of Product "${cap.product.slug}"`,
    );
  }
  if (targetMember.contractPaths.length === 0) {
    throw new FactoryError(
      "contract-path-denied",
      `Member "${targetMember.slug}" has no contractPaths configured; ask Product Supervisor to propose set_product_member_contract`,
    );
  }
  const targetReg = readProjectRegistration(input.stateDir, targetMember.slug);
  if (targetReg === undefined || !existsSync(targetReg.root)) {
    throw new FactoryError(
      "member-root-missing",
      `Member "${targetMember.slug}" root directory is missing or unregistered`,
    );
  }
  const realRoot = realpathSync(targetReg.root);
  const headOut = runGitText(realRoot, ["rev-parse", "--verify", "HEAD"]);
  if (headOut === null || headOut.trim() === "") {
    throw new FactoryError(
      "no-landed-head",
      `Member "${targetMember.slug}" has no landed HEAD commit yet`,
    );
  }
  const headSha = headOut.trim();
  const statusOut = runGitText(realRoot, ["status", "--porcelain", "-z", "--untracked-files=all"]) ?? "";
  const dirtyPaths = parsePorcelainStatusZ(statusOut);
  const dirtyContractPaths = [...dirtyPaths]
    .filter((p) => !isExcludedSecretPath(p, input.stateDir) && scopeCoversFile(targetMember.contractPaths, p))
    .sort((a, b) => a.localeCompare(b));

  return {
    product: cap.product,
    targetSlug: targetMember.slug,
    contractPaths: targetMember.contractPaths,
    realRoot,
    headSha,
    dirtyPaths,
    dirtyContractPaths,
  };
}

function checkWorktreeDiskSafety(realRoot: string, relPath: string): { present: boolean; symlinkEscape: boolean } {
  const candidate = join(realRoot, relPath);
  try {
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      return { present: false, symlinkEscape: true };
    }
    const resolved = realpathSync(candidate);
    if (!isPathInsideRoot(resolved, realRoot)) {
      return { present: false, symlinkEscape: true };
    }
    return { present: true, symlinkEscape: false };
  } catch {
    return { present: false, symlinkEscape: false };
  }
}

export interface LinkedListFilesInput {
  stateDir: string;
  callerProjectSlug: string;
  callerSeat: string;
  project: string;
  pathPrefix?: string;
  limit?: number;
}

export interface LinkedListFileEntry {
  path: string;
  size: number;
  worktreePresent: boolean;
}

export interface LinkedListFilesResult {
  project: string;
  headSha: string;
  files: LinkedListFileEntry[];
  dirtyContractPaths: string[];
  worktreeExcludedPaths: string[];
  truncated: boolean;
}

export function linkedListFiles(input: LinkedListFilesInput): LinkedListFilesResult {
  const ctx = resolveLinkedTargetContext(input);
  let prefixFilter: string | undefined;
  if (input.pathPrefix !== undefined && input.pathPrefix.trim() !== "") {
    prefixFilter = validateLexicalRelativePath(input.pathPrefix, "invalid-contract-paths", "pathPrefix");
    if (isExcludedSecretPath(prefixFilter, input.stateDir)) {
      throw new FactoryError("secret-path-denied", `Refusing excluded secret pathPrefix "${prefixFilter}"`);
    }
  }

  const limitRaw = input.limit ?? LINKED_LIST_DEFAULT_LIMIT;
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1
    ? Math.min(limitRaw, LINKED_LIST_MAX_LIMIT)
    : LINKED_LIST_DEFAULT_LIMIT;

  const lsRaw = runGitText(ctx.realRoot, ["ls-tree", "-r", "--long", "-z", "HEAD"]) ?? "";
  const entries = lsRaw.split("\0").filter((entry) => entry !== "");

  const matched: LinkedListFileEntry[] = [];
  const worktreeExcludedPaths: string[] = [];

  for (const line of entries) {
    const tabIdx = line.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = line.slice(0, tabIdx).trim().split(/\s+/);
    const relPath = line.slice(tabIdx + 1);
    const mode = meta[0] ?? "";
    const type = meta[1] ?? "";
    const size = Number.parseInt(meta[3] ?? "0", 10);

    if (type !== "blob" || mode === "120000") continue;
    if (isExcludedSecretPath(relPath, input.stateDir)) continue;
    if (!scopeCoversFile(ctx.contractPaths, relPath)) continue;
    if (prefixFilter !== undefined && relPath !== prefixFilter && !relPath.startsWith(`${prefixFilter}/`)) {
      continue;
    }

    const disk = checkWorktreeDiskSafety(ctx.realRoot, relPath);
    if (!disk.present) worktreeExcludedPaths.push(relPath);
    matched.push({
      path: relPath,
      size: Number.isFinite(size) ? size : 0,
      worktreePresent: disk.present,
    });
  }

  matched.sort((a, b) => a.path.localeCompare(b.path));
  worktreeExcludedPaths.sort((a, b) => a.localeCompare(b));
  const truncated = matched.length > limit;
  return {
    project: ctx.targetSlug,
    headSha: ctx.headSha,
    files: truncated ? matched.slice(0, limit) : matched,
    dirtyContractPaths: ctx.dirtyContractPaths,
    worktreeExcludedPaths,
    truncated,
  };
}

export interface LinkedReadFileInput {
  stateDir: string;
  callerProjectSlug: string;
  callerSeat: string;
  project: string;
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface LinkedReadFileResult {
  project: string;
  path: string;
  headSha: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  content: string;
  truncated: boolean;
  dirtyInWorktree: boolean;
  worktreePresent: boolean;
}

export function linkedReadFile(input: LinkedReadFileInput): LinkedReadFileResult {
  const ctx = resolveLinkedTargetContext(input);
  const relPath = validateLexicalRelativePath(input.path, "contract-path-denied", "path");

  if (isExcludedSecretPath(relPath, input.stateDir)) {
    throw new FactoryError("secret-path-denied", `Refusing excluded secret path "${relPath}"`);
  }
  if (!scopeCoversFile(ctx.contractPaths, relPath)) {
    throw new FactoryError(
      "contract-path-denied",
      `Path "${relPath}" is outside declared contractPaths for member "${ctx.targetSlug}"`,
    );
  }

  const treeEntry = (runGitText(ctx.realRoot, ["ls-tree", "-z", "HEAD", "--", relPath]) ?? "")
    .split("\0")
    .filter((line) => line !== "")
    .find((line) => {
      const tabIdx = line.indexOf("\t");
      return tabIdx !== -1 && line.slice(tabIdx + 1) === relPath;
    });

  if (treeEntry === undefined) {
    const onDiskOrDirty = ctx.dirtyPaths.has(relPath) || existsSync(join(ctx.realRoot, relPath));
    if (onDiskOrDirty) {
      throw new FactoryError(
        "uncommitted-contract-path",
        `Path "${relPath}" in "${ctx.targetSlug}" is uncommitted or untracked and not present at landed HEAD ${ctx.headSha}`,
      );
    }
    throw new FactoryError(
      "contract-path-not-found",
      `Path "${relPath}" does not exist at HEAD ${ctx.headSha} in "${ctx.targetSlug}"`,
    );
  }

  const tabIdx = treeEntry.indexOf("\t");
  const meta = treeEntry.slice(0, tabIdx).trim().split(/\s+/);
  const mode = meta[0] ?? "";
  const type = meta[1] ?? "";
  if (mode === "120000") {
    throw new FactoryError(
      "symlink-refused",
      `Refusing symlink "${relPath}" in member "${ctx.targetSlug}"`,
    );
  }
  if (type !== "blob") {
    throw new FactoryError(
      "contract-path-not-found",
      `Path "${relPath}" in "${ctx.targetSlug}" is not a regular file`,
    );
  }

  const disk = checkWorktreeDiskSafety(ctx.realRoot, relPath);
  if (disk.symlinkEscape) {
    throw new FactoryError(
      "symlink-refused",
      `Refusing symlink escape on disk for "${relPath}" in member "${ctx.targetSlug}"`,
    );
  }

  const buf = runGitBuffer(ctx.realRoot, ["show", `HEAD:${relPath}`]);
  if (buf === null) {
    throw new FactoryError(
      "contract-path-not-found",
      `Could not read HEAD:${relPath} in "${ctx.targetSlug}"`,
    );
  }

  const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) {
      throw new FactoryError(
        "binary-file-refused",
        `Refusing binary file "${relPath}" in "${ctx.targetSlug}"`,
      );
    }
  }

  const text = buf.toString("utf8");
  const lines = text === "" ? [] : text.split("\n");
  const totalLines = lines.length;
  const startLine =
    input.startLine !== undefined && Number.isInteger(input.startLine) && input.startLine >= 1
      ? input.startLine
      : 1;
  if (totalLines === 0 || startLine > totalLines) {
    return {
      project: ctx.targetSlug,
      path: relPath,
      headSha: ctx.headSha,
      totalLines,
      startLine,
      endLine: Math.max(startLine - 1, 0),
      content: "",
      truncated: false,
      dirtyInWorktree: ctx.dirtyPaths.has(relPath),
      worktreePresent: disk.present,
    };
  }

  const requestedEnd =
    input.endLine !== undefined && Number.isInteger(input.endLine) && input.endLine >= startLine
      ? Math.min(input.endLine, totalLines)
      : totalLines;
  const maxEndByLines = Math.min(requestedEnd, startLine + LINKED_READ_MAX_LINES - 1, totalLines);

  const selectedLines: string[] = [];
  let byteCount = 0;
  let byteTruncated = false;

  for (let idx = startLine - 1; idx < maxEndByLines; idx += 1) {
    const line = lines[idx]!;
    const sepBytes = selectedLines.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (byteCount + sepBytes + lineBytes <= LINKED_READ_MAX_BYTES) {
      selectedLines.push(line);
      byteCount += sepBytes + lineBytes;
      continue;
    }
    if (selectedLines.length === 0) {
      const rawLineBuf = Buffer.from(line, "utf8");
      let cut = LINKED_READ_MAX_BYTES;
      while (cut > 0 && (rawLineBuf[cut]! & 0b1100_0000) === 0b1000_0000) cut -= 1;
      selectedLines.push(rawLineBuf.subarray(0, cut).toString("utf8"));
    }
    byteTruncated = true;
    break;
  }

  const effectiveEnd = startLine + selectedLines.length - 1;
  const lineTruncated = effectiveEnd < totalLines && (input.endLine === undefined || effectiveEnd < Math.min(input.endLine, totalLines));

  return {
    project: ctx.targetSlug,
    path: relPath,
    headSha: ctx.headSha,
    totalLines,
    startLine,
    endLine: effectiveEnd,
    content: selectedLines.join("\n"),
    truncated: byteTruncated || lineTruncated,
    dirtyInWorktree: ctx.dirtyPaths.has(relPath),
    worktreePresent: disk.present,
  };
}
