import { readSkillPackStore, mergeSkillPackStores } from './skill-packs.ts';
import { atomicJson } from './json-store.ts';
import { collectHelperMcpVault, hydrateHelperMcpVault } from "./helper-mcp-vault.ts";
import { ensureProviderSkillSymlinks } from "./companion-tools.ts";
import { FactoryError } from "./errors.ts";
import { LedgerAdmission } from "./history-admission.ts";
import { laneError, mergeLaneProfilesFiles, migrateLegacyZcodeLane, projectLanesPath, readLaneProfilesFile } from "./lanes.ts";
import type { LaneProfile, LaneProfilesFile } from "./lanes.ts";
import { normalizeContractPaths } from "./product-contracts.ts";
import {
  findProductByProject,
  isValidProductSlug,
  listProductRegistrations,
  productLanesPath,
  productRegistrationPath,
  productsDir,
  readProductRegistration,
  validateProductMemberDependencies,
  writeProductRegistration,
} from "./products.ts";
import type { ProductMember, ProductRegistration } from "./products.ts";
import {
  discoverProjects,
  ensureProjectRegistered,
  listProjectRegistrations,
  readProjectRegistration,
  resolveProject,
  writeProjectRegistration,
} from "./project.ts";
import { safeId } from "./safe-id.ts";
import {
  hydrateProjectSettingsFromVault,
  parseVaultProjectSettings,
  projectSettingsPath,
  readProjectSettings,
} from "./project-settings.ts";
import {
  SHARED_SECRET_FILES,
  STORE_DEFAULTS_FILE,
  VAULT_PRODUCTS_FILE,
  loadVaultConfig,
  nowIso,
  sharedSecretExists,
  vaultStateDir,
} from "./vault-config.ts";
import type {
  VaultProductEntry,
  VaultProductHydrationResult,
  VaultProductMemberEntry,
  VaultProductMemberIdentity,
  VaultProductsFile,
  VaultRuntimeEnv,
  VaultStoreDefaults,
} from "./vault-config.ts";
import { unsealVaultBuffer, resolveVaultPassphrase } from "./vault-envelope.ts";
import { expandImportPath } from "./vault-secrets.ts";
import { buildVaultPath } from "./vault-transport.ts";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdirSync, chmodSync, writeFileSync, readdirSync, existsSync, copyFileSync, lstatSync, realpathSync, statSync, renameSync, rmSync } from "node:fs";
import { join, basename, isAbsolute, resolve as resolvePath, dirname } from "node:path";
import {
  assertContainedDirectoryRoot,
  assertContainedNonSymlinkEntry,
  assertContainedProjectFile,
  assertContainedProjectWritableTarget,
  assertContainedRuntimeEntry,
  assertContainedRuntimeRoot,
  assertContainedStateWritableTarget,
  assertContainedSubpathEntry,
  assertSafeVaultPath,
  isPathStrictlyInside,
} from "./vault-containment.ts";

export { assertSafeVaultPath };

function writeAtomicRuntimeFile(target: string, data: Buffer | string, mode: number): void {
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { mode });
    chmodSync(temp, mode);
    renameSync(temp, target);
  } catch (err) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // best-effort temp cleanup
    }
    throw err;
  }
}

/** Hydrates `<paseoHome>/vault-runtime/` from a vault tree on disk (the sync-mode checkout). */
export function hydrateRuntimeFromTree(paseoHome: string, treeRoot: string, passphrase: string | undefined): string[] {
  const treeReal = assertContainedDirectoryRoot(treeRoot, "vault");
  if (treeReal === null) return [];
  const written: string[] = [];
  for (const rel of walkFiles(treeReal, isProjectDesignVaultPath)) {
    writeRuntimeFile(paseoHome, rel, unsealVaultBuffer(readFileSync(join(treeReal, rel)), passphrase));
    written.push(rel);
  }
  return written.sort();
}

/** Writes one unsealed vault file under `<paseoHome>/vault-runtime/` — `0o600` (+ `0o700` dirs) under `secrets/` and `store-defaults.json`, `0o400` read-only under `store-memory/`. */
export function writeRuntimeFile(paseoHome: string, vaultPath: string, data: Buffer): void {
  assertSafeVaultPath(vaultPath);
  if (isProjectDesignVaultPath(vaultPath)) throw new FactoryError('vault-project-design-excluded', 'Project designs belong in the Project repository');
  const runtimeRoot = join(paseoHome, "vault-runtime");
  const runtimeRootStat = lstatSync(runtimeRoot, { throwIfNoEntry: false });
  if (runtimeRootStat !== undefined) {
    if (runtimeRootStat.isSymbolicLink() || !runtimeRootStat.isDirectory()) {
      throw new FactoryError("vault-invalid-path", `refusing unsafe vault-runtime root for "${vaultPath}"`);
    }
  } else {
    mkdirSync(runtimeRoot, { recursive: true });
  }
  const runtimeRootReal = realpathSync(runtimeRoot);
  const segments = vaultPath.split("/");
  const isPrivateDir = segments[0] === "secrets" || segments[0] === "store-memory";
  let acc = runtimeRoot;
  let insidePrivate = false;
  for (const segment of segments.slice(0, -1)) {
    acc = join(acc, segment);
    insidePrivate = insidePrivate || isPrivateDir;
    const segStat = lstatSync(acc, { throwIfNoEntry: false });
    if (segStat !== undefined) {
      if (segStat.isSymbolicLink() || !segStat.isDirectory() || !isPathStrictlyInside(runtimeRootReal, realpathSync(acc))) {
        throw new FactoryError("vault-invalid-path", `refusing unsafe vault directory for "${vaultPath}"`);
      }
    } else {
      mkdirSync(acc, { recursive: true });
    }
    if (insidePrivate) chmodSync(acc, 0o700);
  }
  const target = join(runtimeRoot, vaultPath);
  const targetStat = lstatSync(target, { throwIfNoEntry: false });
  if (targetStat !== undefined && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
    throw new FactoryError("vault-invalid-path", `refusing unsafe target at "${vaultPath}"`);
  }
  const mode =
    segments[0] === "store-memory"
      ? 0o400
      : segments[0] === "secrets" || vaultPath === STORE_DEFAULTS_FILE || vaultPath === "env.json"
        ? 0o600
        : 0o644;
  writeAtomicRuntimeFile(target, data, mode);
}

/** A vault path is `/`-separated relative segments, none of them `.`/`..`/empty — archive traversal is refused, not written. */
export function isProjectDesignVaultPath(path: string): boolean {
  return path.split('/').some(segment => ['design', 'mockups', '.od-frames'].includes(segment)) || /(?:^|\/)(?:design-manifest|open-design-link)\.json$/.test(path);
}

const UNSAFE_VAULT_APP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function assertSafeVaultAppKey(appKey: string): void {
  const trimmed = appKey.trim();
  if (
    trimmed === "" ||
    appKey === "." ||
    appKey === ".." ||
    trimmed === "." ||
    trimmed === ".." ||
    appKey.includes("/") ||
    appKey.includes("\\") ||
    appKey.includes("\0") ||
    UNSAFE_VAULT_APP_KEYS.has(appKey) ||
    UNSAFE_VAULT_APP_KEYS.has(trimmed)
  ) {
    throw new FactoryError("vault-invalid-path", `refusing unsafe vault app key "${appKey}"`);
  }
  assertSafeVaultPath(`secrets/apps/${appKey}`);
}

/** Every file under `root` as `/`-separated relative paths (sorted), skipping any `.git` directory and `skip` matches. */
export function walkFiles(root: string, skip: (rel: string) => boolean): string[] {
  const found: string[] = [];
  const visit = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === ".git") continue;
        visit(join(dir, entry.name), childRel);
      } else if (entry.isFile()) {
        if (skip(childRel)) continue;
        found.push(childRel);
      }
    }
  };
  visit(root, "");
  return found.sort();
}

// ===== Stage C (ADR 0014 Decisions 4 & 5): canonical-key routing, the multi-node `Ledger` reconciler, worktree hygiene, `vault-runtime/env.json` =====

/** One `vault.manifest.json` entry — the legs a canonical app key can match a local checkout on. */
export interface VaultManifestEntry {
  /** The checkout directory's basename (e.g. `"patigame"`). */
  repoBasename?: string;
  /** The checkout's `remote.origin.url`, in any URL/SCP form. */
  gitRemote?: string;
  /** Matches the checkout's `.store-release/manifest.json` `bundleId`. */
  bundleId?: string;
  /** Matches the checkout's `.store-release/manifest.json` `packageName`. */
  packageName?: string;
}

/** The vault-root `vault.manifest.json` — `<canonicalAppKey>` → the legs it matches on. */
export type VaultManifest = Record<string, VaultManifestEntry>;

/** One canonical app key resolved against this host's local `Project`s. */
export interface ResolvedVaultApp {
  canonicalAppKey: string;
  /** The local checkout root, or null when no local `Project` matched this key. */
  projectRoot: string | null;
  /** The host-local `<basename>-<sha1(realpath(gitCommonDir)).slice(0,6)>` slug (`resolveProject`, `src/project.ts:65-66`), or null with the root. */
  projectSlug: string | null;
}

/**
 * Parses and validates `vault.manifest.json` text. The manifest is a plain
 * object of `<canonicalAppKey>` → `{ repoBasename?, gitRemote?, bundleId?,
 * packageName? }` (string legs only); anything else is refused with
 * `corrupted-vault-manifest`, never guessed at.
 */
export function parseVaultManifest(raw: string): VaultManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FactoryError("corrupted-vault-manifest", "vault.manifest.json is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new FactoryError("corrupted-vault-manifest", "vault.manifest.json must be an object of canonicalAppKey → matching legs");
  }
  const manifest: VaultManifest = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (UNSAFE_VAULT_APP_KEYS.has(key) || UNSAFE_VAULT_APP_KEYS.has(key.trim())) {
      throw new FactoryError("corrupted-vault-manifest", `vault.manifest.json entry "${key}" uses a reserved prototype key`);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new FactoryError("corrupted-vault-manifest", `vault.manifest.json entry "${key}" must be an object`);
    }
    const entry: VaultManifestEntry = {};
    for (const leg of ["repoBasename", "gitRemote", "bundleId", "packageName"] as const) {
      const field = Object.hasOwn(value, leg) ? (value as Record<string, unknown>)[leg] : undefined;
      if (field === undefined) continue;
      if (typeof field !== "string") {
        throw new FactoryError("corrupted-vault-manifest", `vault.manifest.json entry "${key}" field "${leg}" must be a string`);
      }
      entry[leg] = field;
    }
    manifest[key] = entry;
  }
  return manifest;
}

/** Reads `<root>/vault.manifest.json`; a missing file is an empty mapping (a vault with no routing). */
export function readVaultManifestAt(root: string): VaultManifest {
  const rootReal = assertContainedDirectoryRoot(root, root);
  if (rootReal === null) return {};
  const manifestReal = assertContainedNonSymlinkEntry(rootReal, join(rootReal, "vault.manifest.json"), "file", "vault.manifest.json");
  if (manifestReal === null) return {};
  try {
    return parseVaultManifest(readFileSync(manifestReal, "utf8"));
  } catch (err) {
    if (err instanceof FactoryError && (err.code === "corrupted-vault-manifest" || err.code === "vault-invalid-path")) {
      throw err;
    }
    return {}; // ENOENT and read damage degrade to no routing, never a crash
  }
}

/** Reads `<paseoHome>/vault-runtime/vault.manifest.json` after validating `vault-runtime` and `vault.manifest.json` containment. */
export function readContainedRuntimeVaultManifest(paseoHome: string): VaultManifest {
  const manifestReal = assertContainedRuntimeEntry(paseoHome, "vault.manifest.json", "file");
  if (manifestReal === null) return {};
  return parseVaultManifest(readFileSync(manifestReal, "utf8"));
}

/** Reads `vault-runtime/vault.manifest.json` if present (never falling back past symlinks/damage), else `vault/vault.manifest.json`. */
export function readPreferredVaultManifest(paseoHome: string): VaultManifest {
  const runtimeManifestReal = assertContainedRuntimeEntry(paseoHome, "vault.manifest.json", "file");
  if (runtimeManifestReal !== null) {
    return parseVaultManifest(readFileSync(runtimeManifestReal, "utf8"));
  }
  return readVaultManifestAt(join(paseoHome, "vault"));
}

/** The match legs of one local checkout, probed once per resolution run, with its resolved identity. */
export interface RootFacts {
  /** The toplevel `resolveProject` named. */
  root: string;
  /** The host-local `<project-slug>`. */
  slug: string;
  basename: string;
  originUrl: string | null;
  bundleId: string | null;
  packageName: string | null;
}

/**
 * Resolves every `vault.manifest.json` canonical key against this host's
 * local `Project`s (spec §Implementation Decisions 2): candidate roots come
 * from the factory registry (`listProjectRegistrations`), `discoverProjects`
 * (which folds `<paseoHome>/projects/projects.json`), and Release Lab's own
 * `<paseoHome>/release-lab/projects.json` (read as data — no cross-repo
 * import); each key matches a root by basename, `remote.origin.url`, or
 * `.store-release/manifest.json` bundleId/packageName, and resolves through
 * `resolveProject` to the host-local `<project-slug>` — the exact hash that
 * differs when two machines check the same repo out at different paths.
 * Keys with no local match resolve `null`/`null`; output is canonical-key
 * order, first matching root (sorted) per key — deterministic everywhere.
 */
export function collectCandidateProjectRoots(paseoHome: string): string[] {
  const stateDir = vaultStateDir(paseoHome);
  const candidateRoots = new Set<string>();
  for (const registration of listProjectRegistrations(stateDir)) candidateRoots.add(registration.root);
  for (const discovered of discoverProjects(stateDir, [], paseoHome)) {
    if (discovered.root !== null) candidateRoots.add(discovered.root);
  }
  for (const root of readReleaseLabProjectRoots(paseoHome)) candidateRoots.add(root);
  return [...candidateRoots].sort();
}

export function inspectProjectRootFacts(root: string): RootFacts | null {
  if (root.trim() === "") return null;
  const resolved = resolveProject(root);
  if (!resolved.ok) return null;
  const storeManifestPath = join(resolved.root, ".store-release", "manifest.json");
  const storeManifest = assertContainedProjectFile(resolved.root, storeManifestPath, ".store-release/manifest.json")
    ? readJsonFile(storeManifestPath)
    : null;
  return {
    root: resolved.root,
    slug: resolved.slug,
    basename: basename(resolved.root),
    originUrl: gitProbe(resolved.root, ["config", "--get", "remote.origin.url"]),
    bundleId: jsonStringField(storeManifest, "bundleId") ?? nestedJsonStringField(storeManifest, ["ios", "bundleId"]),
    packageName: jsonStringField(storeManifest, "packageName") ?? nestedJsonStringField(storeManifest, ["android", "packageName"]),
  };
}

export function resolveVaultApps(paseoHome: string, manifest: VaultManifest): ResolvedVaultApp[] {
  const candidateRoots = collectCandidateProjectRoots(paseoHome);

  // resolveProject per distinct root, once — it is the slug's single source
  const factsByRoot = new Map<string, RootFacts | null>();
  const factsOf = (root: string): RootFacts | null => {
    const cached = factsByRoot.get(root);
    if (cached !== undefined) return cached;
    const facts = inspectProjectRootFacts(root);
    factsByRoot.set(root, facts);
    return facts;
  };

  const out: ResolvedVaultApp[] = [];
  for (const canonicalAppKey of Object.keys(manifest).sort()) {
    const entry = Object.hasOwn(manifest, canonicalAppKey) ? manifest[canonicalAppKey] : undefined;
    if (entry === undefined) continue;
    let matched: RootFacts | null = null;
    for (const root of candidateRoots) {
      const facts = factsOf(root);
      if (facts !== null && entryMatches(entry, facts)) {
        matched = facts;
        break;
      }
    }
    out.push(
      matched === null
        ? { canonicalAppKey, projectRoot: null, projectSlug: null }
        : { canonicalAppKey, projectRoot: matched.root, projectSlug: matched.slug },
    );
  }
  return out;
}

/** Finds the first canonical app key in `manifest` matching `facts`, or null. */
export function matchManifestAppKey(manifest: VaultManifest, facts: RootFacts): string | null {
  for (const key of Object.keys(manifest).sort()) {
    const entry = Object.hasOwn(manifest, key) ? manifest[key] : undefined;
    if (entry !== undefined && entryMatches(entry, facts)) return key;
  }
  return null;
}

/** Whether any of the entry's declared legs matches the checkout's facts. */
export function entryMatches(entry: VaultManifestEntry, facts: RootFacts): boolean {
  if (entry.repoBasename !== undefined && entry.repoBasename === facts.basename) return true;
  if (entry.gitRemote !== undefined && facts.originUrl !== null && gitRemotesMatch(entry.gitRemote, facts.originUrl)) return true;
  if (entry.bundleId !== undefined && entry.bundleId === facts.bundleId) return true;
  if (entry.packageName !== undefined && entry.packageName === facts.packageName) return true;
  return false;
}

/**
 * Two remote URLs are the same repository when their normalized forms are
 * equal, or one is a host-qualified form of the other (`https://github.com/
 * daymanondev/patigame.git`, `git@github.com:daymanondev/patigame`, and the
 * bare `daymanondev/patigame` slug all normalize to the same routing fact).
 */
export function gitRemotesMatch(a: string, b: string): boolean {
  const left = normalizeGitRemote(a);
  const right = normalizeGitRemote(b);
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

/** Strips scheme, user, scp colon, and `.git` — the path identity of a remote URL, lowercased. */
export function normalizeGitRemote(url: string): string {
  let u = url.trim();
  if (u.endsWith(".git")) u = u.slice(0, -".git".length);
  const scp = u.match(/^[^@/]+@([^:/]+):(.+)$/);
  if (scp !== null) u = `${scp[1]}/${scp[2]}`;
  const scheme = u.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(.+)$/);
  if (scheme !== null) u = scheme[1]!;
  u = u.replace(/^[^@/]+@/, "");
  return u.toLowerCase();
}

/** Release Lab's added-projects registry (`<paseoHome>/release-lab/projects.json`) — read as data, never written. */
export function readReleaseLabProjectRoots(paseoHome: string): string[] {
  const parsed = readJsonFile(join(paseoHome, "release-lab", "projects.json"));
  const roots: string[] = [];
  for (const entry of arrayField(parsed, "projects")) {
    const root = jsonStringField(entry, "root");
    if (root !== null && root.trim() !== "") roots.push(root);
  }
  return roots;
}

/** One git fact about a checkout, or null — a missing answer is never a guess. */
export function gitProbe(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: buildVaultPath(process.env.PATH), GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch {
    return null;
  }
}

/** Reads a JSON file as an object, or null when absent/damaged — a routing input, not an authority. */
export function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A string field of a JSON object, or null. */
export function jsonStringField(record: Record<string, unknown> | null, field: string): string | null {
  const value = record !== null && Object.hasOwn(record, field) ? record[field] : undefined;
  return typeof value === "string" && value !== "" ? value : null;
}

/** An array field of a JSON object as objects, or empty — malformed entries are skipped, never fatal. */
export function arrayField(record: Record<string, unknown> | null, field: string): Array<Record<string, unknown>> {
  const value = record !== null && Object.hasOwn(record, field) ? record[field] : undefined;
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry));
}

/** A nested two-key string field (`project_info.project_id`), or null. */
export function nestedJsonStringField(record: Record<string, unknown> | null, path: readonly [string, string]): string | null {
  if (record === null || !Object.hasOwn(record, path[0])) return null;
  const inner = record[path[0]];
  if (typeof inner !== "object" || inner === null || Array.isArray(inner)) return null;
  return jsonStringField(inner as Record<string, unknown>, path[1]);
}

/**
 * Registers materialized per-app paths in `<gitCommonDir>/info/exclude` AND
 * `<projectRoot>/.worktreeinclude` (spec §Implementation Decisions 3): the
 * exclude keeps `git status --porcelain` and `checkCleanAt` clean over the
 * hydrated checkout, the include makes `prepareTaskWorktree` carry the files
 * into every Task worktree — secrets ride attempts without ever being
 * committed to the open-source app repository. Idempotent — one line per
 * path however often hydration re-runs. A root git cannot answer for is
 * refused (`vault-project-not-git`), never guessed at.
 */
export function ensureLocalGitExcludeAndWorktreeInclude(projectRoot: string, relPaths: readonly string[]): void {
  if (relPaths.length === 0) return;
  const commonDirRaw = gitProbe(projectRoot, ["rev-parse", "--git-common-dir"]);
  if (commonDirRaw === null || commonDirRaw === "") {
    throw new FactoryError("vault-project-not-git", `${projectRoot} does not resolve to a git checkout — vault hygiene has nothing to register against`);
  }
  const gitCommonDir = isAbsolute(commonDirRaw) ? commonDirRaw : resolvePath(projectRoot, commonDirRaw);
  const excludePath = assertContainedStateWritableTarget(gitCommonDir, "info/exclude", ".git/info/exclude");
  const worktreeIncludePath = assertContainedProjectWritableTarget(projectRoot, ".worktreeinclude", ".worktreeinclude");
  // `.worktreeinclude` itself is machine-local (it names local secret paths), so
  // it hides in the exclude alongside the files it lists — otherwise the tree
  // dirties on the very file that keeps it clean.
  appendUniqueLines(excludePath, [...relPaths, ".worktreeinclude"]);
  appendUniqueLines(worktreeIncludePath, relPaths);
}

/** Appends the lines a file does not already carry — one line per path, trailing newline kept honest. */
export function appendUniqueLines(path: string, lines: readonly string[]): void {
  let existing: string;
  try {
    existing = readFileSync(path, "utf8");
  } catch {
    existing = "";
  }
  const present = new Set(existing.split("\n").map((line) => line.trim()).filter((line) => line !== ""));
  const missing = lines.filter((line) => !present.has(line.trim()));
  if (missing.length === 0) return;
  const base = existing === "" ? "" : existing.endsWith("\n") ? existing : `${existing}\n`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${base}${missing.join("\n")}\n`);
}

/**
 * The per-app vault files and the checkout-relative spots they materialize
 * into (spec §Implementation Decisions 3; ADR 0014 Decision 5) — every path
 * this list owns is a path `ensureLocalGitExcludeAndWorktreeInclude` must
 * see registered.
 */
export const APP_FILE_TARGETS: ReadonlyArray<{ vaultFile: string; projectRel: string }> = [
  { vaultFile: "release.keystore", projectRel: "android/app/release.keystore" },
  { vaultFile: "signing.json", projectRel: "android/keystore.properties" },
  { vaultFile: "google-services.json", projectRel: "android/app/google-services.json" },
  { vaultFile: "GoogleService-Info.plist", projectRel: "ios/GoogleService-Info.plist" },
  { vaultFile: ".env.local", projectRel: ".env.local" },
];

/** Materializes one canonical app's per-app files from `vault-runtime` into its resolved local checkout (`0o600`). */
export function materializeVaultAppFiles(paseoHome: string, canonicalAppKey: string, projectRoot: string): string[] {
  assertSafeVaultAppKey(canonicalAppKey);
  const appSecretsReal = assertContainedRuntimeEntry(paseoHome, `secrets/apps/${canonicalAppKey}`, "dir");
  if (appSecretsReal === null) return [];

  const stagedWrites: Array<{ projectRel: string; destPath: string; data: Buffer }> = [];
  for (const target of APP_FILE_TARGETS) {
    const sourceReal = assertContainedNonSymlinkEntry(
      appSecretsReal,
      join(appSecretsReal, target.vaultFile),
      "file",
      `secrets/apps/${canonicalAppKey}/${target.vaultFile}`,
    );
    if (sourceReal === null) continue;
    let data: Buffer;
    if (target.vaultFile === "signing.json") {
      const rendered = renderKeystoreProperties(readJsonFile(sourceReal));
      if (rendered === null) continue; // a damaged signing.json skips its file, never fails the hydration
      data = Buffer.from(rendered, "utf8");
    } else {
      data = readFileSync(sourceReal);
    }
    const destPath = assertContainedProjectWritableTarget(projectRoot, target.projectRel, target.projectRel);
    stagedWrites.push({ projectRel: target.projectRel, destPath, data });
  }

  const written: string[] = [];
  for (const entry of stagedWrites) {
    mkdirSync(dirname(entry.destPath), { recursive: true });
    writeAtomicRuntimeFile(entry.destPath, entry.data, 0o600);
    written.push(entry.projectRel);
  }
  return written;
}

/** Materializes only the matched (or explicit) app's per-app files into a single git checkout (`facts.root`) without touching unrelated clones. */
export function materializeProjectVaultFiles(paseoHome: string, projectDir: string, appKey?: string): string[] {
  if (projectDir.trim() === "") {
    throw new FactoryError("vault-project-not-git", `${projectDir} does not resolve to a git checkout`);
  }
  const facts = inspectProjectRootFacts(projectDir);
  if (facts === null) {
    throw new FactoryError("vault-project-not-git", `${projectDir} does not resolve to a git checkout`);
  }
  let canonicalAppKey: string | null = null;
  if (appKey !== undefined) {
    const trimmed = appKey.trim();
    assertSafeVaultAppKey(trimmed === "" ? appKey : trimmed);
    readContainedRuntimeVaultManifest(paseoHome);
    canonicalAppKey = trimmed;
  } else {
    const manifest = readContainedRuntimeVaultManifest(paseoHome);
    canonicalAppKey = matchManifestAppKey(manifest, facts);
    if (canonicalAppKey === null) return [];
    assertSafeVaultAppKey(canonicalAppKey);
  }
  const written = materializeVaultAppFiles(paseoHome, canonicalAppKey, facts.root);
  if (written.length > 0) {
    ensureLocalGitExcludeAndWorktreeInclude(facts.root, written);
  }
  return written;
}

/** `signing.json` (string settings) rendered as `android/keystore.properties` lines, keys sorted; null when nothing renders. */
export function renderKeystoreProperties(signing: Record<string, unknown> | null): string | null {
  if (signing === null) return null;
  const lines = Object.keys(signing)
    .filter((key) => typeof signing[key] === "string")
    .sort()
    .map((key) => `${key}=${signing[key] as string}`);
  return lines.length > 0 ? `${lines.join("\n")}\n` : null;
}

/**
 * Collects local state and config files from `<paseoHome>` into `<paseoHome>/vault-runtime/`
 * before staging into `<paseoHome>/vault`:
 * - `<stateDir>/lanes.json` -> `config/lanes.json`
 * - `<stateDir>/profiles.json` -> `config/profiles.json` (key-level MERGE with any existing
 *   runtime copy via `mergeLaneProfilesFiles`, so profiles authored on different machines
 *   combine rather than overwrite — v0.0.38, ADR 0026 §4)
 * - `<stateDir>/eye.json` -> `secrets/shared/eye.json` (when not already present in `vault-runtime`)
 * - For every registered local `Project` with `.store-release/manifest.json`, copies it into
 *   `config/apps/<canonicalAppKey>/store-manifest.json` and updates `vault.manifest.json`.
 * - For every registered local `Project` with a per-Project `<projectStateDir>/lanes.json`
 *   override, stages it into `config/apps/<canonicalAppKey>/lanes.json` and updates the
 *   manifest's routing legs (v0.0.38, ADR 0026 §4) — the canonical key routes the override
 *   back to the same repository on another machine, whose local slug differs.
 */
export function resolveVaultUserHome(paseoHome: string, explicitUserHome?: string): string {
  if (explicitUserHome !== undefined && explicitUserHome.trim() !== "") {
    return resolvePath(explicitUserHome);
  }
  const resolved = resolvePath(paseoHome);
  if (basename(resolved).startsWith(".paseo")) {
    return dirname(resolved);
  }
  return resolved;
}

/**
 * Collects pure-Markdown host skills from `<userHome>/.agents/skills/<skillName>/...`
 * (skipping `impeccable*` which carries OS/CPU binaries, `.git`, `node_modules`, and files > 512 KB)
 * into `<paseoHome>/vault-runtime/config/skills/<skillName>/...` and records
 * `config/companion-tools.json` (ADR 0036 §3).
 */
export function collectVaultSkillsIntoRuntime(paseoHome: string, explicitUserHome?: string): string[] {
  const userHome = resolveVaultUserHome(paseoHome, explicitUserHome);
  const agentsSkillsDir = join(userHome, ".agents", "skills");
  if (!existsSync(agentsSkillsDir)) return [];

  const collectedSkills: string[] = [];
  const visitSkillTree = (
    dirReal: string,
    skillName: string,
    relDir: string,
    skillRealRoot: string,
    visitedDirs: Set<string>,
  ): void => {
    let entries;
    try {
      entries = readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".DS_Store" || entry.name === "__pycache__" || entry.name === ".venv") {
        continue;
      }
      const fullPath = join(dirReal, entry.name);
      const childRel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      const entryLabel = `.agents/skills/${skillName}/${childRel}`;
      const entryLstat = lstatSync(fullPath, { throwIfNoEntry: false });
      if (entryLstat === undefined) continue;

      let entryReal: string;
      try {
        entryReal = realpathSync(fullPath);
      } catch {
        throw new FactoryError(
          "vault-invalid-path",
          `refusing unresolvable symlink at "${entryLabel}" (root: ${skillRealRoot})`,
        );
      }
      if (!isPathStrictlyInside(skillRealRoot, entryReal)) {
        throw new FactoryError(
          "vault-invalid-path",
          `refusing escaping symlink at "${entryLabel}" (root: ${skillRealRoot})`,
        );
      }
      let st;
      try {
        st = statSync(entryReal);
      } catch {
        throw new FactoryError(
          "vault-invalid-path",
          `refusing unreadable entry at "${entryLabel}" (root: ${skillRealRoot})`,
        );
      }
      if (st.isDirectory()) {
        if (visitedDirs.has(entryReal)) {
          throw new FactoryError(
            "vault-invalid-path",
            `refusing cyclic symlink at "${entryLabel}" (root: ${skillRealRoot})`,
          );
        }
        const nextVisited = new Set(visitedDirs);
        nextVisited.add(entryReal);
        visitSkillTree(entryReal, skillName, childRel, skillRealRoot, nextVisited);
      } else if (st.isFile() && st.size <= 512 * 1024) {
        writeRuntimeFile(paseoHome, `config/skills/${skillName}/${childRel}`, readFileSync(entryReal));
      }
    }
  };

  let skillEntries: string[] = [];
  try {
    skillEntries = readdirSync(agentsSkillsDir).sort();
  } catch {
    return [];
  }
  for (const name of skillEntries) {
    if (name.startsWith(".") || /^impeccable/i.test(name)) continue;
    const skillDir = join(agentsSkillsDir, name);
    const skillLabel = `.agents/skills/${name}`;
    const topLstat = lstatSync(skillDir, { throwIfNoEntry: false });
    if (topLstat === undefined) continue;

    let skillRealRoot: string;
    if (topLstat.isSymbolicLink()) {
      try {
        skillRealRoot = realpathSync(skillDir);
      } catch {
        throw new FactoryError(
          "vault-invalid-path",
          `refusing broken symlink at "${skillLabel}" (root: ${userHome})`,
        );
      }
      let targetSt;
      try {
        targetSt = statSync(skillRealRoot);
      } catch {
        throw new FactoryError(
          "vault-invalid-path",
          `refusing unreadable symlink target at "${skillLabel}" (root: ${userHome})`,
        );
      }
      if (!targetSt.isDirectory()) {
        throw new FactoryError(
          "vault-invalid-path",
          `refusing non-directory symlink at "${skillLabel}" (root: ${userHome})`,
        );
      }
    } else {
      if (!topLstat.isDirectory()) continue;
      try {
        skillRealRoot = realpathSync(skillDir);
      } catch {
        throw new FactoryError(
          "vault-invalid-path",
          `refusing unresolvable directory at "${skillLabel}" (root: ${userHome})`,
        );
      }
    }

    if (lstatSync(join(skillRealRoot, "SKILL.md"), { throwIfNoEntry: false }) === undefined) continue;
    visitSkillTree(skillRealRoot, name, "", skillRealRoot, new Set([skillRealRoot]));
    collectedSkills.push(name);
  }

  if (collectedSkills.length > 0) {
    const lockPath = join(userHome, ".agents", ".skill-lock.json");
    if (existsSync(lockPath)) {
      writeRuntimeFile(paseoHome, "config/skill-lock.json", readFileSync(lockPath));
    }
    const companionManifest = {
      schemaVersion: 1,
      skills: collectedSkills,
    };
    writeRuntimeFile(
      paseoHome,
      "config/companion-tools.json",
      Buffer.from(`${JSON.stringify(companionManifest, null, 2)}\n`, "utf8"),
    );
  }
  return collectedSkills;
}

/**
 * Materializes `<paseoHome>/vault-runtime/config/skills/<skillName>/...` into
 * `<userHome>/.agents/skills/<skillName>/...` and reconciles provider skill
 * symlinks (`~/.pi/agent/skills`, `~/.claude/skills`, `~/.gemini/config/skills`) (ADR 0036 §2–§3).
 */
export function materializeVaultSkillsFromRuntime(
  paseoHome: string,
  overwriteConfigs = false,
  explicitUserHome?: string,
): string[] {
  const userHome = resolveVaultUserHome(paseoHome, explicitUserHome);
  if (assertContainedRuntimeRoot(paseoHome) === null) return [];
  const runtimeLockReal = assertContainedRuntimeEntry(paseoHome, "config/skill-lock.json", "file");
  const runtimeSkillsReal = assertContainedRuntimeEntry(paseoHome, "config/skills", "dir");

  const lockCopy: { src: string; dest: string } | null =
    runtimeLockReal !== null
      ? (() => {
          const destLockPath = assertContainedStateWritableTarget(
            userHome,
            ".agents/.skill-lock.json",
            ".agents/.skill-lock.json",
            { rootLabel: userHome },
          );
          return overwriteConfigs || !existsSync(destLockPath) ? { src: runtimeLockReal, dest: destLockPath } : null;
        })()
      : null;

  const materializedSkills: string[] = [];
  const skillCopies: Array<{ src: string; dest: string }> = [];
  if (runtimeSkillsReal !== null) {
    // Validate ancestor directories <userHome>/.agents and <userHome>/.agents/skills strictly
    // before inspecting per-skill entries (which may preserve valid Owner-installed skill symlinks).
    assertContainedStateWritableTarget(userHome, ".agents/skills", ".agents/skills", {
      expectedKind: "dir",
      rootLabel: userHome,
    });

    const collectContainedSkillFiles = (
      parentReal: string,
      skillName: string,
      relDir: string,
      collectDestinationWrites: boolean,
    ): void => {
      for (const entry of readdirSync(parentReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const childRel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
        const label = `config/skills/${skillName}/${childRel}`;
        const fullPath = join(parentReal, entry.name);
        const st = lstatSync(fullPath, { throwIfNoEntry: false });
        if (st === undefined) continue;
        if (st.isSymbolicLink()) {
          throw new FactoryError("vault-invalid-path", `refusing symlink at "${label}" (root: vault-runtime)`);
        }
        if (st.isDirectory()) {
          if (entry.name === ".git") continue;
          const dirReal = assertContainedNonSymlinkEntry(parentReal, fullPath, "dir", label, "vault-runtime");
          if (dirReal !== null) collectContainedSkillFiles(dirReal, skillName, childRel, collectDestinationWrites);
        } else if (st.isFile()) {
          const fileReal = assertContainedNonSymlinkEntry(parentReal, fullPath, "file", label, "vault-runtime");
          if (fileReal === null) continue;
          if (!collectDestinationWrites) continue;
          const destPath = assertContainedStateWritableTarget(
            userHome,
            `.agents/skills/${skillName}/${childRel}`,
            `.agents/skills/${skillName}/${childRel}`,
            { rootLabel: userHome },
          );
          if (overwriteConfigs || !existsSync(destPath)) {
            skillCopies.push({ src: fileReal, dest: destPath });
          }
        } else {
          throw new FactoryError("vault-invalid-path", `refusing non-regular entry at "${label}" (root: vault-runtime)`);
        }
      }
    };

    const skillNames = readdirSync(runtimeSkillsReal).sort();
    for (const skillName of skillNames) {
      if (skillName.startsWith(".") || /^impeccable/i.test(skillName)) continue;
      const srcSkillReal = assertContainedNonSymlinkEntry(
        runtimeSkillsReal,
        join(runtimeSkillsReal, skillName),
        "dir",
        `config/skills/${skillName}`,
        "vault-runtime",
      );
      if (srcSkillReal === null) continue;

      const destSkillDir = join(userHome, ".agents", "skills", skillName);
      const destSkillLabel = `.agents/skills/${skillName}`;
      const destSkillStat = lstatSync(destSkillDir, { throwIfNoEntry: false });
      let preserveLinkedSkill = false;
      if (destSkillStat !== undefined && destSkillStat.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = realpathSync(destSkillDir);
        } catch {
          throw new FactoryError(
            "vault-invalid-path",
            `refusing broken symlink at "${destSkillLabel}" (root: ${userHome})`,
          );
        }
        let targetStat;
        try {
          targetStat = statSync(targetReal);
        } catch {
          throw new FactoryError(
            "vault-invalid-path",
            `refusing unreadable symlink target at "${destSkillLabel}" (root: ${userHome})`,
          );
        }
        if (!targetStat.isDirectory()) {
          throw new FactoryError(
            "vault-invalid-path",
            `refusing non-directory symlink at "${destSkillLabel}" (root: ${userHome})`,
          );
        }
        preserveLinkedSkill = true;
      }

      // Always strictly validate vault-runtime skill tree, but never overwrite into a valid Owner-linked skill symlink.
      collectContainedSkillFiles(srcSkillReal, skillName, "", !preserveLinkedSkill);
      materializedSkills.push(skillName);
    }
  }

  if (lockCopy !== null) {
    mkdirSync(dirname(lockCopy.dest), { recursive: true });
    copyFileSync(lockCopy.src, lockCopy.dest);
  }
  for (const { src, dest } of skillCopies) {
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
  }
  if (materializedSkills.length > 0) {
    ensureProviderSkillSymlinks(userHome);
  }
  return materializedSkills;
}

export function collectLocalStateIntoRuntime(paseoHome: string, options?: { userHome?: string }): void {
  assertContainedRuntimeRoot(paseoHome);
  const manifest = readPreferredVaultManifest(paseoHome);
  const stateDir = vaultStateDir(paseoHome);
  collectHelperMcpVault({ stateDir, userHome: resolveVaultUserHome(paseoHome, options?.userHome) }, join(paseoHome, "vault-runtime"));
  collectVaultSkillsIntoRuntime(paseoHome, options?.userHome);
  const configSources: ReadonlyArray<{ src: string; vaultRel: string }> = [
    { src: join(stateDir, "lanes.json"), vaultRel: "config/lanes.json" },
  ];
  for (const { src, vaultRel } of configSources) {
    if (existsSync(src)) {
      writeRuntimeFile(paseoHome, vaultRel, readFileSync(src));
    }
  }

  // Lane profiles merge key-level by `updatedAt`/`deletedAt` (v0.0.38, ADR
  // 0026 §4): the runtime copy may hold profiles another machine authored,
  // so the fresh local side merges INTO it — the local edit wins ties. A
  // damaged runtime cache rebuilds from the local side; a damaged LOCAL
  // profiles.json is a named refusal (the readLaneProfilesFile law).
  const localProfilesPath = join(stateDir, "profiles.json");
  if (existsSync(localProfilesPath)) {
    const local = readLaneProfilesFile(stateDir);
    const runtimeProfilesReal = assertContainedRuntimeEntry(paseoHome, "config/profiles.json", "file");
    const existing = (runtimeProfilesReal !== null ? readLaneProfilesCacheOrNull(runtimeProfilesReal) : null) ?? { profiles: {} };
    const merged = mergeLaneProfilesFiles(existing, local, { preferRemote: true });
    writeRuntimeFile(paseoHome, "config/profiles.json", Buffer.from(`${JSON.stringify(merged, null, 2)}\n`, "utf8"));
  }

  if (existsSync(join(stateDir, 'skill-packs.json'))) {
    const local = readSkillPackStore(stateDir);
    const runtimeSkillPacksReal = assertContainedRuntimeEntry(paseoHome, "config/skill-packs.json", "file");
    let existing = { packs: {} };
    if (runtimeSkillPacksReal !== null) {
      try { existing = readSkillPackStore(dirname(runtimeSkillPacksReal)); } catch { /* rebuild damaged cache from durable local state */ }
    }
    const merged = mergeSkillPackStores(existing, local, true);
    writeRuntimeFile(paseoHome, 'config/skill-packs.json', Buffer.from(JSON.stringify(merged, null, 2) + '\n'));
  }

  const hasContainedSharedSecret = (name: string): boolean =>
    assertContainedRuntimeEntry(paseoHome, `secrets/${name}`, "file") !== null ||
    assertContainedRuntimeEntry(paseoHome, `secrets/shared/${name}`, "file") !== null;

  const localEye = join(stateDir, "eye.json");
  if (existsSync(localEye) && !hasContainedSharedSecret(SHARED_SECRET_FILES.eyeConfig)) {
    writeRuntimeFile(paseoHome, `secrets/shared/${SHARED_SECRET_FILES.eyeConfig}`, readFileSync(localEye));
  }

  const localStoreDefaults = join(stateDir, STORE_DEFAULTS_FILE);
  const runtimeDefaultsReal = assertContainedRuntimeEntry(paseoHome, STORE_DEFAULTS_FILE, "file");
  if (existsSync(localStoreDefaults) && runtimeDefaultsReal === null) {
    const parsedDefaults = parseStoreDefaults(readFileSync(localStoreDefaults, "utf8"), localStoreDefaults);
    writeRuntimeFile(paseoHome, STORE_DEFAULTS_FILE, Buffer.from(`${JSON.stringify(parsedDefaults, null, 2)}\n`, "utf8"));
  } else if (runtimeDefaultsReal !== null) {
    chmodSync(runtimeDefaultsReal, 0o600);
  }

  const localStoreMemoryDir = join(stateDir, STORE_MEMORY_DIR);
  const localLessonsPath = join(localStoreMemoryDir, "lessons.md");
  const runtimeLessonsReal = assertContainedRuntimeEntry(paseoHome, `${STORE_MEMORY_DIR}/lessons.md`, "file");
  if (existsSync(localLessonsPath) && runtimeLessonsReal === null) {
    const lessonsText = readFileSync(localLessonsPath, "utf8");
    assertStoreLessonsWithinLimit(lessonsText, localLessonsPath);
    writeRuntimeFile(paseoHome, `${STORE_MEMORY_DIR}/lessons.md`, Buffer.from(lessonsText, "utf8"));
  } else if (runtimeLessonsReal !== null) {
    assertStoreLessonsWithinLimit(readFileSync(runtimeLessonsReal, "utf8"), storeLessonsPath(paseoHome));
    chmodSync(runtimeLessonsReal, 0o400);
  }
  assertContainedRuntimeEntry(paseoHome, `${STORE_MEMORY_DIR}/apps`, "dir");
  const localAppsMemoryDir = join(localStoreMemoryDir, "apps");
  if (existsSync(localAppsMemoryDir)) {
    for (const file of walkFiles(localAppsMemoryDir, () => false)) {
      const vaultRel = `${STORE_MEMORY_DIR}/apps/${file}`;
      if (assertContainedRuntimeEntry(paseoHome, vaultRel, "file") === null) {
        writeRuntimeFile(paseoHome, vaultRel, readFileSync(join(localAppsMemoryDir, file)));
      }
    }
  }
  const runtimeAppsMemoryReal = assertContainedRuntimeEntry(paseoHome, `${STORE_MEMORY_DIR}/apps`, "dir");
  if (runtimeAppsMemoryReal !== null) {
    const chmodContainedAppMemoryTree = (dirReal: string, relPrefix: string): void => {
      for (const entry of readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
        const label = `${STORE_MEMORY_DIR}/apps/${rel}`;
        const full = join(dirReal, entry.name);
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (st === undefined) continue;
        if (st.isSymbolicLink()) {
          throw new FactoryError("vault-invalid-path", `refusing symlink at "${label}"`);
        }
        if (st.isDirectory()) {
          const subReal = assertContainedNonSymlinkEntry(dirReal, full, "dir", label);
          if (subReal !== null) chmodContainedAppMemoryTree(subReal, rel);
        } else if (st.isFile()) {
          const fileReal = assertContainedNonSymlinkEntry(dirReal, full, "file", label);
          if (fileReal !== null) chmodSync(fileReal, 0o400);
        } else {
          throw new FactoryError("vault-invalid-path", `refusing non-regular entry at "${label}"`);
        }
      }
    };
    chmodContainedAppMemoryTree(runtimeAppsMemoryReal, "");
  }

  const config = loadVaultConfig(paseoHome);
  const passphrase = resolveVaultPassphrase(config?.passphrase);
  const envAscPath = process.env.ASC_KEY_PATH?.trim();
  if (envAscPath && !hasContainedSharedSecret(SHARED_SECRET_FILES.ascKey)) {
    const expanded = expandImportPath(envAscPath);
    if (existsSync(expanded)) {
      writeRuntimeFile(paseoHome, `secrets/shared/${SHARED_SECRET_FILES.ascKey}`, unsealVaultBuffer(readFileSync(expanded), passphrase));
    }
  }
  const envGplayPath = process.env.GPLAY_KEY_PATH?.trim();
  if (envGplayPath && !hasContainedSharedSecret(SHARED_SECRET_FILES.gplayServiceAccount)) {
    const expanded = expandImportPath(envGplayPath);
    if (existsSync(expanded)) {
      writeRuntimeFile(paseoHome, `secrets/shared/${SHARED_SECRET_FILES.gplayServiceAccount}`, unsealVaultBuffer(readFileSync(expanded), passphrase));
    }
  }

  let manifestUpdated = false;
  const seenRoots = new Set<string>();

  const stateProjectsDir = join(stateDir, "projects");
  const stateProjectsReal = existsSync(stateDir)
    ? assertContainedNonSymlinkEntry(realpathSync(stateDir), stateProjectsDir, "dir", "projects")
    : null;

  for (const candidateRoot of collectCandidateProjectRoots(paseoHome)) {
    const facts = inspectProjectRootFacts(candidateRoot);
    if (facts === null || seenRoots.has(facts.root)) continue;
    seenRoots.add(facts.root);
    const storeManifestPath = join(facts.root, ".store-release", "manifest.json");
    const hasStoreManifest = assertContainedProjectFile(facts.root, storeManifestPath, ".store-release/manifest.json");
    // The per-Project lanes.json override rides the same per-app routing as
    // store manifests (v0.0.38, ADR 0026 §4): keyed by canonical app key so
    // another machine's DIFFERENT local slug still finds its checkout.
    const projectLanes = projectLanesPath(stateDir, facts.slug);
    const localSettingsPath = safeId(facts.slug) ? projectSettingsPath(stateDir, facts.slug) : null;
    const projectStateReal =
      stateProjectsReal !== null && safeId(facts.slug)
        ? assertContainedNonSymlinkEntry(stateProjectsReal, join(stateProjectsDir, facts.slug), "dir", `projects/${facts.slug}`)
        : null;
    const hasProjectLanes =
      projectStateReal !== null &&
      assertContainedNonSymlinkEntry(projectStateReal, projectLanes, "file", `projects/${facts.slug}/lanes.json`) !== null;
    const hasLocalSettingsFile =
      projectStateReal !== null &&
      localSettingsPath !== null &&
      assertContainedNonSymlinkEntry(projectStateReal, localSettingsPath, "file", `projects/${facts.slug}/project-settings.json`) !== null;
    const localSettings = hasLocalSettingsFile
      ? readProjectSettings(stateDir, facts.slug)
      : undefined;
    const hasSyncableProjectSettings =
      localSettings !== undefined &&
      (localSettings.skillPacks !== undefined || localSettings.helperMcps !== undefined);

    let canonicalAppKey = matchManifestAppKey(manifest, facts);
    if (canonicalAppKey === null && hasStoreManifest) {
      const storeManifestObj = readJsonFile(storeManifestPath);
      canonicalAppKey = jsonStringField(storeManifestObj, "appKey") ?? facts.basename;
    }
    if (canonicalAppKey === null) canonicalAppKey = facts.basename;
    assertSafeVaultAppKey(canonicalAppKey);

    if (!hasSyncableProjectSettings) {
      const staleRuntime = assertContainedRuntimeEntry(
        paseoHome,
        `config/apps/${canonicalAppKey}/project-settings.json`,
        "file",
      );
      if (staleRuntime !== null) {
        rmSync(staleRuntime, { force: true });
      }
    }
    if (!hasStoreManifest && !hasProjectLanes && !hasSyncableProjectSettings) continue;

    if (hasStoreManifest) {
      writeRuntimeFile(paseoHome, `config/apps/${canonicalAppKey}/store-manifest.json`, readFileSync(storeManifestPath));
    }
    if (hasProjectLanes) {
      writeRuntimeFile(paseoHome, `config/apps/${canonicalAppKey}/lanes.json`, readFileSync(projectLanes));
    }
    if (hasSyncableProjectSettings && localSettings !== undefined) {
      const stagedSettings: { skillPacks?: string[]; helperMcps?: string[] } = {};
      if (localSettings.skillPacks !== undefined) {
        stagedSettings.skillPacks = [...localSettings.skillPacks];
      }
      if (localSettings.helperMcps !== undefined) {
        stagedSettings.helperMcps = [...localSettings.helperMcps];
      }
      writeRuntimeFile(
        paseoHome,
        `config/apps/${canonicalAppKey}/project-settings.json`,
        Buffer.from(`${JSON.stringify(stagedSettings, null, 2)}\n`, "utf8"),
      );
    }
    const priorEntry = Object.hasOwn(manifest, canonicalAppKey) ? manifest[canonicalAppKey]! : {};
    manifest[canonicalAppKey] = {
      ...priorEntry,
      repoBasename: facts.basename,
      ...(facts.originUrl !== null && facts.originUrl !== "" ? { gitRemote: facts.originUrl } : {}),
      ...(facts.bundleId !== null ? { bundleId: facts.bundleId } : {}),
      ...(facts.packageName !== null ? { packageName: facts.packageName } : {}),
    };
    manifestUpdated = true;
  }

  if (manifestUpdated) {
    writeRuntimeFile(paseoHome, "vault.manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));
  }

  collectVaultProductsIntoRuntime(paseoHome);
}

/**
 * Removes stale `config/apps/<canonicalAppKey>/project-settings.json` from the
 * Vault git checkout for locally checked-out Projects whose `skillPacks` and
 * `helperMcps` have both been reset to auto (`undefined`), leaving unmatched
 * remote apps untouched.
 */
export function pruneResetProjectSettingsInVaultCheckout(paseoHome: string, vaultDir: string): string[] {
  const vaultReal = assertContainedDirectoryRoot(vaultDir, "vault");
  if (vaultReal === null) return [];
  const stateDir = vaultStateDir(paseoHome);
  const manifest: VaultManifest = {
    ...readVaultManifestAt(vaultReal),
    ...readPreferredVaultManifest(paseoHome),
  };
  const stateProjectsDir = join(stateDir, "projects");
  const stateProjectsReal = existsSync(stateDir)
    ? assertContainedNonSymlinkEntry(realpathSync(stateDir), stateProjectsDir, "dir", "projects")
    : null;
  const seenRoots = new Set<string>();
  const removed: string[] = [];

  for (const candidateRoot of collectCandidateProjectRoots(paseoHome)) {
    const facts = inspectProjectRootFacts(candidateRoot);
    if (facts === null || seenRoots.has(facts.root)) continue;
    seenRoots.add(facts.root);

    const localSettingsPath = safeId(facts.slug) ? projectSettingsPath(stateDir, facts.slug) : null;
    const projectStateReal =
      stateProjectsReal !== null && safeId(facts.slug)
        ? assertContainedNonSymlinkEntry(stateProjectsReal, join(stateProjectsDir, facts.slug), "dir", `projects/${facts.slug}`)
        : null;
    const hasLocalSettingsFile =
      projectStateReal !== null &&
      localSettingsPath !== null &&
      assertContainedNonSymlinkEntry(projectStateReal, localSettingsPath, "file", `projects/${facts.slug}/project-settings.json`) !== null;
    const localSettings = hasLocalSettingsFile ? readProjectSettings(stateDir, facts.slug) : undefined;
    const hasSyncableProjectSettings =
      localSettings !== undefined &&
      (localSettings.skillPacks !== undefined || localSettings.helperMcps !== undefined);
    if (hasSyncableProjectSettings) continue;

    let canonicalAppKey = matchManifestAppKey(manifest, facts);
    if (canonicalAppKey === null) {
      const storeManifestPath = join(facts.root, ".store-release", "manifest.json");
      if (assertContainedProjectFile(facts.root, storeManifestPath, ".store-release/manifest.json")) {
        canonicalAppKey = jsonStringField(readJsonFile(storeManifestPath), "appKey");
      }
    }
    if (canonicalAppKey === null) canonicalAppKey = facts.basename;
    assertSafeVaultAppKey(canonicalAppKey);

    const rel = `config/apps/${canonicalAppKey}/project-settings.json`;
    const staleCheckoutFile = assertContainedSubpathEntry(vaultReal, "vault", rel, "file");
    if (staleCheckoutFile !== null) {
      rmSync(staleCheckoutFile, { force: true });
      removed.push(rel);
    }
  }

  return removed.sort();
}

/**
 * Reads a runtime `config/profiles.json` cache LENIENTLY — absent returns an
 * empty file, damaged returns null (the caller rebuilds it from the local
 * side). Collect's cache-rebuild path only; hydration applies the strict
 * `readLaneProfilesFile` law to whatever it writes.
 */
function readLaneProfilesCacheOrNull(path: string): LaneProfilesFile | null {
  if (!existsSync(path)) return { profiles: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LaneProfilesFile>;
    if (parsed.profiles === undefined || parsed.profiles === null || typeof parsed.profiles !== "object" || Array.isArray(parsed.profiles)) {
      return null;
    }
    const file: LaneProfilesFile = { profiles: parsed.profiles as Record<string, Omit<LaneProfile, "id">> };
    if (parsed.deleted !== undefined && parsed.deleted !== null && typeof parsed.deleted === "object" && !Array.isArray(parsed.deleted)) {
      file.deleted = parsed.deleted;
    }
    if (
      parsed.activeProfileByScope !== undefined &&
      parsed.activeProfileByScope !== null &&
      typeof parsed.activeProfileByScope === "object" &&
      !Array.isArray(parsed.activeProfileByScope)
    ) {
      file.activeProfileByScope = parsed.activeProfileByScope;
    }
    return file;
  } catch {
    return null;
  }
}

/**
 * Materializes `config/lanes.json` from `<paseoHome>/vault-runtime/`
 * into its local `<paseoHome>` destination when absent locally (or when `overwriteConfigs === true`),
 * plus the two v0.0.38 additions (ADR 0026 §4): `config/profiles.json` merges
 * key-level into `<stateDir>/profiles.json` (`preferRemote: overwriteConfigs`
 * — newer `updatedAt`/`deletedAt` wins either way, so profiles authored on
 * different machines combine), and each `config/apps/<canonicalAppKey>/lanes.json`
 * materializes into its resolved Project's `<projectStateDir>/lanes.json`
 * when absent locally (or when `overwriteConfigs === true`).
 */
export function materializeConfigsFromRuntime(
  paseoHome: string,
  overwriteConfigs = false,
  options?: { userHome?: string },
): VaultProductHydrationResult {
  const runtimeRootReal = assertContainedRuntimeRoot(paseoHome);
  const manifest = readContainedRuntimeVaultManifest(paseoHome);
  assertContainedRuntimeEntry(paseoHome, VAULT_PRODUCTS_FILE, "file");
  const runtimeConfigReal = assertContainedRuntimeEntry(paseoHome, "config", "dir");
  const stateDir = vaultStateDir(paseoHome);

  hydrateHelperMcpVault({ stateDir, userHome: resolveVaultUserHome(paseoHome, options?.userHome) }, join(paseoHome, "vault-runtime"), overwriteConfigs);
  materializeVaultSkillsFromRuntime(paseoHome, overwriteConfigs, options?.userHome);
  const targets: ReadonlyArray<{ rel: string; destRel: string; label: string }> = [
    { rel: "config/lanes.json", destRel: "lanes.json", label: "config/lanes.json" },
  ];
  for (const { rel, destRel, label } of targets) {
    if (runtimeConfigReal === null) continue;
    const srcReal = assertContainedRuntimeEntry(paseoHome, rel, "file");
    if (srcReal === null) continue;
    const dest = assertContainedStateWritableTarget(stateDir, destRel, destRel);
    if (!overwriteConfigs && existsSync(dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(srcReal, dest);
  }

  // Lane profiles: a key-level merge, never a blind copy — the local file's
  // own newer edits survive a hydration that carries an older remote copy.
  const runtimeProfilesReal = runtimeConfigReal !== null ? assertContainedRuntimeEntry(paseoHome, "config/profiles.json", "file") : null;
  if (runtimeProfilesReal !== null) {
    const destProfiles = assertContainedStateWritableTarget(stateDir, "profiles.json", "profiles.json");
    const local = readLaneProfilesFile(stateDir); // a damaged local file is a named refusal, never silently replaced
    const remote = readLaneProfilesCacheOrNull(runtimeProfilesReal);
    if (remote !== null) {
      const merged = mergeLaneProfilesFiles(local, remote, { preferRemote: overwriteConfigs });
      mkdirSync(dirname(destProfiles), { recursive: true });
      writeFileSync(destProfiles, `${JSON.stringify(merged, null, 2)}\n`);
    }
  }

  const runtimeSkillPacksReal = runtimeConfigReal !== null ? assertContainedRuntimeEntry(paseoHome, "config/skill-packs.json", "file") : null;
  if (runtimeSkillPacksReal !== null) {
    const destSkillPacks = assertContainedStateWritableTarget(stateDir, "skill-packs.json", "skill-packs.json");
    const local = readSkillPackStore(stateDir);
    try {
      const remote = readSkillPackStore(dirname(runtimeSkillPacksReal));
      atomicJson(destSkillPacks, mergeSkillPackStores(local, remote, overwriteConfigs));
    } catch (error) {
      if (!(error instanceof FactoryError) || error.code !== 'skill-packs-invalid') throw error;
      // A damaged remote cache cannot erase the local registry.
    }
  }

  // Per-app lanes overrides and project-settings (skillPacks/helperMcps only):
  // route each staged canonical key back to its local Project and materialize
  // beside its own state tree, strictly ignoring repoMcpTrust & host-local fields.
  const runtimeAppsReal = runtimeConfigReal !== null ? assertContainedRuntimeEntry(paseoHome, "config/apps", "dir") : null;
  if (runtimeRootReal !== null && runtimeAppsReal !== null) {
    for (const app of resolveVaultApps(paseoHome, manifest)) {
      assertSafeVaultAppKey(app.canonicalAppKey);
      if (app.projectSlug === null) continue; // no local checkout behind this key on this machine
      const appDirReal = assertContainedNonSymlinkEntry(
        runtimeAppsReal,
        join(runtimeAppsReal, app.canonicalAppKey),
        "dir",
        `config/apps/${app.canonicalAppKey}`,
      );
      if (appDirReal === null) continue;
      const lanesSrcReal = assertContainedNonSymlinkEntry(
        appDirReal,
        join(appDirReal, "lanes.json"),
        "file",
        `config/apps/${app.canonicalAppKey}/lanes.json`,
      );
      if (lanesSrcReal !== null) {
        const lanesDest = assertContainedStateWritableTarget(
          stateDir,
          `projects/${app.projectSlug}/lanes.json`,
          `projects/${app.projectSlug}/lanes.json`,
        );
        if (overwriteConfigs || !existsSync(lanesDest)) {
          mkdirSync(dirname(lanesDest), { recursive: true });
          copyFileSync(lanesSrcReal, lanesDest);
        }
      }
      const settingsSrcReal = assertContainedNonSymlinkEntry(
        appDirReal,
        join(appDirReal, "project-settings.json"),
        "file",
        `config/apps/${app.canonicalAppKey}/project-settings.json`,
      );
      if (settingsSrcReal !== null) {
        assertContainedStateWritableTarget(
          stateDir,
          `projects/${app.projectSlug}/project-settings.json`,
          `projects/${app.projectSlug}/project-settings.json`,
        );
        let parsedRemote: ReturnType<typeof parseVaultProjectSettings> = null;
        try {
          parsedRemote = parseVaultProjectSettings(readFileSync(settingsSrcReal, "utf8"));
        } catch {
          parsedRemote = null;
        }
        if (parsedRemote !== null) {
          hydrateProjectSettingsFromVault(stateDir, app.projectSlug, parsedRemote, overwriteConfigs);
        }
      }
    }
  }

  return hydrateVaultProductsFromRuntime(paseoHome, overwriteConfigs);
}

/**
 * The stage-C hydration tail both transports share: route `vault.manifest.json`
 * canonical keys to local `Project`s, materialize per-app files into every
 * resolved checkout with hygiene registered, materialize global config files
 * (Lane profiles merge key-level; per-app lanes overrides land in their
 * Project's own `<projectStateDir>/lanes.json` — v0.0.38, ADR 0026 §4), and
 * write the `<paseoHome>/vault-runtime/env.json` pointer index (`0o600`) —
 * the zero-shell-config hand-off `factory-release-lab` reads (ADR 0014 Decision 5).
 */
export function applyVaultHydration(
  paseoHome: string,
  overwriteConfigs = false,
  options?: { userHome?: string; projectDir?: string; appKey?: string; onProductHydration?: (result: VaultProductHydrationResult) => void },
): string[] {
  let materializedProjectFiles: string[] = [];
  if (options?.projectDir !== undefined) {
    materializedProjectFiles = materializeProjectVaultFiles(paseoHome, options.projectDir, options.appKey);
  } else {
    const manifest = readContainedRuntimeVaultManifest(paseoHome);
    for (const app of resolveVaultApps(paseoHome, manifest)) {
      if (app.projectRoot === null) continue; // no local checkout behind this canonical key on this machine
      const written = materializeVaultAppFiles(paseoHome, app.canonicalAppKey, app.projectRoot);
      if (written.length > 0) ensureLocalGitExcludeAndWorktreeInclude(app.projectRoot, written);
    }
  }
  const productHydration = materializeConfigsFromRuntime(paseoHome, overwriteConfigs, options);
  options?.onProductHydration?.(productHydration);
  writeVaultRuntimeEnv(paseoHome);
  return materializedProjectFiles;
}

/** Writes the `VaultRuntimeEnv` pointer index at `<paseoHome>/vault-runtime/env.json`, `0o600`. */
export function writeVaultRuntimeEnv(paseoHome: string): void {
  const env = buildVaultRuntimeEnv(paseoHome);
  writeRuntimeFile(paseoHome, "env.json", Buffer.from(`${JSON.stringify(env, null, 2)}\n`, "utf8"));
}

/**
 * The six runtime keys (spec §Implementation Decisions 3), each present only
 * when its source hydrated: the shared ASC `.p8`/credentials and Google Play
 * JSON by path, the keystore storepass from the first (canonical-key order)
 * app's `signing.json`, and the Firebase project id from its
 * `google-services.json` — Release Lab reads these whenever `process.env`
 * stays silent (§User Story 7).
 */
export function buildVaultRuntimeEnv(paseoHome: string): VaultRuntimeEnv {
  if (assertContainedRuntimeRoot(paseoHome) === null) return {};
  const shared = join(paseoHome, "vault-runtime", "secrets", "shared");
  const env: VaultRuntimeEnv = {};
  const ascKeyRel = `secrets/shared/${SHARED_SECRET_FILES.ascKey}`;
  if (assertContainedRuntimeEntry(paseoHome, ascKeyRel, "file") !== null) {
    env.ASC_KEY_PATH = join(shared, SHARED_SECRET_FILES.ascKey);
  }
  const ascCredsReal = assertContainedRuntimeEntry(paseoHome, `secrets/shared/${SHARED_SECRET_FILES.ascCredentials}`, "file");
  const ascCredentials = ascCredsReal !== null ? readJsonFile(ascCredsReal) : null;
  const keyId = jsonStringField(ascCredentials, "keyId") ?? jsonStringField(ascCredentials, "key_id");
  const issuerId = jsonStringField(ascCredentials, "issuerId") ?? jsonStringField(ascCredentials, "issuer_id");
  const teamId =
    jsonStringField(ascCredentials, "teamId") ??
    jsonStringField(ascCredentials, "team_id") ??
    jsonStringField(ascCredentials, "appleTeamId") ??
    jsonStringField(ascCredentials, "apple_team_id");
  if (keyId !== null) env.ASC_KEY_ID = keyId;
  if (issuerId !== null) env.ASC_ISSUER = issuerId;
  if (teamId !== null) env.APPLE_TEAM_ID = teamId;
  const gplayRel = `secrets/shared/${SHARED_SECRET_FILES.gplayServiceAccount}`;
  if (assertContainedRuntimeEntry(paseoHome, gplayRel, "file") !== null) {
    env.GPLAY_KEY_PATH = join(shared, SHARED_SECRET_FILES.gplayServiceAccount);
  }
  for (const canonicalAppKey of hydratedAppKeys(paseoHome)) {
    const signingReal = assertContainedRuntimeEntry(paseoHome, `secrets/apps/${canonicalAppKey}/signing.json`, "file");
    if (env.RELEASE_LAB_KEYSTORE_STOREPASS === undefined && signingReal !== null) {
      const signing = readJsonFile(signingReal);
      const storePass = jsonStringField(signing, "storePassword") ?? jsonStringField(signing, "storePass");
      if (storePass !== null) env.RELEASE_LAB_KEYSTORE_STOREPASS = storePass;
    }
    const googleServicesReal = assertContainedRuntimeEntry(paseoHome, `secrets/apps/${canonicalAppKey}/google-services.json`, "file");
    if (env.FIREBASE_PROJECT_ID === undefined && googleServicesReal !== null) {
      const googleServices = readJsonFile(googleServicesReal);
      const projectId = nestedJsonStringField(googleServices, ["project_info", "project_id"]) ?? jsonStringField(googleServices, "project_id");
      if (projectId !== null) env.FIREBASE_PROJECT_ID = projectId;
    }
  }
  return env;
}

export interface VaultStoreReadiness {
  ascKey: boolean;
  appleTeamId: boolean;
  gplayJson: boolean;
}

export interface VaultAppSummary {
  appKey: string;
  keystore: boolean;
  signing: boolean;
  googleServices: boolean;
  googleServiceInfoPlist: boolean;
  envLocal: boolean;
  repoBasename?: string;
  packageName?: string;
  bundleId?: string;
}

export interface VaultProjectInspect {
  projectSlug: string;
  projectRoot: string;
  appKey: string;
  keystorePath: string | null;
  keystorePropertiesPath: string | null;
  hasKeystorePassword: boolean;
  googleServicesJsonPath: string | null;
  googleServiceInfoPlistPath: string | null;
  envLocalPath: string | null;
  inVault: VaultAppSummary;
  androidKeystoreState: "vault" | "local_only" | "day0_auto";
}

export function parseKeystoreProperties(propsPath: string): {
  storePassword?: string;
  keyPassword?: string;
  keyAlias?: string;
  storeFile?: string;
} {
  const out: { storePassword?: string; keyPassword?: string; keyAlias?: string; storeFile?: string } = {};
  for (const rawLine of readFileSync(propsPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (val === "") continue;
    if (key === "storePassword" || key === "keyPassword" || key === "keyAlias" || key === "storeFile") {
      out[key] = val;
    }
  }
  return out;
}

function safeReadVaultManifest(paseoHome: string): VaultManifest {
  try {
    return readPreferredVaultManifest(paseoHome);
  } catch {
    return {};
  }
}

/** Per-app secret inventory under `<paseoHome>/vault-runtime/secrets/apps/`, enriched with manifest metadata. */
export function readVaultAppSummaries(paseoHome: string): VaultAppSummary[] {
  const manifest = safeReadVaultManifest(paseoHome);
  return hydratedAppKeys(paseoHome).map((appKey) => {
    const meta = Object.hasOwn(manifest, appKey) ? manifest[appKey] : undefined;
    return {
      appKey,
      keystore: assertContainedRuntimeEntry(paseoHome, `secrets/apps/${appKey}/release.keystore`, "file") !== null,
      signing: assertContainedRuntimeEntry(paseoHome, `secrets/apps/${appKey}/signing.json`, "file") !== null,
      googleServices: assertContainedRuntimeEntry(paseoHome, `secrets/apps/${appKey}/google-services.json`, "file") !== null,
      googleServiceInfoPlist: assertContainedRuntimeEntry(paseoHome, `secrets/apps/${appKey}/GoogleService-Info.plist`, "file") !== null,
      envLocal: assertContainedRuntimeEntry(paseoHome, `secrets/apps/${appKey}/.env.local`, "file") !== null,
      ...(meta?.repoBasename !== undefined ? { repoBasename: meta.repoBasename } : {}),
      ...(meta?.packageName !== undefined ? { packageName: meta.packageName } : {}),
      ...(meta?.bundleId !== undefined ? { bundleId: meta.bundleId } : {}),
    };
  });
}

function firstExistingFile(candidates: readonly (string | null | undefined)[]): string | null {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === "") continue;
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore unreadable probe path
    }
  }
  return null;
}

/** Inspects one local Project checkout for mobile secret files and compares against Private vault readiness (never returns secret contents). */
export function inspectProjectVaultSecrets(
  paseoHome: string,
  projectRoot: string,
  projectSlug?: string,
): VaultProjectInspect {
  const facts = inspectProjectRootFacts(projectRoot);
  const effectiveRoot = facts?.root ?? resolvePath(projectRoot);
  const effectiveSlug = facts?.slug ?? projectSlug ?? basename(effectiveRoot);
  const storeManifestPath = join(effectiveRoot, ".store-release", "manifest.json");
  const storeManifest = assertContainedProjectFile(effectiveRoot, storeManifestPath, ".store-release/manifest.json")
    ? readJsonFile(storeManifestPath)
    : null;
  const manifest = safeReadVaultManifest(paseoHome);

  let appKey = facts !== null ? matchManifestAppKey(manifest, facts) : null;
  if (appKey === null) {
    appKey = jsonStringField(storeManifest, "appKey") ?? facts?.basename ?? projectSlug ?? basename(effectiveRoot);
  }
  assertSafeVaultAppKey(appKey);

  const manifestKeystoreRaw = jsonStringField(storeManifest, "keystorePath");
  const manifestKeystore =
    manifestKeystoreRaw === null
      ? null
      : isAbsolute(manifestKeystoreRaw)
        ? manifestKeystoreRaw
        : resolvePath(effectiveRoot, manifestKeystoreRaw);

  const initialPropsPath = firstExistingFile([
    manifestKeystore !== null ? join(dirname(manifestKeystore), "keystore.properties") : null,
    join(effectiveRoot, "android", "keystore.properties"),
    join(effectiveRoot, "keystore.properties"),
  ]);
  let propsStoreFile: string | null = null;
  if (initialPropsPath !== null) {
    try {
      const parsedProps = parseKeystoreProperties(initialPropsPath);
      if (typeof parsedProps.storeFile === "string" && parsedProps.storeFile.trim() !== "") {
        const sf = parsedProps.storeFile.trim();
        propsStoreFile = isAbsolute(sf) ? sf : resolvePath(dirname(initialPropsPath), sf);
      }
    } catch {
      propsStoreFile = null;
    }
  }

  const keystorePath = firstExistingFile([
    manifestKeystore,
    propsStoreFile,
    join(effectiveRoot, "android", "app", "release.keystore"),
    join(effectiveRoot, "android", "release.keystore"),
    join(effectiveRoot, "release.keystore"),
  ]);
  const keystorePropertiesPath = firstExistingFile([
    keystorePath !== null ? join(dirname(keystorePath), "keystore.properties") : null,
    initialPropsPath,
    join(effectiveRoot, "android", "keystore.properties"),
    join(effectiveRoot, "keystore.properties"),
  ]);
  let hasKeystorePassword = false;
  if (keystorePropertiesPath !== null) {
    try {
      const parsed = parseKeystoreProperties(keystorePropertiesPath);
      hasKeystorePassword = typeof parsed.storePassword === "string" && parsed.storePassword.trim() !== "";
    } catch {
      hasKeystorePassword = false;
    }
  }
  const googleServicesJsonPath = firstExistingFile([
    join(effectiveRoot, "android", "app", "google-services.json"),
    join(effectiveRoot, "google-services.json"),
  ]);
  const googleServiceInfoPlistPath = firstExistingFile([
    join(effectiveRoot, "ios", "GoogleService-Info.plist"),
    join(effectiveRoot, "GoogleService-Info.plist"),
  ]);
  const envLocalPath = firstExistingFile([join(effectiveRoot, ".env.local")]);

  const inVault =
    readVaultAppSummaries(paseoHome).find((entry) => entry.appKey === appKey) ?? {
      appKey,
      keystore: false,
      signing: false,
      googleServices: false,
      googleServiceInfoPlist: false,
      envLocal: false,
    };
  const androidKeystoreState = inVault.keystore ? "vault" : keystorePath !== null ? "local_only" : "day0_auto";

  return {
    projectSlug: effectiveSlug,
    projectRoot: effectiveRoot,
    appKey,
    keystorePath,
    keystorePropertiesPath,
    hasKeystorePassword,
    googleServicesJsonPath,
    googleServiceInfoPlistPath,
    envLocalPath,
    inVault,
    androidKeystoreState,
  };
}

/** Reads `<paseoHome>/vault-runtime/env.json` (when present) merged over `buildVaultRuntimeEnv(paseoHome)`. */
export function readVaultRuntimeEnv(paseoHome: string): VaultRuntimeEnv {
  const derived = buildVaultRuntimeEnv(paseoHome);
  const envReal = assertContainedRuntimeEntry(paseoHome, "env.json", "file");
  const disk = envReal !== null ? readJsonFile(envReal) : null;
  if (disk === null) return derived;
  const merged: VaultRuntimeEnv = { ...derived };
  for (const key of [
    "ASC_KEY_PATH",
    "ASC_KEY_ID",
    "ASC_ISSUER",
    "APPLE_TEAM_ID",
    "GPLAY_KEY_PATH",
    "RELEASE_LAB_KEYSTORE_STOREPASS",
    "FIREBASE_PROJECT_ID",
  ] as const) {
    const val = jsonStringField(disk, key);
    if (val !== null) merged[key] = val;
  }
  return merged;
}

/** Reports Store credential readiness booleans from Vault runtime env — never secret values. */
export function readVaultStoreReadiness(paseoHome: string): VaultStoreReadiness {
  const env = readVaultRuntimeEnv(paseoHome);
  const present = (value: string | undefined): boolean => typeof value === "string" && value.trim() !== "";
  return {
    ascKey: present(env.ASC_KEY_PATH),
    appleTeamId: present(env.APPLE_TEAM_ID),
    gplayJson: present(env.GPLAY_KEY_PATH),
  };
}

/** Canonical keys with any hydrated app secret — the `hydratedApps` source, sorted. */
export function hydratedAppKeys(paseoHome: string): string[] {
  const appsReal = assertContainedRuntimeEntry(paseoHome, "secrets/apps", "dir");
  if (appsReal === null) return [];
  const keys: string[] = [];
  for (const entry of readdirSync(appsReal, { withFileTypes: true })) {
    const full = join(appsReal, entry.name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st === undefined) continue;
    if (st.isSymbolicLink()) {
      throw new FactoryError("vault-invalid-path", `refusing symlink at "secrets/apps/${entry.name}"`);
    }
    if (st.isDirectory()) {
      assertContainedNonSymlinkEntry(appsReal, full, "dir", `secrets/apps/${entry.name}`);
      keys.push(entry.name);
    }
  }
  return keys.sort();
}

export function storeDefaultsPath(paseoHome: string): string {
  return join(paseoHome, "vault-runtime", STORE_DEFAULTS_FILE);
}

/** Validates and parses `store-defaults.json` as a plain object; refuses damaged content. */
export function parseStoreDefaults(raw: string, pathLabel = STORE_DEFAULTS_FILE): VaultStoreDefaults {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FactoryError("corrupted-store-defaults", `${pathLabel} is not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new FactoryError("corrupted-store-defaults", `${pathLabel} must be a JSON object`);
  }
  return parsed as VaultStoreDefaults;
}

/** Reads `<paseoHome>/vault-runtime/store-defaults.json`; returns `null` when absent. */
export function readStoreDefaults(paseoHome: string): VaultStoreDefaults | null {
  const targetReal = assertContainedRuntimeEntry(paseoHome, STORE_DEFAULTS_FILE, "file");
  if (targetReal === null) return null;
  const target = storeDefaultsPath(paseoHome);
  return parseStoreDefaults(readFileSync(targetReal, "utf8"), target);
}

/** Writes `<paseoHome>/vault-runtime/store-defaults.json` (`0o600`) under the Vault state mutation lock. */
export function writeStoreDefaults(paseoHome: string, defaults: VaultStoreDefaults): string {
  if (typeof defaults !== "object" || defaults === null || Array.isArray(defaults)) {
    throw new FactoryError("corrupted-store-defaults", `${STORE_DEFAULTS_FILE} must be a JSON object`);
  }
  return LedgerAdmission.stateMutation(vaultStateDir(paseoHome), () => {
    writeRuntimeFile(paseoHome, STORE_DEFAULTS_FILE, Buffer.from(`${JSON.stringify(defaults, null, 2)}\n`, "utf8"));
    return storeDefaultsPath(paseoHome);
  });
}

export const STORE_MEMORY_DIR = "store-memory";
export const STORE_LESSONS_MAX_LINES = 120;

export function storeMemoryDir(paseoHome: string): string {
  return join(paseoHome, "vault-runtime", STORE_MEMORY_DIR);
}

export function storeLessonsPath(paseoHome: string): string {
  return join(storeMemoryDir(paseoHome), "lessons.md");
}

export function storeAppNotebookPath(paseoHome: string, canonicalAppKey: string): string {
  const key = canonicalAppKey.trim();
  if (key === "" || key === "." || key === ".." || key.includes("/") || key.includes("\\") || key.includes("\0") || UNSAFE_VAULT_APP_KEYS.has(key)) {
    throw new FactoryError("vault-invalid-path", `refusing unsafe store notebook app key "${canonicalAppKey}"`);
  }
  const vaultRel = `${STORE_MEMORY_DIR}/apps/${key}.md`;
  assertSafeVaultPath(vaultRel);
  return join(paseoHome, "vault-runtime", vaultRel);
}

export function countStoreLessonLines(content: string): number {
  if (content === "") return 0;
  const stripped = content.endsWith("\n") ? content.slice(0, -1) : content;
  return stripped === "" ? 0 : stripped.split("\n").length;
}

export function assertStoreLessonsWithinLimit(content: string, pathLabel = `${STORE_MEMORY_DIR}/lessons.md`): number {
  const lines = countStoreLessonLines(content);
  if (lines > STORE_LESSONS_MAX_LINES) {
    throw new FactoryError(
      "store-notebook-limit-exceeded",
      `${pathLabel} exceeds the ${STORE_LESSONS_MAX_LINES}-line cap (${lines} lines) — compact rows or graduate checks into factory-release-lab probe instead of truncating`,
    );
  }
  return lines;
}

export function readStoreLessons(paseoHome: string): string | null {
  const targetReal = assertContainedRuntimeEntry(paseoHome, `${STORE_MEMORY_DIR}/lessons.md`, "file");
  if (targetReal === null) return null;
  return readFileSync(targetReal, "utf8");
}

export function writeStoreLessons(paseoHome: string, content: string): string {
  assertStoreLessonsWithinLimit(content);
  return LedgerAdmission.stateMutation(vaultStateDir(paseoHome), () => {
    writeRuntimeFile(paseoHome, `${STORE_MEMORY_DIR}/lessons.md`, Buffer.from(content, "utf8"));
    return storeLessonsPath(paseoHome);
  });
}

export function readStoreAppNotebook(paseoHome: string, canonicalAppKey: string): string | null {
  storeAppNotebookPath(paseoHome, canonicalAppKey);
  const key = canonicalAppKey.trim();
  const targetReal = assertContainedRuntimeEntry(paseoHome, `${STORE_MEMORY_DIR}/apps/${key}.md`, "file");
  if (targetReal === null) return null;
  return readFileSync(targetReal, "utf8");
}

export function writeStoreAppNotebook(paseoHome: string, canonicalAppKey: string, content: string): string {
  const target = storeAppNotebookPath(paseoHome, canonicalAppKey);
  const key = canonicalAppKey.trim();
  return LedgerAdmission.stateMutation(vaultStateDir(paseoHome), () => {
    writeRuntimeFile(paseoHome, `${STORE_MEMORY_DIR}/apps/${key}.md`, Buffer.from(content, "utf8"));
    return target;
  });
}

// ===== M5 (ADR 0085 §2.12): Segregated config/products.json Canonical-Identity Product Sync =====

export interface LocalProductProjectCandidate {
  slug: string;
  root: string;
  facts: RootFacts;
  registered: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseVaultProductMemberIdentity(raw: unknown, productLabel: string, index: number): VaultProductMemberIdentity {
  if (!isPlainRecord(raw)) {
    throw new FactoryError("corrupted-vault-products", `${productLabel} member[${index}].identity must be an object`);
  }
  const slugHint = nonEmptyTrimmed(Object.hasOwn(raw, "slugHint") ? raw.slugHint : undefined);
  if (slugHint === undefined || UNSAFE_VAULT_APP_KEYS.has(slugHint) || !safeId(slugHint)) {
    throw new FactoryError("corrupted-vault-products", `${productLabel} member[${index}].identity.slugHint must be a valid safe identifier`);
  }
  const out: VaultProductMemberIdentity = { slugHint };
  for (const field of ["gitRemote", "bundleId", "packageName", "repoBasename"] as const) {
    if (!Object.hasOwn(raw, field) || raw[field] === undefined) continue;
    if (typeof raw[field] !== "string") {
      throw new FactoryError("corrupted-vault-products", `${productLabel} member[${index}].identity.${field} must be a string`);
    }
    const trimmed = (raw[field] as string).trim();
    if (trimmed !== "") out[field] = trimmed;
  }
  return out;
}

function parseVaultProductEntry(raw: unknown, index: number): VaultProductEntry {
  if (!isPlainRecord(raw)) {
    throw new FactoryError("corrupted-vault-products", `products[${index}] must be an object`);
  }
  const slug = nonEmptyTrimmed(Object.hasOwn(raw, "slug") ? raw.slug : undefined);
  if (slug === undefined || UNSAFE_VAULT_APP_KEYS.has(slug) || !isValidProductSlug(slug)) {
    throw new FactoryError("corrupted-vault-products", `products[${index}].slug "${String(raw.slug)}" is invalid`);
  }
  const productLabel = `product "${slug}"`;
  const name = nonEmptyTrimmed(Object.hasOwn(raw, "name") ? raw.name : undefined);
  if (name === undefined) {
    throw new FactoryError("corrupted-vault-products", `${productLabel} name must be a non-empty string`);
  }
  const primarySlugHint = nonEmptyTrimmed(Object.hasOwn(raw, "primarySlugHint") ? raw.primarySlugHint : undefined);
  if (primarySlugHint === undefined || UNSAFE_VAULT_APP_KEYS.has(primarySlugHint) || !safeId(primarySlugHint)) {
    throw new FactoryError("corrupted-vault-products", `${productLabel} primarySlugHint must be a valid safe identifier`);
  }
  const rawMembers = Object.hasOwn(raw, "members") ? raw.members : undefined;
  if (!Array.isArray(rawMembers) || rawMembers.length === 0) {
    throw new FactoryError("corrupted-vault-products", `${productLabel} members must be a non-empty array`);
  }

  const members: VaultProductMemberEntry[] = [];
  const seenHints = new Set<string>();
  for (let i = 0; i < rawMembers.length; i += 1) {
    const rawMember = rawMembers[i];
    if (!isPlainRecord(rawMember)) {
      throw new FactoryError("corrupted-vault-products", `${productLabel} member[${i}] must be an object`);
    }
    const identity = parseVaultProductMemberIdentity(
      Object.hasOwn(rawMember, "identity") ? rawMember.identity : undefined,
      productLabel,
      i,
    );
    if (seenHints.has(identity.slugHint)) {
      throw new FactoryError("corrupted-vault-products", `${productLabel} has duplicate member slugHint "${identity.slugHint}"`);
    }
    seenHints.add(identity.slugHint);

    let role: string | undefined;
    if (Object.hasOwn(rawMember, "role") && rawMember.role !== undefined) {
      if (typeof rawMember.role !== "string") {
        throw new FactoryError("corrupted-vault-products", `${productLabel} member[${i}].role must be a string`);
      }
      const trimmedRole = rawMember.role.trim();
      if (trimmedRole !== "") role = trimmedRole;
    }

    const dependsOnHints: string[] = [];
    const rawDeps = Object.hasOwn(rawMember, "dependsOnHints") ? rawMember.dependsOnHints : [];
    if (!Array.isArray(rawDeps)) {
      throw new FactoryError("corrupted-vault-products", `${productLabel} member[${i}].dependsOnHints must be an array`);
    }
    for (const dep of rawDeps) {
      if (typeof dep !== "string" || !safeId(dep.trim()) || UNSAFE_VAULT_APP_KEYS.has(dep.trim())) {
        throw new FactoryError("corrupted-vault-products", `${productLabel} member[${i}].dependsOnHints contains invalid hint`);
      }
      const cleanDep = dep.trim();
      if (!dependsOnHints.includes(cleanDep)) dependsOnHints.push(cleanDep);
    }

    const rawPaths = Object.hasOwn(rawMember, "contractPaths") ? rawMember.contractPaths : [];
    const contractPaths = normalizeContractPaths(rawPaths);

    const rawPolicy = Object.hasOwn(rawMember, "contractPolicy") ? rawMember.contractPolicy : "read-only";
    if (rawPolicy !== "read-only") {
      throw new FactoryError("corrupted-vault-products", `${productLabel} member[${i}].contractPolicy must be "read-only"`);
    }

    members.push({
      identity,
      ...(role !== undefined ? { role } : {}),
      dependsOnHints,
      contractPaths,
      contractPolicy: "read-only",
    });
  }

  if (!seenHints.has(primarySlugHint)) {
    throw new FactoryError("corrupted-vault-products", `${productLabel} primarySlugHint "${primarySlugHint}" is missing from members`);
  }

  let supervisorLane: string | undefined;
  if (Object.hasOwn(raw, "supervisorLane") && raw.supervisorLane !== undefined) {
    if (typeof raw.supervisorLane !== "string") {
      throw new FactoryError("corrupted-vault-products", `${productLabel} supervisorLane must be a string`);
    }
    const migrated = migrateLegacyZcodeLane(raw.supervisorLane.trim());
    const laneErr = laneError("supervisor", migrated);
    if (laneErr !== undefined) {
      throw new FactoryError("corrupted-vault-products", `${productLabel} invalid supervisorLane: ${laneErr}`);
    }
    supervisorLane = migrated;
  }

  return {
    slug,
    name,
    primarySlugHint,
    members,
    ...(supervisorLane !== undefined ? { supervisorLane } : {}),
  };
}

/** Parses and validates `<paseoHome>/vault-runtime/config/products.json` strictly. */
export function parseVaultProductsFile(raw: string): VaultProductsFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FactoryError("corrupted-vault-products", `${VAULT_PRODUCTS_FILE} is not valid JSON`);
  }
  if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.products)) {
    throw new FactoryError("corrupted-vault-products", `${VAULT_PRODUCTS_FILE} must have schemaVersion: 1 and a products array`);
  }
  const products: VaultProductEntry[] = [];
  const seenSlugs = new Set<string>();
  for (let i = 0; i < parsed.products.length; i += 1) {
    const entry = parseVaultProductEntry(parsed.products[i], i);
    if (seenSlugs.has(entry.slug)) {
      throw new FactoryError("corrupted-vault-products", `${VAULT_PRODUCTS_FILE} contains duplicate product slug "${entry.slug}"`);
    }
    seenSlugs.add(entry.slug);
    products.push(entry);
  }
  return { schemaVersion: 1, products };
}

/** Reads `<paseoHome>/vault-runtime/config/products.json` after validating containment; returns `null` when absent. */
export function readContainedRuntimeVaultProducts(paseoHome: string): VaultProductsFile | null {
  const productsReal = assertContainedRuntimeEntry(paseoHome, VAULT_PRODUCTS_FILE, "file");
  if (productsReal === null) return null;
  return parseVaultProductsFile(readFileSync(productsReal, "utf8"));
}

function collectLocalProductCandidates(paseoHome: string): LocalProductProjectCandidate[] {
  const stateDir = vaultStateDir(paseoHome);
  const candidates: LocalProductProjectCandidate[] = [];
  const seenRoots = new Set<string>();

  for (const reg of listProjectRegistrations(stateDir)) {
    const facts = inspectProjectRootFacts(reg.root);
    if (facts === null) continue;
    seenRoots.add(facts.root);
    candidates.push({ slug: reg.slug, root: facts.root, facts, registered: true });
  }

  for (const root of collectCandidateProjectRoots(paseoHome)) {
    const facts = inspectProjectRootFacts(root);
    if (facts === null || seenRoots.has(facts.root)) continue;
    seenRoots.add(facts.root);
    candidates.push({ slug: facts.slug, root: facts.root, facts, registered: false });
  }

  return candidates.sort((a, b) => {
    if (a.registered !== b.registered) return a.registered ? -1 : 1;
    return a.slug.localeCompare(b.slug);
  });
}

function pickBestIdentityMatch(
  identity: VaultProductMemberIdentity,
  matches: readonly LocalProductProjectCandidate[],
): LocalProductProjectCandidate | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0]!;
  const gitRemote = nonEmptyTrimmed(identity.gitRemote);
  const bundleId = nonEmptyTrimmed(identity.bundleId);
  const packageName = nonEmptyTrimmed(identity.packageName);
  const repoBasename = nonEmptyTrimmed(identity.repoBasename);
  const score = (c: LocalProductProjectCandidate): number => {
    let s = 0;
    if (gitRemote !== undefined && c.facts.originUrl !== null && c.facts.originUrl !== "" && gitRemotesMatch(gitRemote, c.facts.originUrl)) {
      s += 8;
    }
    if (bundleId !== undefined && c.facts.bundleId === bundleId) s += 4;
    if (packageName !== undefined && c.facts.packageName === packageName) s += 4;
    if (repoBasename !== undefined && c.facts.basename === repoBasename) s += 2;
    if (c.slug === identity.slugHint) s += 1;
    if (c.registered) s += 1;
    return s;
  };
  return [...matches].sort((a, b) => {
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    if (a.registered !== b.registered) return a.registered ? -1 : 1;
    return a.slug.localeCompare(b.slug);
  })[0]!;
}

/**
 * Resolves a portable `VaultProductMemberIdentity` against local checkouts:
 * matches `gitRemote` (`gitRemotesMatch`), `bundleId`, or `packageName` FIRST;
 * falls back to `repoBasename` ONLY when all three strong identifiers are
 * absent AND the local basename match is unique.
 */
export function resolveVaultProductMemberIdentity(
  identity: VaultProductMemberIdentity,
  candidates: readonly LocalProductProjectCandidate[],
): LocalProductProjectCandidate | null {
  const gitRemote = nonEmptyTrimmed(identity.gitRemote);
  const bundleId = nonEmptyTrimmed(identity.bundleId);
  const packageName = nonEmptyTrimmed(identity.packageName);
  const repoBasename = nonEmptyTrimmed(identity.repoBasename);
  const hasStrongIdentity = gitRemote !== undefined || bundleId !== undefined || packageName !== undefined;

  if (hasStrongIdentity) {
    if (gitRemote !== undefined) {
      const remoteMatches = candidates.filter(
        (c) => c.facts.originUrl !== null && c.facts.originUrl !== "" && gitRemotesMatch(gitRemote, c.facts.originUrl),
      );
      if (remoteMatches.length > 0) return pickBestIdentityMatch(identity, remoteMatches);
    }
    if (bundleId !== undefined) {
      const bundleMatches = candidates.filter((c) => c.facts.bundleId === bundleId);
      if (bundleMatches.length > 0) return pickBestIdentityMatch(identity, bundleMatches);
    }
    if (packageName !== undefined) {
      const pkgMatches = candidates.filter((c) => c.facts.packageName === packageName);
      if (pkgMatches.length > 0) return pickBestIdentityMatch(identity, pkgMatches);
    }
    return null;
  }

  if (repoBasename !== undefined) {
    const basenameMatches = candidates.filter((c) => c.facts.basename === repoBasename);
    return basenameMatches.length === 1 ? basenameMatches[0]! : null;
  }
  return null;
}

function readProductSupervisorLaneOrUndefined(lanesPath: string): string | undefined {
  const parsed = readJsonFile(lanesPath);
  const rawSup = jsonStringField(parsed, "supervisor");
  if (rawSup === null) return undefined;
  const migrated = migrateLegacyZcodeLane(rawSup.trim());
  return laneError("supervisor", migrated) === undefined ? migrated : undefined;
}

/**
 * Exports every local `ProductRegistration` whose members resolve to local
 * `ProjectRegistration` facts (plus `<productDir>/lanes.json` `supervisor` lane)
 * into `<paseoHome>/vault-runtime/config/products.json` using canonical repo
 * identity (zero raw host paths). Preserves remote Products from other hosts
 * whose primary project is not registered on this host.
 */
export function collectVaultProductsIntoRuntime(paseoHome: string): VaultProductEntry[] {
  const stateDir = vaultStateDir(paseoHome);
  const stateProductsDir = productsDir(stateDir);
  const stateProductsReal = existsSync(stateDir)
    ? assertContainedNonSymlinkEntry(realpathSync(stateDir), stateProductsDir, "dir", "products")
    : null;

  const runtimeProductsReal = assertContainedRuntimeEntry(paseoHome, VAULT_PRODUCTS_FILE, "file");
  let existingRuntimeProducts: VaultProductEntry[] = [];
  if (runtimeProductsReal !== null) {
    try {
      existingRuntimeProducts = parseVaultProductsFile(readFileSync(runtimeProductsReal, "utf8")).products;
    } catch {
      existingRuntimeProducts = [];
    }
  }

  if (stateProductsReal !== null) {
    for (const dirEntry of readdirSync(stateProductsReal, { withFileTypes: true })) {
      const prodDirReal = assertContainedNonSymlinkEntry(
        stateProductsReal,
        join(stateProductsDir, dirEntry.name),
        "dir",
        `products/${dirEntry.name}`,
      );
      if (prodDirReal === null) continue;
      assertContainedNonSymlinkEntry(
        prodDirReal,
        join(prodDirReal, "product.json"),
        "file",
        `products/${dirEntry.name}/product.json`,
      );
      assertContainedNonSymlinkEntry(
        prodDirReal,
        join(prodDirReal, "lanes.json"),
        "file",
        `products/${dirEntry.name}/lanes.json`,
      );
    }
  }

  const exportedBySlug = new Map<string, VaultProductEntry>();
  for (const product of listProductRegistrations(stateDir)) {
    const members: VaultProductMemberEntry[] = [];
    let allResolved = true;
    for (const member of product.members) {
      const reg = readProjectRegistration(stateDir, member.slug);
      if (reg === undefined) {
        allResolved = false;
        break;
      }
      const facts = inspectProjectRootFacts(reg.root);
      if (facts === null) {
        allResolved = false;
        break;
      }
      const identity: VaultProductMemberIdentity = {
        ...(facts.originUrl !== null && facts.originUrl !== "" ? { gitRemote: facts.originUrl } : {}),
        ...(facts.bundleId !== null && facts.bundleId !== "" ? { bundleId: facts.bundleId } : {}),
        ...(facts.packageName !== null && facts.packageName !== "" ? { packageName: facts.packageName } : {}),
        repoBasename: facts.basename,
        slugHint: member.slug,
      };
      members.push({
        identity,
        ...(member.role !== undefined ? { role: member.role } : {}),
        dependsOnHints: [...member.dependsOn],
        contractPaths: [...member.contractPaths],
        contractPolicy: "read-only",
      });
    }
    if (!allResolved) continue;

    const supervisorLane = readProductSupervisorLaneOrUndefined(productLanesPath(stateDir, product.slug));
    exportedBySlug.set(product.slug, {
      slug: product.slug,
      name: product.name,
      primarySlugHint: product.primaryProject,
      members,
      ...(supervisorLane !== undefined ? { supervisorLane } : {}),
    });
  }

  // Keep remote Products whose primary checkout is not locally registered here
  // (e.g. a partial-clone host pushing back via syncVault), while dropping
  // Products whose primary is registered locally and no longer grouped.
  const localRegisteredCandidates: LocalProductProjectCandidate[] = [];
  for (const reg of listProjectRegistrations(stateDir)) {
    const facts = inspectProjectRootFacts(reg.root);
    if (facts !== null) localRegisteredCandidates.push({ slug: reg.slug, root: facts.root, facts, registered: true });
  }
  for (const existing of existingRuntimeProducts) {
    if (exportedBySlug.has(existing.slug)) continue;
    const primaryMember = existing.members.find((m) => m.identity.slugHint === existing.primarySlugHint);
    const localPrimary =
      primaryMember !== undefined
        ? resolveVaultProductMemberIdentity(primaryMember.identity, localRegisteredCandidates)
        : null;
    if (localPrimary === null) {
      exportedBySlug.set(existing.slug, existing);
    }
  }

  const merged = [...exportedBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  if (merged.length > 0 || runtimeProductsReal !== null) {
    const payload: VaultProductsFile = { schemaVersion: 1, products: merged };
    writeRuntimeFile(paseoHome, VAULT_PRODUCTS_FILE, Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8"));
  }
  return merged;
}

function productTopologyEquals(
  existing: ProductRegistration,
  primaryProject: string,
  members: readonly ProductMember[],
): boolean {
  if (existing.primaryProject !== primaryProject || existing.members.length !== members.length) return false;
  for (let i = 0; i < members.length; i += 1) {
    const a = existing.members[i]!;
    const b = members[i]!;
    if (
      a.slug !== b.slug ||
      a.role !== b.role ||
      a.contractPolicy !== b.contractPolicy ||
      a.dependsOn.length !== b.dependsOn.length ||
      a.contractPaths.length !== b.contractPaths.length ||
      a.dependsOn.some((dep, idx) => dep !== b.dependsOn[idx]) ||
      a.contractPaths.some((p, idx) => p !== b.contractPaths[idx])
    ) {
      return false;
    }
  }
  return true;
}

function writeProductSupervisorLane(stateDir: string, productSlug: string, supervisorLane: string): void {
  const lanesRel = `products/${productSlug}/lanes.json`;
  const target = assertContainedStateWritableTarget(stateDir, lanesRel, lanesRel);
  const existing = readJsonFile(target) ?? {};
  const next: Record<string, unknown> = { ...existing, supervisor: supervisorLane };
  atomicJson(target, next);
}

/**
 * Hydrates `<paseoHome>/vault-runtime/config/products.json` into local
 * `<stateDir>/products/<slug>/product.json`, updates `project.json.productSlug`,
 * and restores `<productDir>/lanes.json` `supervisor` lane. Skips missing
 * remote members (or skips the Product with a warning when `primary` is absent
 * or conflicts) without failing hydration.
 */
export function hydrateVaultProductsFromRuntime(
  paseoHome: string,
  overwriteConfigs = false,
): VaultProductHydrationResult {
  if (assertContainedRuntimeRoot(paseoHome) === null) {
    return { hydratedProducts: [], skippedProducts: [], warnings: [] };
  }
  if (assertContainedRuntimeEntry(paseoHome, "config", "dir") === null) {
    return { hydratedProducts: [], skippedProducts: [], warnings: [] };
  }
  const runtimeProductsReal = assertContainedRuntimeEntry(paseoHome, VAULT_PRODUCTS_FILE, "file");
  if (runtimeProductsReal === null) {
    return { hydratedProducts: [], skippedProducts: [], warnings: [] };
  }

  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(readFileSync(runtimeProductsReal, "utf8"));
  } catch {
    return {
      hydratedProducts: [],
      skippedProducts: [],
      warnings: [`Skipped ${VAULT_PRODUCTS_FILE}: file is not valid JSON`],
    };
  }
  if (!isPlainRecord(rawParsed) || rawParsed.schemaVersion !== 1 || !Array.isArray(rawParsed.products)) {
    return {
      hydratedProducts: [],
      skippedProducts: [],
      warnings: [`Skipped ${VAULT_PRODUCTS_FILE}: expected schemaVersion 1 with a products array`],
    };
  }

  const stateDir = vaultStateDir(paseoHome);
  const candidates = collectLocalProductCandidates(paseoHome);
  const hydratedProducts: string[] = [];
  const skippedProducts: string[] = [];
  const warnings: string[] = [];
  const seenSlugs = new Set<string>();

  for (let i = 0; i < rawParsed.products.length; i += 1) {
    const rawEntry = rawParsed.products[i];
    let entry: VaultProductEntry;
    try {
      entry = parseVaultProductEntry(rawEntry, i);
    } catch (err) {
      const hintSlug = isPlainRecord(rawEntry) && typeof rawEntry.slug === "string" ? rawEntry.slug : `index-${i}`;
      skippedProducts.push(hintSlug);
      warnings.push(`Skipped vault product "${hintSlug}": ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    if (seenSlugs.has(entry.slug)) {
      warnings.push(`Skipped duplicate vault product "${entry.slug}"`);
      continue;
    }
    seenSlugs.add(entry.slug);

    assertContainedStateWritableTarget(stateDir, `products/${entry.slug}/product.json`, `products/${entry.slug}/product.json`);
    assertContainedStateWritableTarget(stateDir, `products/${entry.slug}/lanes.json`, `products/${entry.slug}/lanes.json`);

    const existingProduct = readProductRegistration(stateDir, entry.slug);
    if (existingProduct !== undefined && !overwriteConfigs) {
      if (entry.supervisorLane !== undefined && !existsSync(productLanesPath(stateDir, entry.slug))) {
        writeProductSupervisorLane(stateDir, entry.slug, entry.supervisorLane);
      }
      continue;
    }

    const matchedByHint = new Map<string, { memberEntry: VaultProductMemberEntry; candidate: LocalProductProjectCandidate }>();
    const usedLocalSlugs = new Set<string>();
    const unresolvedHints: string[] = [];
    let primaryConflictWarning: string | null = null;

    // Resolve primary first so primary gets first claim if candidates overlap,
    // then resolve remaining members in declaration order.
    const primaryEntry = entry.members.find((m) => m.identity.slugHint === entry.primarySlugHint)!;
    const orderedEntries = [primaryEntry, ...entry.members.filter((m) => m.identity.slugHint !== entry.primarySlugHint)];

    for (const memberEntry of orderedEntries) {
      const available = candidates.filter((c) => !usedLocalSlugs.has(c.slug));
      const match = resolveVaultProductMemberIdentity(memberEntry.identity, available);
      if (match === null) {
        unresolvedHints.push(memberEntry.identity.slugHint);
        continue;
      }

      const owningProduct = findProductByProject(stateDir, match.slug);
      const regProductSlug = readProjectRegistration(stateDir, match.slug)?.productSlug;
      const conflictSlug =
        owningProduct?.slug ??
        (regProductSlug !== undefined && regProductSlug !== "" ? regProductSlug : undefined);
      if (conflictSlug !== undefined && conflictSlug !== entry.slug) {
        if (memberEntry.identity.slugHint === entry.primarySlugHint) {
          primaryConflictWarning = `Product "${entry.slug}" skipped: primary project "${match.slug}" already belongs to Product "${conflictSlug}"`;
          break;
        }
        warnings.push(`Product "${entry.slug}": skipped member "${match.slug}" (already belongs to Product "${conflictSlug}")`);
        continue;
      }

      usedLocalSlugs.add(match.slug);
      matchedByHint.set(memberEntry.identity.slugHint, { memberEntry, candidate: match });
    }

    if (primaryConflictWarning !== null) {
      skippedProducts.push(entry.slug);
      warnings.push(primaryConflictWarning);
      continue;
    }

    const primaryMatch = matchedByHint.get(entry.primarySlugHint);
    if (primaryMatch === undefined) {
      skippedProducts.push(entry.slug);
      warnings.push(`Product "${entry.slug}" skipped: primary project "${entry.primarySlugHint}" is not cloned/registered locally`);
      continue;
    }

    if (unresolvedHints.length > 0) {
      warnings.push(`Product "${entry.slug}": skipped unresolved member(s): ${unresolvedHints.join(", ")}`);
    }

    const remappedMembers: ProductMember[] = [];
    for (const memberEntry of entry.members) {
      const matched = matchedByHint.get(memberEntry.identity.slugHint);
      if (matched === undefined) continue;
      const localSlug = matched.candidate.slug;
      const dependsOn: string[] = [];
      for (const depHint of memberEntry.dependsOnHints) {
        const depMatch = matchedByHint.get(depHint);
        if (depMatch === undefined) continue;
        const depSlug = depMatch.candidate.slug;
        if (depSlug !== localSlug && !dependsOn.includes(depSlug)) {
          dependsOn.push(depSlug);
        }
      }
      remappedMembers.push({
        slug: localSlug,
        ...(memberEntry.role !== undefined ? { role: memberEntry.role } : {}),
        dependsOn,
        contractPaths: [...memberEntry.contractPaths],
        contractPolicy: "read-only",
      });
    }

    try {
      validateProductMemberDependencies(remappedMembers);
    } catch (err) {
      skippedProducts.push(entry.slug);
      warnings.push(`Product "${entry.slug}" skipped: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    for (const matched of matchedByHint.values()) {
      assertContainedStateWritableTarget(
        stateDir,
        `projects/${matched.candidate.slug}/project.json`,
        `projects/${matched.candidate.slug}/project.json`,
      );
    }
    if (existingProduct !== undefined) {
      for (const oldMember of existingProduct.members) {
        if (usedLocalSlugs.has(oldMember.slug)) continue;
        assertContainedStateWritableTarget(
          stateDir,
          `projects/${oldMember.slug}/project.json`,
          `projects/${oldMember.slug}/project.json`,
        );
      }
    }

    const now = nowIso();
    const topologyChanged =
      existingProduct === undefined ||
      existingProduct.name !== entry.name ||
      !productTopologyEquals(existingProduct, primaryMatch.candidate.slug, remappedMembers);
    const nextProduct: ProductRegistration = {
      schemaVersion: 1,
      slug: entry.slug,
      name: entry.name,
      primaryProject: primaryMatch.candidate.slug,
      members: remappedMembers,
      topologyRevision:
        existingProduct === undefined
          ? 1
          : topologyChanged
            ? existingProduct.topologyRevision + 1
            : existingProduct.topologyRevision,
      ...(existingProduct?.supervisor !== undefined ? { supervisor: existingProduct.supervisor } : {}),
      ...(existingProduct?.workspaceId !== undefined ? { workspaceId: existingProduct.workspaceId } : {}),
      ...(existingProduct?.releasedSupervisors !== undefined ? { releasedSupervisors: existingProduct.releasedSupervisors } : {}),
      ...(existingProduct?.rotationState !== undefined ? { rotationState: existingProduct.rotationState } : {}),
      ...(existingProduct?.handoffRequestedAt !== undefined ? { handoffRequestedAt: existingProduct.handoffRequestedAt } : {}),
      createdAt: existingProduct?.createdAt ?? now,
      updatedAt: now,
    };

    // Clear removed members before writeProductRegistration so single-Product checks stay consistent.
    if (existingProduct !== undefined) {
      for (const oldMember of existingProduct.members) {
        if (usedLocalSlugs.has(oldMember.slug)) continue;
        const oldReg = readProjectRegistration(stateDir, oldMember.slug);
        if (oldReg !== undefined && oldReg.productSlug === entry.slug) {
          writeProjectRegistration(stateDir, oldMember.slug, {
            root: oldReg.root,
            productSlug: null,
            deliveredTopologyRevision: null,
          });
        }
      }
    }

    writeProductRegistration(stateDir, nextProduct);

    for (const matched of matchedByHint.values()) {
      const candidate = matched.candidate;
      if (!candidate.registered) {
        ensureProjectRegistered(stateDir, candidate.root);
      }
      writeProjectRegistration(stateDir, candidate.slug, {
        root: candidate.root,
        productSlug: entry.slug,
        supervisor: null,
      });
    }

    if (entry.supervisorLane !== undefined) {
      const prodLanesFile = productLanesPath(stateDir, entry.slug);
      if (overwriteConfigs || !existsSync(prodLanesFile)) {
        writeProductSupervisorLane(stateDir, entry.slug, entry.supervisorLane);
      }
    }

    hydratedProducts.push(entry.slug);
  }

  return { hydratedProducts, skippedProducts, warnings };
}
