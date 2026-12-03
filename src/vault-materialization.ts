import { readSkillPackStore, mergeSkillPackStores } from './skill-packs.ts';
import { atomicJson } from './json-store.ts';
import { collectHelperMcpVault, hydrateHelperMcpVault } from "./helper-mcp-vault.ts";
import { ensureProviderSkillSymlinks } from "./companion-tools.ts";
import { FactoryError } from "./errors.ts";
import { LedgerAdmission } from "./history-admission.ts";
import { mergeLaneProfilesFiles, projectLanesPath, readLaneProfilesFile } from "./lanes.ts";
import type { LaneProfile, LaneProfilesFile } from "./lanes.ts";
import { listProjectRegistrations, discoverProjects, resolveProject } from "./project.ts";
import { safeId } from "./safe-id.ts";
import {
  hydrateProjectSettingsFromVault,
  parseVaultProjectSettings,
  projectSettingsPath,
  readProjectSettings,
} from "./project-settings.ts";
import { vaultStateDir, sharedSecretExists, SHARED_SECRET_FILES, STORE_DEFAULTS_FILE, loadVaultConfig } from "./vault-config.ts";
import type { VaultRuntimeEnv, VaultStoreDefaults } from "./vault-config.ts";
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
  const visitSkillTree = (skillDir: string, skillName: string, relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(skillDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".DS_Store" || entry.name === "__pycache__" || entry.name === ".venv") {
        continue;
      }
      const fullPath = join(skillDir, entry.name);
      const childRel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      let st;
      try {
        st = statSync(fullPath);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        visitSkillTree(fullPath, skillName, childRel);
      } else if (st.isFile() && st.size <= 512 * 1024) {
        writeRuntimeFile(paseoHome, `config/skills/${skillName}/${childRel}`, readFileSync(fullPath));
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
    try {
      if (!statSync(skillDir).isDirectory()) continue;
      if (!existsSync(join(skillDir, "SKILL.md"))) continue;
    } catch {
      continue;
    }
    visitSkillTree(skillDir, name, "");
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
          const destLockPath = assertContainedStateWritableTarget(userHome, ".agents/.skill-lock.json", ".agents/.skill-lock.json");
          return overwriteConfigs || !existsSync(destLockPath) ? { src: runtimeLockReal, dest: destLockPath } : null;
        })()
      : null;

  const materializedSkills: string[] = [];
  const skillCopies: Array<{ src: string; dest: string }> = [];
  if (runtimeSkillsReal !== null) {
    const collectContainedSkillFiles = (parentReal: string, skillName: string, relDir: string): void => {
      for (const entry of readdirSync(parentReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const childRel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
        const label = `config/skills/${skillName}/${childRel}`;
        const fullPath = join(parentReal, entry.name);
        const st = lstatSync(fullPath, { throwIfNoEntry: false });
        if (st === undefined) continue;
        if (st.isSymbolicLink()) {
          throw new FactoryError("vault-invalid-path", `refusing symlink at "${label}"`);
        }
        if (st.isDirectory()) {
          if (entry.name === ".git") continue;
          const dirReal = assertContainedNonSymlinkEntry(parentReal, fullPath, "dir", label);
          if (dirReal !== null) collectContainedSkillFiles(dirReal, skillName, childRel);
        } else if (st.isFile()) {
          const fileReal = assertContainedNonSymlinkEntry(parentReal, fullPath, "file", label);
          if (fileReal === null) continue;
          const destPath = assertContainedStateWritableTarget(userHome, `.agents/skills/${skillName}/${childRel}`, `.agents/skills/${skillName}/${childRel}`);
          if (overwriteConfigs || !existsSync(destPath)) {
            skillCopies.push({ src: fileReal, dest: destPath });
          }
        } else {
          throw new FactoryError("vault-invalid-path", `refusing non-regular entry at "${label}"`);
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
      );
      if (srcSkillReal === null) continue;
      collectContainedSkillFiles(srcSkillReal, skillName, "");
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
): void {
  const runtimeRootReal = assertContainedRuntimeRoot(paseoHome);
  const manifest = readContainedRuntimeVaultManifest(paseoHome);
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
  options?: { userHome?: string; projectDir?: string; appKey?: string },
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
  materializeConfigsFromRuntime(paseoHome, overwriteConfigs, options);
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

export function parseKeystoreProperties(propsPath: string): { storePassword?: string; keyPassword?: string; keyAlias?: string } {
  const out: { storePassword?: string; keyPassword?: string; keyAlias?: string } = {};
  for (const rawLine of readFileSync(propsPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (val === "") continue;
    if (key === "storePassword" || key === "keyPassword" || key === "keyAlias") {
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

  const keystorePath = firstExistingFile([
    manifestKeystore,
    join(effectiveRoot, "android", "app", "release.keystore"),
    join(effectiveRoot, "android", "release.keystore"),
    join(effectiveRoot, "release.keystore"),
  ]);
  const keystorePropertiesPath = firstExistingFile([
    keystorePath !== null ? join(dirname(keystorePath), "keystore.properties") : null,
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
