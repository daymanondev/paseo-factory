/** Strictly read-only repository skill and MCP capability discovery with realpath containment and canonical SHA-256 digests. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isValidMcpName } from "./safe-id.ts";

export type RepoSkillSource = "claude" | "agents" | "codex" | "skills.json";
export type RepoMcpSourceFile = ".mcp.json" | ".pi/mcp.json";

export interface RepoSkillEntry {
  name: string;
  source: RepoSkillSource;
  path: string;
  realPath: string;
  skillMdPath: string;
  relativePath: string;
}

export interface RepoMcpDigestInput {
  command?: unknown;
  args?: unknown;
  env?: unknown;
  url?: unknown;
  serverUrl?: unknown;
  headers?: unknown;
}

export interface DiscoveredRepoMcp {
  name: string;
  sourceFile: RepoMcpSourceFile;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  serverUrl?: string;
  headers?: Record<string, string>;
  timeout?: number;
  enabled: boolean;
  sha256: string;
}

export interface RepoCapabilitiesSnapshot {
  skills: RepoSkillEntry[];
  mcpServers: DiscoveredRepoMcp[];
}

export interface RepoMcpInspection {
  entries: DiscoveredRepoMcp[];
  rawNames: string[];
  hasInvalidFile: boolean;
  hasSkippedEntries: boolean;
}

const MAX_SKILL_TREE_DEPTH = 32;
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const EXCLUDED_SKILL_NAMES = new Set([".git", "node_modules", ".DS_Store"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.getOwnPropertyNames(record)
    .map((key) => {
      const desc = Object.getOwnPropertyDescriptor(record, key);
      return desc?.enumerable ? ([key, desc.value] as const) : undefined;
    })
    .filter((entry): entry is readonly [string, unknown] => entry !== undefined && entry[1] !== undefined)
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}

export function computeRepoMcpSha256(entry: RepoMcpDigestInput): string {
  const safe = isPlainObject(entry) ? entry : {};
  const payload = {
    command: safe.command,
    args: safe.args,
    env: safe.env,
    url: safe.url,
    serverUrl: safe.serverUrl,
    headers: safe.headers,
  };
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function resolveRealRoot(projectRoot?: string): { resolvedRoot: string; realRoot: string } | null {
  if (!projectRoot || projectRoot.trim() === "") return null;
  const resolvedRoot = resolve(projectRoot);
  try {
    const realRoot = realpathSync(resolvedRoot);
    if (!statSync(realRoot).isDirectory()) return null;
    return { resolvedRoot, realRoot };
  } catch {
    return null;
  }
}

function isWithinRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

function toPosixRelative(fromRoot: string, targetPath: string): string {
  return relative(fromRoot, targetPath).split(sep).join("/");
}

function walkContainedSkillTree(
  dirPath: string,
  realRoot: string,
  visited: Set<string>,
  depth: number,
): boolean {
  if (depth > MAX_SKILL_TREE_DEPTH) return false;
  let realDir: string;
  try {
    realDir = realpathSync(dirPath);
    if (!isWithinRoot(realRoot, realDir)) return false;
    if (!statSync(realDir).isDirectory()) return false;
  } catch {
    return false;
  }
  if (visited.has(realDir)) return false;
  visited.add(realDir);
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (EXCLUDED_SKILL_NAMES.has(entry.name)) continue;
      if (!entry.isSymbolicLink() && !entry.isDirectory()) continue;
      const childPath = join(dirPath, entry.name);
      let realChild: string;
      let childStat;
      try {
        realChild = realpathSync(childPath);
        if (!isWithinRoot(realRoot, realChild)) return false;
        childStat = statSync(realChild);
      } catch {
        return false;
      }
      if (childStat.isDirectory()) {
        if (!walkContainedSkillTree(childPath, realRoot, visited, depth + 1)) return false;
      } else if (!childStat.isFile()) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    visited.delete(realDir);
  }
}

function validateContainedSkillDir(
  skillDir: string,
  resolvedRoot: string,
  realRoot: string,
): { path: string; realPath: string; skillMdPath: string; relativePath: string } | null {
  const resolvedSkillDir = resolve(skillDir);
  let realSkillDir: string;
  try {
    realSkillDir = realpathSync(resolvedSkillDir);
    if (!isWithinRoot(realRoot, realSkillDir)) return null;
    if (!statSync(realSkillDir).isDirectory()) return null;
  } catch {
    return null;
  }

  const skillMdPath = join(resolvedSkillDir, "SKILL.md");
  try {
    const realSkillMd = realpathSync(skillMdPath);
    if (!isWithinRoot(realRoot, realSkillMd)) return null;
    if (!statSync(realSkillMd).isFile()) return null;
  } catch {
    return null;
  }

  if (!walkContainedSkillTree(resolvedSkillDir, realRoot, new Set<string>(), 0)) {
    return null;
  }

  const relativePath = isWithinRoot(resolvedRoot, resolvedSkillDir)
    ? toPosixRelative(resolvedRoot, resolvedSkillDir)
    : toPosixRelative(realRoot, realSkillDir);

  return {
    path: resolvedSkillDir,
    realPath: realSkillDir,
    skillMdPath,
    relativePath,
  };
}

function isValidSkillName(name: string): boolean {
  return name !== "." && name !== ".." && SKILL_NAME_RE.test(name);
}

function scanSkillDirectoryRoot(
  skillsRoot: string,
  source: Exclude<RepoSkillSource, "skills.json">,
  resolvedRoot: string,
  realRoot: string,
  byName: Map<string, RepoSkillEntry>,
): void {
  if (!existsSync(skillsRoot)) return;
  let realSkillsRoot: string;
  try {
    realSkillsRoot = realpathSync(skillsRoot);
    if (!isWithinRoot(realRoot, realSkillsRoot)) return;
    if (!statSync(realSkillsRoot).isDirectory()) return;
  } catch {
    return;
  }

  let entries;
  try {
    entries = readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name));
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const name = entry.name;
    if (!isValidSkillName(name)) continue;
    if (byName.has(name)) continue;

    const validated = validateContainedSkillDir(join(skillsRoot, name), resolvedRoot, realRoot);
    if (!validated) continue;

    byName.set(name, {
      name,
      source,
      ...validated,
    });
  }
}

interface ManifestSkillCandidate {
  name?: string;
  path: string;
}

function parseSkillsManifestCandidates(doc: unknown): ManifestSkillCandidate[] {
  const candidates: ManifestSkillCandidate[] = [];
  const pushItem = (item: unknown, fallbackName?: string): void => {
    if (typeof item === "string") {
      if (item.trim() !== "") {
        candidates.push({ ...(fallbackName ? { name: fallbackName } : {}), path: item.trim() });
      }
      return;
    }
    if (!isPlainObject(item)) return;
    if (item.enabled === false || item.disabled === true) return;
    if (typeof item.path !== "string" || item.path.trim() === "") return;
    const explicitName = typeof item.name === "string" && item.name.trim() !== "" ? item.name.trim() : fallbackName;
    candidates.push({ ...(explicitName ? { name: explicitName } : {}), path: item.path.trim() });
  };

  if (Array.isArray(doc)) {
    for (const item of doc) pushItem(item);
    return candidates;
  }
  if (!isPlainObject(doc)) return candidates;
  if (Array.isArray(doc.skills)) {
    for (const item of doc.skills) pushItem(item);
    return candidates;
  }
  if (isPlainObject(doc.skills)) {
    for (const key of Object.getOwnPropertyNames(doc.skills).sort(compareCodeUnits)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      const desc = Object.getOwnPropertyDescriptor(doc.skills, key);
      if (!desc?.enumerable) continue;
      pushItem(desc.value, key);
    }
  }
  return candidates;
}

function scanSkillsManifest(
  resolvedRoot: string,
  realRoot: string,
  byName: Map<string, RepoSkillEntry>,
): void {
  const manifestPath = join(resolvedRoot, ".agents", "skills.json");
  let realManifest: string;
  try {
    realManifest = realpathSync(manifestPath);
    if (!isWithinRoot(realRoot, realManifest)) return;
    if (!statSync(realManifest).isFile()) return;
  } catch {
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(realManifest, "utf8"));
  } catch {
    return;
  }

  for (const candidate of parseSkillsManifestCandidates(parsed)) {
    let targetDir = resolve(resolvedRoot, candidate.path);
    if (basename(targetDir) === "SKILL.md") {
      try {
        if (statSync(targetDir).isFile()) {
          targetDir = dirname(targetDir);
        }
      } catch {
        continue;
      }
    }
    const validated = validateContainedSkillDir(targetDir, resolvedRoot, realRoot);
    if (!validated) continue;
    const name = candidate.name ?? basename(validated.path);
    if (!isValidSkillName(name)) continue;
    if (byName.has(name)) continue;

    byName.set(name, {
      name,
      source: "skills.json",
      ...validated,
    });
  }
}

export function discoverRepoSkills(projectRoot?: string): RepoSkillEntry[] {
  const root = resolveRealRoot(projectRoot);
  if (!root) return [];

  const byName = new Map<string, RepoSkillEntry>();
  scanSkillDirectoryRoot(join(root.resolvedRoot, ".claude", "skills"), "claude", root.resolvedRoot, root.realRoot, byName);
  scanSkillDirectoryRoot(join(root.resolvedRoot, ".agents", "skills"), "agents", root.resolvedRoot, root.realRoot, byName);
  scanSkillDirectoryRoot(join(root.resolvedRoot, ".codex", "skills"), "codex", root.resolvedRoot, root.realRoot, byName);
  scanSkillsManifest(root.resolvedRoot, root.realRoot, byName);

  return [...byName.values()].sort((a, b) => compareCodeUnits(a.name, b.name));
}

function extractStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined;
  const entries: Array<[string, string]> = [];
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc?.enumerable || typeof desc.value !== "string") continue;
    entries.push([key, desc.value]);
  }
  return Object.fromEntries(entries);
}

function isValidRepoMcpName(name: string): boolean {
  return isValidMcpName(name);
}

function parseRepoMcpFile(
  resolvedRoot: string,
  realRoot: string,
  sourceFile: RepoMcpSourceFile,
): { ok: true; entries: DiscoveredRepoMcp[]; rawNames: string[]; hasSkippedEntries: boolean; hasDisabledWithoutEnabledFalse: boolean } | { ok: false; missing: boolean } {
  const candidate = join(resolvedRoot, sourceFile);
  try {
    lstatSync(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, missing: code === "ENOENT" };
  }

  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
    if (!isWithinRoot(realRoot, realCandidate)) return { ok: false, missing: false };
    if (!statSync(realCandidate).isFile()) return { ok: false, missing: false };
  } catch {
    return { ok: false, missing: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(realCandidate, "utf8"));
  } catch {
    return { ok: false, missing: false };
  }

  if (!isPlainObject(parsed)) return { ok: false, missing: false };
  if (parsed.mcpServers === undefined) {
    return { ok: true, entries: [], rawNames: [], hasSkippedEntries: false, hasDisabledWithoutEnabledFalse: false };
  }
  if (!isPlainObject(parsed.mcpServers)) return { ok: false, missing: false };

  const entries: DiscoveredRepoMcp[] = [];
  const rawNames: string[] = [];
  let hasSkippedEntries = false;
  let hasDisabledWithoutEnabledFalse = false;
  const servers = parsed.mcpServers;
  for (const name of Object.getOwnPropertyNames(servers).sort(compareCodeUnits)) {
    const trimmedName = name.trim();
    if (
      trimmedName !== "" &&
      trimmedName !== "__proto__" &&
      trimmedName !== "constructor" &&
      trimmedName !== "prototype" &&
      !ASCII_CONTROL_RE.test(trimmedName)
    ) {
      rawNames.push(trimmedName);
    }
    if (!isValidRepoMcpName(name)) {
      hasSkippedEntries = true;
      continue;
    }
    const desc = Object.getOwnPropertyDescriptor(servers, name);
    if (!desc?.enumerable || !isPlainObject(desc.value)) {
      hasSkippedEntries = true;
      continue;
    }

    const raw = desc.value;
    const rawUrlValue = typeof raw.url === "string" && raw.url.trim() !== ""
      ? raw.url
      : typeof raw.serverUrl === "string" && raw.serverUrl.trim() !== ""
        ? raw.serverUrl
        : undefined;
    const rawServerUrl = typeof raw.serverUrl === "string" && raw.serverUrl.trim() !== ""
      ? raw.serverUrl
      : undefined;
    const rawCommand = typeof raw.command === "string" && raw.command.trim() !== ""
      ? raw.command
      : undefined;

    if (!rawUrlValue && !rawCommand) {
      hasSkippedEntries = true;
      continue;
    }

    const sha256 = computeRepoMcpSha256({
      command: raw.command,
      args: raw.args,
      env: raw.env,
      url: raw.url,
      serverUrl: raw.serverUrl,
      headers: raw.headers,
    });
    const enabled = raw.enabled !== false && raw.disabled !== true;
    // Pi 1.5.2 only honors `enabled: false` and still auto-executes entries with `disabled: true`.
    if (raw.disabled === true && raw.enabled !== false) {
      hasDisabledWithoutEnabledFalse = true;
    }
    const args = Array.isArray(raw.args)
      ? raw.args.filter((item): item is string => typeof item === "string")
      : undefined;
    const env = extractStringRecord(raw.env);
    const headers = extractStringRecord(raw.headers);
    const timeout = typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout > 0
      ? raw.timeout
      : undefined;

    entries.push({
      name,
      sourceFile,
      transport: rawUrlValue ? "http" : "stdio",
      ...(rawCommand !== undefined ? { command: rawCommand } : {}),
      ...(args !== undefined ? { args } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(rawUrlValue !== undefined ? { url: rawUrlValue } : {}),
      ...(rawServerUrl !== undefined ? { serverUrl: rawServerUrl } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      enabled,
      sha256,
    });
  }

  return { ok: true, entries, rawNames, hasSkippedEntries, hasDisabledWithoutEnabledFalse };
}

export function inspectRepoMcps(projectRoot?: string): RepoMcpInspection {
  if (!projectRoot || projectRoot.trim() === "") {
    return { entries: [], rawNames: [], hasInvalidFile: false, hasSkippedEntries: false };
  }
  const resolvedRoot = resolve(projectRoot);
  const root = resolveRealRoot(projectRoot);
  if (!root) {
    let hasInvalidFile = false;
    for (const sourceFile of [".mcp.json", ".pi/mcp.json"] as const) {
      try {
        lstatSync(join(resolvedRoot, sourceFile));
        hasInvalidFile = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          hasInvalidFile = true;
        }
      }
    }
    return { entries: [], rawNames: [], hasInvalidFile, hasSkippedEntries: false };
  }

  const byName = new Map<string, DiscoveredRepoMcp>();
  const rawNameSet = new Set<string>();
  let hasInvalidFile = false;
  let hasSkippedEntries = false;
  // Scan .mcp.json first, then .pi/mcp.json so .pi/mcp.json overrides on collision and cannot be masked.
  for (const sourceFile of [".mcp.json", ".pi/mcp.json"] as const) {
    const parsed = parseRepoMcpFile(root.resolvedRoot, root.realRoot, sourceFile);
    if (!parsed.ok) {
      if (!parsed.missing) hasInvalidFile = true;
      continue;
    }
    if (parsed.hasSkippedEntries) hasSkippedEntries = true;
    for (const rawName of parsed.rawNames) {
      rawNameSet.add(rawName);
    }
    for (const entry of parsed.entries) {
      byName.set(entry.name, entry);
    }
  }

  return {
    entries: [...byName.values()].sort((a, b) => compareCodeUnits(a.name, b.name)),
    rawNames: [...rawNameSet].sort(compareCodeUnits),
    hasInvalidFile,
    hasSkippedEntries,
  };
}

export function discoverRepoMcps(projectRoot?: string): DiscoveredRepoMcp[] {
  return inspectRepoMcps(projectRoot).entries;
}

export function discoverRepoCapabilities(projectRoot?: string): RepoCapabilitiesSnapshot {
  return {
    skills: discoverRepoSkills(projectRoot),
    mcpServers: discoverRepoMcps(projectRoot),
  };
}

export interface PiMcpFileInspection {
  exists: boolean;
  entries: DiscoveredRepoMcp[];
  hasInvalidFile: boolean;
  hasSkippedEntries: boolean;
  hasDisabledWithoutEnabledFalse: boolean;
}

export function inspectPiMcpFile(projectRoot?: string): PiMcpFileInspection {
  if (!projectRoot || projectRoot.trim() === "") {
    return { exists: false, entries: [], hasInvalidFile: false, hasSkippedEntries: false, hasDisabledWithoutEnabledFalse: false };
  }
  const resolvedRoot = resolve(projectRoot);
  const piMcpPath = join(resolvedRoot, ".pi", "mcp.json");
  try {
    lstatSync(piMcpPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, entries: [], hasInvalidFile: false, hasSkippedEntries: false, hasDisabledWithoutEnabledFalse: false };
    }
    return { exists: true, entries: [], hasInvalidFile: true, hasSkippedEntries: false, hasDisabledWithoutEnabledFalse: false };
  }

  const root = resolveRealRoot(projectRoot);
  if (!root) {
    return { exists: true, entries: [], hasInvalidFile: true, hasSkippedEntries: false, hasDisabledWithoutEnabledFalse: false };
  }

  const parsed = parseRepoMcpFile(root.resolvedRoot, root.realRoot, ".pi/mcp.json");
  if (!parsed.ok) {
    return { exists: true, entries: [], hasInvalidFile: true, hasSkippedEntries: false, hasDisabledWithoutEnabledFalse: false };
  }
  return {
    exists: true,
    entries: parsed.entries,
    hasInvalidFile: false,
    hasSkippedEntries: parsed.hasSkippedEntries,
    hasDisabledWithoutEnabledFalse: parsed.hasDisabledWithoutEnabledFalse,
  };
}

export function hasUntrustedPiMcp(
  projectRoot?: string,
  repoMcpTrust?: Record<string, { sha256: string }>,
): boolean {
  if (!projectRoot || projectRoot.trim() === "") return false;
  const resolvedRoot = resolve(projectRoot);
  const piMcpPath = join(resolvedRoot, ".pi", "mcp.json");
  try {
    lstatSync(piMcpPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return true;
  }

  const root = resolveRealRoot(projectRoot);
  if (!root) return true;

  const parsed = parseRepoMcpFile(root.resolvedRoot, root.realRoot, ".pi/mcp.json");
  if (!parsed.ok) return !parsed.missing;
  if (parsed.hasSkippedEntries) return true;

  for (const entry of parsed.entries) {
    if (!entry.enabled) continue;
    const trust = repoMcpTrust && Object.hasOwn(repoMcpTrust, entry.name)
      ? repoMcpTrust[entry.name]
      : undefined;
    if (!trust || trust.sha256 !== entry.sha256) {
      return true;
    }
  }

  return false;
}
