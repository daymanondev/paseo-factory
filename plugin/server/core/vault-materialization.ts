import { readSkillPackStore, mergeSkillPackStores } from './skill-packs.ts';
import { atomicJson } from './json-store.ts';
import { collectHelperMcpVault, hydrateHelperMcpVault } from "./helper-mcp-vault.ts";
import { ensureProviderSkillSymlinks } from "./companion-tools.ts";
import { FactoryError } from "./errors.ts";
import { LedgerAdmission } from "./history-admission.ts";
import { mergeLaneProfilesFiles, projectLanesPath, readLaneProfilesFile } from "./lanes.ts";
import type { LaneProfile, LaneProfilesFile } from "./lanes.ts";
import { listProjectRegistrations, discoverProjects, resolveProject } from "./project.ts";
import { vaultStateDir, sharedSecretExists, SHARED_SECRET_FILES, STORE_DEFAULTS_FILE, loadVaultConfig } from "./vault-config.ts";
import type { VaultRuntimeEnv, VaultStoreDefaults } from "./vault-config.ts";
import { unsealVaultBuffer, resolveVaultPassphrase } from "./vault-envelope.ts";
import { expandImportPath } from "./vault-secrets.ts";
import { buildVaultPath } from "./vault-transport.ts";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdirSync, chmodSync, writeFileSync, readdirSync, existsSync, copyFileSync, statSync, renameSync, rmSync } from "node:fs";
import { join, basename, isAbsolute, resolve as resolvePath, dirname } from "node:path";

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
  const written: string[] = [];
  for (const rel of walkFiles(treeRoot, isProjectDesignVaultPath)) {
    writeRuntimeFile(paseoHome, rel, unsealVaultBuffer(readFileSync(join(treeRoot, rel)), passphrase));
    written.push(rel);
  }
  return written.sort();
}

/** Writes one unsealed vault file under `<paseoHome>/vault-runtime/` — `0o600` (+ `0o700` dirs) under `secrets/` and `store-defaults.json`, `0o400` read-only under `store-memory/`. */
export function writeRuntimeFile(paseoHome: string, vaultPath: string, data: Buffer): void {
  assertSafeVaultPath(vaultPath);
  if (isProjectDesignVaultPath(vaultPath)) throw new FactoryError('vault-project-design-excluded', 'Project designs belong in the Project repository');
  const runtimeRoot = join(paseoHome, "vault-runtime");
  mkdirSync(runtimeRoot, { recursive: true });
  const segments = vaultPath.split("/");
  const isPrivateDir = segments[0] === "secrets" || segments[0] === "store-memory";
  let acc = runtimeRoot;
  let insidePrivate = false;
  for (const segment of segments.slice(0, -1)) {
    acc = join(acc, segment);
    insidePrivate = insidePrivate || isPrivateDir;
    mkdirSync(acc, { recursive: true });
    if (insidePrivate) chmodSync(acc, 0o700);
  }
  const target = join(runtimeRoot, vaultPath);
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
export function assertSafeVaultPath(vaultPath: string): void {
  const segments = vaultPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new FactoryError("vault-invalid-path", `refusing unsafe vault path "${vaultPath}"`);
  }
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
  try {
    return parseVaultManifest(readFileSync(join(root, "vault.manifest.json"), "utf8"));
  } catch (err) {
    if (err instanceof FactoryError && err.code === "corrupted-vault-manifest") throw err;
    return {}; // ENOENT and read damage degrade to no routing, never a crash
  }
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
  const storeManifest = readJsonFile(join(resolved.root, ".store-release", "manifest.json"));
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
  // `.worktreeinclude` itself is machine-local (it names local secret paths), so
  // it hides in the exclude alongside the files it lists — otherwise the tree
  // dirties on the very file that keeps it clean.
  appendUniqueLines(join(gitCommonDir, "info", "exclude"), [...relPaths, ".worktreeinclude"]);
  appendUniqueLines(join(projectRoot, ".worktreeinclude"), relPaths);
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
  const appSecrets = join(paseoHome, "vault-runtime", "secrets", "apps", canonicalAppKey);
  const written: string[] = [];
  for (const target of APP_FILE_TARGETS) {
    const source = join(appSecrets, target.vaultFile);
    if (!existsSync(source)) continue;
    let data: Buffer;
    if (target.vaultFile === "signing.json") {
      const rendered = renderKeystoreProperties(readJsonFile(source));
      if (rendered === null) continue; // a damaged signing.json skips its file, never fails the hydration
      data = Buffer.from(rendered, "utf8");
    } else {
      data = readFileSync(source);
    }
    const dest = join(projectRoot, target.projectRel);
    mkdirSync(dirname(dest), { recursive: true });
    writeAtomicRuntimeFile(dest, data, 0o600);
    written.push(target.projectRel);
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
    canonicalAppKey = trimmed;
  } else {
    const manifest = readVaultManifestAt(join(paseoHome, "vault-runtime"));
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
  const runtimeSkillsDir = join(paseoHome, "vault-runtime", "config", "skills");
  const runtimeLockPath = join(paseoHome, "vault-runtime", "config", "skill-lock.json");
  if (existsSync(runtimeLockPath)) {
    const destLockPath = join(userHome, ".agents", ".skill-lock.json");
    if (overwriteConfigs || !existsSync(destLockPath)) {
      mkdirSync(dirname(destLockPath), { recursive: true });
      copyFileSync(runtimeLockPath, destLockPath);
    }
  }
  if (!existsSync(runtimeSkillsDir)) return [];

  const agentsSkillsDir = join(userHome, ".agents", "skills");
  const materializedSkills: string[] = [];
  let skillNames: string[] = [];
  try {
    skillNames = readdirSync(runtimeSkillsDir).sort();
  } catch {
    return [];
  }
  for (const skillName of skillNames) {
    if (skillName.startsWith(".") || /^impeccable/i.test(skillName)) continue;
    const srcSkillDir = join(runtimeSkillsDir, skillName);
    try {
      if (!statSync(srcSkillDir).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const rel of walkFiles(srcSkillDir, () => false)) {
      const src = join(srcSkillDir, rel);
      const dest = join(agentsSkillsDir, skillName, rel);
      if (!overwriteConfigs && existsSync(dest)) continue;
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
    }
    materializedSkills.push(skillName);
  }
  if (materializedSkills.length > 0) {
    ensureProviderSkillSymlinks(userHome);
  }
  return materializedSkills;
}

export function collectLocalStateIntoRuntime(paseoHome: string, options?: { userHome?: string }): void {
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
    const runtimeProfilesPath = join(paseoHome, "vault-runtime", "config", "profiles.json");
    const existing = readLaneProfilesCacheOrNull(runtimeProfilesPath) ?? { profiles: {} };
    const merged = mergeLaneProfilesFiles(existing, local, { preferRemote: true });
    writeRuntimeFile(paseoHome, "config/profiles.json", Buffer.from(`${JSON.stringify(merged, null, 2)}\n`, "utf8"));
  }

  if (existsSync(join(stateDir, 'skill-packs.json'))) {
    const local = readSkillPackStore(stateDir);
    const runtimeDir = join(paseoHome, 'vault-runtime', 'config');
    let existing = { packs: {} };
    try { existing = readSkillPackStore(runtimeDir); } catch { /* rebuild damaged cache from durable local state */ }
    const merged = mergeSkillPackStores(existing, local, true);
    writeRuntimeFile(paseoHome, 'config/skill-packs.json', Buffer.from(JSON.stringify(merged, null, 2) + '\n'));
  }

  const localEye = join(stateDir, "eye.json");
  if (existsSync(localEye) && !sharedSecretExists(paseoHome, SHARED_SECRET_FILES.eyeConfig)) {
    writeRuntimeFile(paseoHome, `secrets/shared/${SHARED_SECRET_FILES.eyeConfig}`, readFileSync(localEye));
  }

  const localStoreDefaults = join(stateDir, STORE_DEFAULTS_FILE);
  const runtimeStoreDefaults = storeDefaultsPath(paseoHome);
  if (existsSync(localStoreDefaults) && !existsSync(runtimeStoreDefaults)) {
    const parsedDefaults = parseStoreDefaults(readFileSync(localStoreDefaults, "utf8"), localStoreDefaults);
    writeRuntimeFile(paseoHome, STORE_DEFAULTS_FILE, Buffer.from(`${JSON.stringify(parsedDefaults, null, 2)}\n`, "utf8"));
  } else if (existsSync(runtimeStoreDefaults)) {
    chmodSync(runtimeStoreDefaults, 0o600);
  }

  const localStoreMemoryDir = join(stateDir, STORE_MEMORY_DIR);
  const localLessonsPath = join(localStoreMemoryDir, "lessons.md");
  const runtimeLessonsPath = storeLessonsPath(paseoHome);
  if (existsSync(localLessonsPath) && !existsSync(runtimeLessonsPath)) {
    const lessonsText = readFileSync(localLessonsPath, "utf8");
    assertStoreLessonsWithinLimit(lessonsText, localLessonsPath);
    writeRuntimeFile(paseoHome, `${STORE_MEMORY_DIR}/lessons.md`, Buffer.from(lessonsText, "utf8"));
  } else if (existsSync(runtimeLessonsPath)) {
    assertStoreLessonsWithinLimit(readFileSync(runtimeLessonsPath, "utf8"), runtimeLessonsPath);
    chmodSync(runtimeLessonsPath, 0o400);
  }
  const localAppsMemoryDir = join(localStoreMemoryDir, "apps");
  if (existsSync(localAppsMemoryDir)) {
    for (const file of walkFiles(localAppsMemoryDir, () => false)) {
      const vaultRel = `${STORE_MEMORY_DIR}/apps/${file}`;
      if (!existsSync(join(paseoHome, "vault-runtime", vaultRel))) {
        writeRuntimeFile(paseoHome, vaultRel, readFileSync(join(localAppsMemoryDir, file)));
      }
    }
  }
  const runtimeAppsMemoryDir = join(storeMemoryDir(paseoHome), "apps");
  if (existsSync(runtimeAppsMemoryDir)) {
    for (const file of walkFiles(runtimeAppsMemoryDir, () => false)) {
      chmodSync(join(runtimeAppsMemoryDir, file), 0o400);
    }
  }

  const config = loadVaultConfig(paseoHome);
  const passphrase = resolveVaultPassphrase(config?.passphrase);
  const envAscPath = process.env.ASC_KEY_PATH?.trim();
  if (envAscPath && !sharedSecretExists(paseoHome, SHARED_SECRET_FILES.ascKey)) {
    const expanded = expandImportPath(envAscPath);
    if (existsSync(expanded)) {
      writeRuntimeFile(paseoHome, `secrets/shared/${SHARED_SECRET_FILES.ascKey}`, unsealVaultBuffer(readFileSync(expanded), passphrase));
    }
  }
  const envGplayPath = process.env.GPLAY_KEY_PATH?.trim();
  if (envGplayPath && !sharedSecretExists(paseoHome, SHARED_SECRET_FILES.gplayServiceAccount)) {
    const expanded = expandImportPath(envGplayPath);
    if (existsSync(expanded)) {
      writeRuntimeFile(paseoHome, `secrets/shared/${SHARED_SECRET_FILES.gplayServiceAccount}`, unsealVaultBuffer(readFileSync(expanded), passphrase));
    }
  }

  const runtimeRoot = join(paseoHome, "vault-runtime");
  const vaultDir = join(paseoHome, "vault");
  const manifest = existsSync(join(runtimeRoot, "vault.manifest.json"))
    ? readVaultManifestAt(runtimeRoot)
    : readVaultManifestAt(vaultDir);
  let manifestUpdated = false;
  const seenRoots = new Set<string>();

  for (const candidateRoot of collectCandidateProjectRoots(paseoHome)) {
    const facts = inspectProjectRootFacts(candidateRoot);
    if (facts === null || seenRoots.has(facts.root)) continue;
    seenRoots.add(facts.root);
    const storeManifestPath = join(facts.root, ".store-release", "manifest.json");
    const hasStoreManifest = existsSync(storeManifestPath);
    // The per-Project lanes.json override rides the same per-app routing as
    // store manifests (v0.0.38, ADR 0026 §4): keyed by canonical app key so
    // another machine's DIFFERENT local slug still finds its checkout.
    const projectLanes = projectLanesPath(stateDir, facts.slug);
    const hasProjectLanes = existsSync(projectLanes);
    if (!hasStoreManifest && !hasProjectLanes) continue;

    let canonicalAppKey = matchManifestAppKey(manifest, facts);
    if (canonicalAppKey === null && hasStoreManifest) {
      const storeManifestObj = readJsonFile(storeManifestPath);
      canonicalAppKey = jsonStringField(storeManifestObj, "appKey") ?? facts.basename;
    }
    if (canonicalAppKey === null) canonicalAppKey = facts.basename;
    assertSafeVaultAppKey(canonicalAppKey);

    if (hasStoreManifest) {
      writeRuntimeFile(paseoHome, `config/apps/${canonicalAppKey}/store-manifest.json`, readFileSync(storeManifestPath));
    }
    if (hasProjectLanes) {
      writeRuntimeFile(paseoHome, `config/apps/${canonicalAppKey}/lanes.json`, readFileSync(projectLanes));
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
  const runtimeConfigDir = join(paseoHome, "vault-runtime", "config");
  hydrateHelperMcpVault({ stateDir: vaultStateDir(paseoHome), userHome: resolveVaultUserHome(paseoHome, options?.userHome) }, join(paseoHome, "vault-runtime"), overwriteConfigs);
  materializeVaultSkillsFromRuntime(paseoHome, overwriteConfigs, options?.userHome);
  const targets: ReadonlyArray<{ src: string; dest: string }> = [
    { src: join(runtimeConfigDir, "lanes.json"), dest: join(vaultStateDir(paseoHome), "lanes.json") },
  ];
  for (const { src, dest } of targets) {
    if (!existsSync(src)) continue;
    if (!overwriteConfigs && existsSync(dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
  }

  // Lane profiles: a key-level merge, never a blind copy — the local file's
  // own newer edits survive a hydration that carries an older remote copy.
  const stateDir = vaultStateDir(paseoHome);
  const runtimeProfiles = join(runtimeConfigDir, "profiles.json");
  if (existsSync(runtimeProfiles)) {
    const local = readLaneProfilesFile(stateDir); // a damaged local file is a named refusal, never silently replaced
    const remote = readLaneProfilesCacheOrNull(runtimeProfiles);
    if (remote !== null) {
      const merged = mergeLaneProfilesFiles(local, remote, { preferRemote: overwriteConfigs });
      mkdirSync(dirname(join(stateDir, "profiles.json")), { recursive: true });
      writeFileSync(join(stateDir, "profiles.json"), `${JSON.stringify(merged, null, 2)}\n`);
    }
  }

  if (existsSync(join(runtimeConfigDir, 'skill-packs.json'))) {
    const local = readSkillPackStore(stateDir);
    try {
      const remote = readSkillPackStore(runtimeConfigDir);
      atomicJson(join(stateDir, 'skill-packs.json'), mergeSkillPackStores(local, remote, overwriteConfigs));
    } catch (error) {
      if (!(error instanceof FactoryError) || error.code !== 'skill-packs-invalid') throw error;
      // A damaged remote cache cannot erase the local registry.
    }
  }

  // Per-app lanes overrides: route each staged canonical key back to its
  // local Project and materialize the override beside its own state tree.
  if (existsSync(join(runtimeConfigDir, "apps"))) {
    const manifest = readVaultManifestAt(join(paseoHome, "vault-runtime"));
    for (const app of resolveVaultApps(paseoHome, manifest)) {
      if (app.projectSlug === null) continue; // no local checkout behind this key on this machine
      const src = join(runtimeConfigDir, "apps", app.canonicalAppKey, "lanes.json");
      if (!existsSync(src)) continue;
      const dest = projectLanesPath(stateDir, app.projectSlug);
      if (!overwriteConfigs && existsSync(dest)) continue;
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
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
    const manifest = readVaultManifestAt(join(paseoHome, "vault-runtime"));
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
  const runtimeRoot = join(paseoHome, "vault-runtime");
  mkdirSync(runtimeRoot, { recursive: true });
  const target = join(runtimeRoot, "env.json");
  writeAtomicRuntimeFile(target, `${JSON.stringify(buildVaultRuntimeEnv(paseoHome), null, 2)}\n`, 0o600);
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
  const shared = join(paseoHome, "vault-runtime", "secrets", "shared");
  const env: VaultRuntimeEnv = {};
  const ascKey = join(shared, SHARED_SECRET_FILES.ascKey);
  if (existsSync(ascKey)) env.ASC_KEY_PATH = ascKey;
  const ascCredentials = readJsonFile(join(shared, SHARED_SECRET_FILES.ascCredentials));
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
  const gplay = join(shared, SHARED_SECRET_FILES.gplayServiceAccount);
  if (existsSync(gplay)) env.GPLAY_KEY_PATH = gplay;
  for (const canonicalAppKey of hydratedAppKeys(paseoHome)) {
    const appSecrets = join(paseoHome, "vault-runtime", "secrets", "apps", canonicalAppKey);
    if (env.RELEASE_LAB_KEYSTORE_STOREPASS === undefined) {
      const signing = readJsonFile(join(appSecrets, "signing.json"));
      const storePass = jsonStringField(signing, "storePassword") ?? jsonStringField(signing, "storePass");
      if (storePass !== null) env.RELEASE_LAB_KEYSTORE_STOREPASS = storePass;
    }
    if (env.FIREBASE_PROJECT_ID === undefined) {
      const googleServices = readJsonFile(join(appSecrets, "google-services.json"));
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
  const runtimeRoot = join(paseoHome, "vault-runtime");
  const vaultRoot = join(paseoHome, "vault");
  const root = existsSync(join(runtimeRoot, "vault.manifest.json")) ? runtimeRoot : vaultRoot;
  try {
    return readVaultManifestAt(root);
  } catch {
    return {};
  }
}

/** Per-app secret inventory under `<paseoHome>/vault-runtime/secrets/apps/`, enriched with manifest metadata. */
export function readVaultAppSummaries(paseoHome: string): VaultAppSummary[] {
  const manifest = safeReadVaultManifest(paseoHome);
  return hydratedAppKeys(paseoHome).map((appKey) => {
    const appDir = join(paseoHome, "vault-runtime", "secrets", "apps", appKey);
    const meta = Object.hasOwn(manifest, appKey) ? manifest[appKey] : undefined;
    return {
      appKey,
      keystore: existsSync(join(appDir, "release.keystore")),
      signing: existsSync(join(appDir, "signing.json")),
      googleServices: existsSync(join(appDir, "google-services.json")),
      googleServiceInfoPlist: existsSync(join(appDir, "GoogleService-Info.plist")),
      envLocal: existsSync(join(appDir, ".env.local")),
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
  const storeManifest = readJsonFile(join(effectiveRoot, ".store-release", "manifest.json"));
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
  const disk = readJsonFile(join(paseoHome, "vault-runtime", "env.json"));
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
  try {
    return readdirSync(join(paseoHome, "vault-runtime", "secrets", "apps"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return []; // no apps dir yet — nothing hydrated
  }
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
  const target = storeDefaultsPath(paseoHome);
  let raw: string;
  try {
    raw = readFileSync(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  return parseStoreDefaults(raw, target);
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
  try {
    return readFileSync(storeLessonsPath(paseoHome), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export function writeStoreLessons(paseoHome: string, content: string): string {
  assertStoreLessonsWithinLimit(content);
  return LedgerAdmission.stateMutation(vaultStateDir(paseoHome), () => {
    writeRuntimeFile(paseoHome, `${STORE_MEMORY_DIR}/lessons.md`, Buffer.from(content, "utf8"));
    return storeLessonsPath(paseoHome);
  });
}

export function readStoreAppNotebook(paseoHome: string, canonicalAppKey: string): string | null {
  const target = storeAppNotebookPath(paseoHome, canonicalAppKey);
  try {
    return readFileSync(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export function writeStoreAppNotebook(paseoHome: string, canonicalAppKey: string, content: string): string {
  const target = storeAppNotebookPath(paseoHome, canonicalAppKey);
  const key = canonicalAppKey.trim();
  return LedgerAdmission.stateMutation(vaultStateDir(paseoHome), () => {
    writeRuntimeFile(paseoHome, `${STORE_MEMORY_DIR}/apps/${key}.md`, Buffer.from(content, "utf8"));
    return target;
  });
}
