/**
 * Pure Node enforcement logic for Antigravity (`agy`) PreToolUse hook (`call_mcp_tool`
 * and `READ_TOOL_NAMES`). Zero top-level FS calls; bundled as a self-contained CJS
 * closure into `plugin/bin/agy-pre-tool-hook.mjs` via `scripts/generate-policies.mjs`.
 */
import { resolveStoreReleaseCapability } from "./store-release-capability.ts";
import { isDesktopControlTool, isStoreUiCommand, STORE_UI_DENIAL } from "./store-ui-policy.ts";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AGY_HELPER_CODEMODE_KEY,
  AGY_HELPER_CODEMODE_SERVER_NAME,
  agyHelperMcpServerName,
  resolveAgyPluginsDir,
} from "./agy-home.ts";
import { PEER_DISPOSITIONS, type PeerDisposition } from "./events.ts";
import {
  NATIVE_PASSTHROUGH_MCPS,
  discoverHelperMcps,
  resolvePeerHelperMcpPartitions,
} from "./helper-mcp-sync.ts";
import { projectLedgerStreams } from "./ledger-project.ts";
import { readProjectRegistration, resolveProject } from "./project.ts";
import { readProjectSettings } from "./project-settings.ts";
import { discoverRepoSkills, inspectRepoMcps } from "./repo-capabilities.ts";
import type { RepoSkillEntry } from "./repo-capabilities.ts";
import { resolveRoleSkillsForProject, SLP_ROLE_SKILLS } from "./skill-hub.ts";

export interface AgyHookContractContext {
  disposition?: string;
  skills?: unknown[];
  workspace?: string;
  worktree?: string;
}

export interface AgyHookContext {
  stateDir: string;
  seat: string;
  projectRoot?: string;
  explicitProjectRoot?: string;
  corrProjectRoot?: string;
  projectSlug?: string;
  task?: string;
  payloadCwd?: string;
  workspacePath?: string;
  userHome?: string;
  agyPluginsDir?: string;
  disposition?: string;
  contract?: AgyHookContractContext | null;
}

export interface AgyPolicyDecision {
  decision: "allow" | "deny";
  reason?: string;
}

export function parseAgyToolInput(rawInput: unknown): Record<string, unknown> {
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)
    ? (rawInput as Record<string, unknown>)
    : {};
}

const VALID_DISPOSITIONS = new Set<PeerDisposition>(PEER_DISPOSITIONS);
const SKILL_DIR_PATTERN =
  /(?:^|[\\/])(?:\.claude|\.agents|\.codex|\.pi[\\/]agent|\.gemini[\\/](?:config|antigravity(?:[\\/]builtin)?))[\\/]skills[\\/]([^\\/]+)(?:[\\/]|$)/;

function parseDisposition(value: unknown): PeerDisposition | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return VALID_DISPOSITIONS.has(trimmed as PeerDisposition) ? (trimmed as PeerDisposition) : undefined;
}

interface WorktreeRef {
  slug: string;
  root: string;
}

function matchStateDirWorktree(stateDir: string, candidate: string | undefined): WorktreeRef | undefined {
  if (!stateDir || stateDir.trim() === "" || !candidate || candidate.trim() === "") return undefined;
  const projectsDirLex = resolve(stateDir, "projects");
  const projectsDirReal = realpathWithFallback(projectsDirLex);
  const candidateLex = resolve(candidate);
  const candidateReal = realpathWithFallback(candidateLex);

  const parseRel = (projectsBase: string, target: string): { slug: string; task: string } | undefined => {
    const rel = relative(projectsBase, target).split(sep).join("/");
    if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return undefined;
    const parts = rel.split("/");
    const slug = parts[0] ?? "";
    const task = parts[2] ?? "";
    if (
      parts.length >= 3 &&
      parts[1] === "worktrees" &&
      slug !== "" &&
      slug !== "." &&
      slug !== ".." &&
      task !== "" &&
      task !== "." &&
      task !== ".."
    ) {
      return { slug, task };
    }
    return undefined;
  };

  const matched = parseRel(projectsDirLex, candidateLex) ?? parseRel(projectsDirReal, candidateReal);
  if (!matched) return undefined;

  const stateDirRoot = join(projectsDirLex, matched.slug, "worktrees", matched.task);
  const realWorktreeRoot = realpathWithFallback(stateDirRoot);
  if (!isEqualOrInside(projectsDirReal, realWorktreeRoot)) return undefined;
  if (realpathWithFallback(join(projectsDirReal, matched.slug, "worktrees", matched.task)) !== realWorktreeRoot) {
    return undefined;
  }

  return { slug: matched.slug, root: stateDirRoot };
}

function extractProjectWorktreeRoot(
  stateDir: string,
  candidate: string | undefined,
  expectedSlug?: string,
): string | undefined {
  const ref = matchStateDirWorktree(stateDir, candidate);
  if (!ref) return undefined;
  if (expectedSlug && ref.slug !== expectedSlug) return undefined;
  return ref.root;
}

function extractWorktreeProjectSlug(stateDir: string, candidate: string | undefined): string | undefined {
  const ref = matchStateDirWorktree(stateDir, candidate);
  if (!ref) return undefined;
  try {
    return readProjectRegistration(stateDir, ref.slug) ? ref.slug : undefined;
  } catch {
    return undefined;
  }
}

function loadLooseTaskContract(
  stateDir: string,
  task: string,
  projectSlug?: string,
): AgyHookContractContext | null {
  if (!stateDir || !task) return null;
  const candidates: string[] = [];
  if (typeof projectSlug === "string" && projectSlug.trim() !== "") {
    candidates.push(join(stateDir, "projects", projectSlug.trim(), "ledger.jsonl"));
  }
  for (const stream of projectLedgerStreams(stateDir)) {
    if (!candidates.includes(stream.path) && existsSync(stream.path)) candidates.push(stream.path);
  }
  candidates.push(join(stateDir, "ledger.jsonl"));
  for (const ledgerPath of candidates) {
    try {
      if (!existsSync(ledgerPath)) continue;
      const lines = readFileSync(ledgerPath, "utf8").split("\n");
      let contract: Record<string, unknown> | null = null;
      let worktree: string | undefined;
      for (const line of lines) {
        if (!line.trim()) continue;
        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (evt && typeof evt === "object" && evt.task === task) {
          if (evt.event === "contract_set") contract = evt;
          if (evt.event === "spawn_dispatched" && typeof evt.worktree === "string" && evt.worktree.trim() !== "") {
            worktree = evt.worktree.trim();
          }
        }
      }
      if (contract) {
        return {
          ...(typeof contract.disposition === "string" ? { disposition: contract.disposition } : {}),
          ...(Array.isArray(contract.skills) ? { skills: contract.skills } : {}),
          ...(typeof contract.workspace === "string" ? { workspace: contract.workspace } : {}),
          ...(worktree !== undefined ? { worktree } : {}),
        };
      }
    } catch {
      // ignore unreadable ledger candidate
    }
  }
  return null;
}

interface ResolvedAgyScope {
  stateDir: string;
  userHome: string;
  task?: string;
  effectiveSlug?: string;
  effectiveProjectRoot?: string;
  worktreeRoot?: string;
  disposition?: PeerDisposition;
  contract: AgyHookContractContext | null;
}

function resolveEffectiveAgyScope(ctx: AgyHookContext): ResolvedAgyScope {
  const stateDir = typeof ctx.stateDir === "string" ? ctx.stateDir.trim() : "";
  const userHome =
    typeof ctx.userHome === "string" && ctx.userHome.trim() !== ""
      ? ctx.userHome.trim()
      : homedir();
  const task = typeof ctx.task === "string" ? ctx.task.trim() : "";

  const rawSlugCandidates = [
    ctx.projectSlug,
    process.env.PASEO_FACTORY_PROJECT,
    process.env.PASEO_FACTORY_PROJECT_SLUG,
  ];
  let effectiveSlug = rawSlugCandidates
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .find((v) => v !== "");

  const contract =
    ctx.contract !== undefined
      ? ctx.contract
      : stateDir && task
        ? loadLooseTaskContract(stateDir, task, effectiveSlug)
        : null;

  const explicitEnvRoot =
    typeof ctx.explicitProjectRoot === "string" && ctx.explicitProjectRoot.trim() !== ""
      ? ctx.explicitProjectRoot.trim()
      : typeof process.env.PASEO_FACTORY_PROJECT_ROOT === "string" && process.env.PASEO_FACTORY_PROJECT_ROOT.trim() !== ""
        ? process.env.PASEO_FACTORY_PROJECT_ROOT.trim()
        : undefined;
  const corrRoot =
    typeof ctx.corrProjectRoot === "string" && ctx.corrProjectRoot.trim() !== ""
      ? ctx.corrProjectRoot.trim()
      : undefined;
  const ctxRoot =
    typeof ctx.projectRoot === "string" && ctx.projectRoot.trim() !== ""
      ? ctx.projectRoot.trim()
      : undefined;
  const payloadCwd =
    typeof ctx.payloadCwd === "string" && ctx.payloadCwd.trim() !== ""
      ? ctx.payloadCwd.trim()
      : undefined;
  const workspacePath =
    typeof ctx.workspacePath === "string" && ctx.workspacePath.trim() !== ""
      ? ctx.workspacePath.trim()
      : undefined;
  const contractWorkspace =
    typeof contract?.workspace === "string" && contract.workspace.trim() !== ""
      ? contract.workspace.trim()
      : undefined;
  const contractWorktree =
    typeof contract?.worktree === "string" && contract.worktree.trim() !== ""
      ? contract.worktree.trim()
      : undefined;

  if (!effectiveSlug) {
    for (const candidate of [corrRoot, explicitEnvRoot, ctxRoot, contractWorkspace, payloadCwd, workspacePath]) {
      if (!candidate || extractProjectWorktreeRoot(stateDir, candidate)) continue;
      const resolved = resolveProject(candidate);
      if (resolved.ok) {
        effectiveSlug = resolved.slug;
        break;
      }
    }
  }
  if (!effectiveSlug) {
    for (const candidate of [corrRoot, explicitEnvRoot, ctxRoot, contractWorktree, payloadCwd, workspacePath]) {
      const wtSlug = extractWorktreeProjectSlug(stateDir, candidate);
      if (wtSlug) {
        effectiveSlug = wtSlug;
        break;
      }
    }
  }

  let registeredRoot: string | undefined;
  if (stateDir && effectiveSlug) {
    try {
      registeredRoot = readProjectRegistration(stateDir, effectiveSlug)?.root;
    } catch {
      registeredRoot = undefined;
    }
  }

  const isCompatibleExplicitRoot = (candidate: string | undefined): boolean => {
    if (!candidate || extractProjectWorktreeRoot(stateDir, candidate)) return false;
    if (!effectiveSlug) return true;
    const resolved = resolveProject(candidate);
    return !resolved.ok || resolved.slug === effectiveSlug;
  };

  const isCompatiblePayloadRoot = (candidate: string | undefined): boolean => {
    if (!candidate || extractProjectWorktreeRoot(stateDir, candidate)) return false;
    const resolved = resolveProject(candidate);
    if (!resolved.ok) return false;
    return !effectiveSlug || resolved.slug === effectiveSlug;
  };

  const nonWorktreeCandidates: Array<string | undefined> = [
    registeredRoot && !extractProjectWorktreeRoot(stateDir, registeredRoot) ? registeredRoot : undefined,
    isCompatibleExplicitRoot(corrRoot) ? corrRoot : undefined,
    isCompatibleExplicitRoot(explicitEnvRoot) ? explicitEnvRoot : undefined,
    isCompatibleExplicitRoot(contractWorkspace) ? contractWorkspace : undefined,
    isCompatiblePayloadRoot(ctxRoot) ? ctxRoot : undefined,
    isCompatiblePayloadRoot(payloadCwd) ? payloadCwd : undefined,
    isCompatiblePayloadRoot(workspacePath) ? workspacePath : undefined,
  ];

  const processCwd = process.cwd();
  const worktreeFromProcessCwd =
    effectiveSlug && extractWorktreeProjectSlug(stateDir, processCwd) === effectiveSlug
      ? extractProjectWorktreeRoot(stateDir, processCwd, effectiveSlug)
      : undefined;

  const contractWorktreeRoot = contractWorktree
    ? extractProjectWorktreeRoot(stateDir, contractWorktree, effectiveSlug) ??
      (matchStateDirWorktree(stateDir, contractWorktree) ? undefined : contractWorktree)
    : undefined;

  const worktreeRoot =
    contractWorktreeRoot ??
    [corrRoot, explicitEnvRoot, ctxRoot, payloadCwd, workspacePath]
      .map((c) => extractProjectWorktreeRoot(stateDir, c, effectiveSlug))
      .find((c): c is string => c !== undefined) ??
    worktreeFromProcessCwd;

  const effectiveProjectRoot =
    nonWorktreeCandidates.find((c) => typeof c === "string" && c !== "") ??
    worktreeRoot;

  const disposition =
    parseDisposition(contract?.disposition) ??
    parseDisposition(ctx.disposition) ??
    parseDisposition(process.env.PASEO_FACTORY_DISPOSITION);

  return {
    stateDir,
    userHome,
    ...(task ? { task } : {}),
    ...(effectiveSlug ? { effectiveSlug } : {}),
    ...(effectiveProjectRoot ? { effectiveProjectRoot } : {}),
    ...(worktreeRoot ? { worktreeRoot } : {}),
    ...(disposition !== undefined ? { disposition } : {}),
    contract,
  };
}

export function resolveAgySeatProjectRoot(ctx: AgyHookContext): string {
  return resolveEffectiveAgyScope(ctx).effectiveProjectRoot ?? "";
}

function readProvisionedHelperKeys(ctx: AgyHookContext, stateDir: string, userHome: string): string[] {
  const candidates: string[] = [];
  if (typeof ctx.agyPluginsDir === "string" && ctx.agyPluginsDir.trim() !== "") {
    candidates.push(ctx.agyPluginsDir.trim());
  }
  const envDir = process.env.PASEO_FACTORY_AGY_PLUGINS_DIR;
  if (typeof envDir === "string" && envDir.trim() !== "") {
    candidates.push(envDir.trim());
  }
  if (stateDir) {
    try {
      candidates.push(resolveAgyPluginsDir({ stateDir, userHome }));
    } catch {
      // ignore
    }
  }
  candidates.push(join(userHome, ".gemini", "config", "plugins"));
  for (const pluginsDir of candidates) {
    const cfgPath = join(pluginsDir, "paseo-factory", "mcp_config.json");
    try {
      if (!existsSync(cfgPath)) continue;
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { mcpServers?: Record<string, unknown> };
      const mcpServers = cfg && typeof cfg === "object" && cfg.mcpServers && typeof cfg.mcpServers === "object" ? cfg.mcpServers : {};
      return Object.keys(mcpServers).filter((k) => k.startsWith("helper_"));
    } catch {
      return [];
    }
  }
  return [];
}

function aliasVariantsFor(baseName: string): Set<string> {
  const lower = baseName.toLowerCase();
  const norm = lower.replace(/-/g, "_");
  return new Set([lower, `${lower}_mcp`, norm, `${norm}_mcp`]);
}

function matchProvisionedHelper(
  target: string,
  helperKeys: readonly string[],
): { factoryServerName: string; isAlias: boolean; baseName: string } | null {
  if (!target) return null;
  const lower = target.toLowerCase();
  for (const key of helperKeys) {
    const factoryServerName = `paseo-factory_${key}`;
    const baseName = key.slice("helper_".length);
    if (lower === factoryServerName.toLowerCase()) {
      return { factoryServerName, isAlias: false, baseName };
    }
    if (aliasVariantsFor(baseName).has(lower)) {
      return { factoryServerName, isAlias: true, baseName };
    }
  }
  return null;
}

export function evaluateAgyCallMcpTool(
  ctx: AgyHookContext,
  input: { serverName: string; toolName?: string },
): AgyPolicyDecision {
  const server = input.serverName.trim();
  if (server === "") return { decision: "allow" };
  if (server === "paseo_factory" || server === "paseo-factory_paseo_factory") {
    return { decision: "allow" };
  }

  const scope = resolveEffectiveAgyScope(ctx);
  const { stateDir, userHome, effectiveSlug, effectiveProjectRoot, worktreeRoot, disposition } = scope;
  const helperKeys = readProvisionedHelperKeys(ctx, stateDir, userHome).filter(
    (k) => k !== AGY_HELPER_CODEMODE_KEY,
  );
  const helperMatch = matchProvisionedHelper(server, helperKeys);

  let catalogNames = new Set<string>();
  let catalogReadError = false;
  if (stateDir) {
    try {
      const { servers } = discoverHelperMcps({ stateDir, userHome });
      catalogNames = new Set(servers.map((s) => s.name));
    } catch {
      catalogReadError = true;
    }
  }

  const projectInspection = effectiveProjectRoot ? inspectRepoMcps(effectiveProjectRoot) : undefined;
  const projectRepoMcpNames = new Set(projectInspection?.entries.map((r) => r.name) ?? []);
  const normalizeExtraRoot = (candidate: string | undefined): string | undefined => {
    if (typeof candidate !== "string") return undefined;
    const trimmed = candidate.trim();
    if (!trimmed) return undefined;
    const wtRef = matchStateDirWorktree(stateDir, trimmed);
    if (wtRef) {
      if (effectiveSlug && wtRef.slug !== effectiveSlug) return undefined;
      return wtRef.root;
    }
    if (
      effectiveProjectRoot &&
      isEqualOrInside(realpathWithFallback(effectiveProjectRoot), realpathWithFallback(trimmed))
    ) {
      return trimmed;
    }
    if (worktreeRoot && isEqualOrInside(realpathWithFallback(worktreeRoot), realpathWithFallback(trimmed))) {
      return trimmed;
    }
    const resolved = resolveProject(trimmed);
    if (!resolved.ok) return undefined;
    return !effectiveSlug || resolved.slug === effectiveSlug ? trimmed : undefined;
  };
  const rawExtraRoots = [worktreeRoot, ctx.payloadCwd, ctx.workspacePath]
    .map((c) => normalizeExtraRoot(c))
    .filter((c): c is string => c !== undefined);
  const seenRepoRoots = new Set<string>(effectiveProjectRoot ? [resolve(effectiveProjectRoot)] : []);
  const extraRepoRoots: string[] = [];
  for (const root of rawExtraRoots) {
    const resolved = resolve(root);
    if (seenRepoRoots.has(resolved)) continue;
    seenRepoRoots.add(resolved);
    extraRepoRoots.push(root);
  }
  const extraInspections = extraRepoRoots.map((root) => ({
    root,
    inspection: inspectRepoMcps(root),
  }));
  const allRepoMcpNames = new Set<string>([
    ...projectRepoMcpNames,
    ...(projectInspection?.rawNames ?? []),
  ]);
  for (const { inspection } of extraInspections) {
    for (const entry of inspection.entries) allRepoMcpNames.add(entry.name);
    for (const rawName of inspection.rawNames) allRepoMcpNames.add(rawName);
  }
  const lowerServer = server.toLowerCase();
  const isCodemodeServer = lowerServer === AGY_HELPER_CODEMODE_SERVER_NAME.toLowerCase();
  const isCodemodeAlias = lowerServer === "helper_codemode" || lowerServer === "paseo_helper_codemode";

  let catalogAliasMatch: string | null = null;
  for (const name of catalogNames) {
    if (aliasVariantsFor(name).has(lowerServer)) {
      catalogAliasMatch = agyHelperMcpServerName(name);
      break;
    }
  }

  let passthroughAliasName: string | null = null;
  for (const name of NATIVE_PASSTHROUGH_MCPS) {
    if (aliasVariantsFor(name).has(lowerServer)) {
      passthroughAliasName = name;
      break;
    }
  }

  let repoAliasMatch = false;
  for (const name of allRepoMcpNames) {
    if (lowerServer === agyHelperMcpServerName(name).toLowerCase() || aliasVariantsFor(name).has(lowerServer)) {
      repoAliasMatch = true;
      break;
    }
  }

  const isHelperOrRepoTarget =
    isCodemodeServer ||
    isCodemodeAlias ||
    lowerServer.startsWith("paseo-factory_helper_") ||
    helperMatch !== null ||
    catalogAliasMatch !== null ||
    passthroughAliasName !== null ||
    repoAliasMatch;

  if (!isHelperOrRepoTarget) {
    return { decision: "allow" };
  }

  if (ctx.seat === "supervisor" || ctx.seat === "lead" || ctx.seat === "design_lead") {
    return {
      decision: "deny",
      reason: `Helper MCP "${server}" is Peer-only (ADR 0031); delegate database or external tool work to a Task Peer.`,
    };
  }

  if (ctx.seat === "design_peer") {
    return {
      decision: "deny",
      reason: `Helper MCP "${server}" is denied for ephemeral Design Peers.`,
    };
  }

  if (ctx.seat !== "agent") {
    return { decision: "allow" };
  }

  if (scope.task && disposition === undefined) {
    return {
      decision: "deny",
      reason: `Helper/Repo MCP "${server}" is denied because active Task "${scope.task}" has no resolvable disposition (fail-closed).`,
    };
  }

  if (!effectiveSlug && !effectiveProjectRoot) {
    return {
      decision: "deny",
      reason: `Helper/Repo MCP "${server}" is denied because no active Project context could be resolved (fail-closed).`,
    };
  }
  if (catalogReadError) {
    return {
      decision: "deny",
      reason: `Helper/Repo MCP "${server}" is denied because the Helper MCP catalog could not be verified (fail-closed).`,
    };
  }
  if (effectiveSlug && stateDir) {
    try {
      readProjectSettings(stateDir, effectiveSlug);
    } catch {
      return {
        decision: "deny",
        reason: `Helper/Repo MCP "${server}" is denied because Project settings are unreadable or invalid (fail-closed).`,
      };
    }
  }

  let partitions;
  try {
    partitions = resolvePeerHelperMcpPartitions({
      stateDir,
      userHome,
      role: "agent",
      provider: "antigravity",
      ...(effectiveSlug ? { projectSlug: effectiveSlug } : {}),
      ...(effectiveProjectRoot ? { projectRoot: effectiveProjectRoot } : {}),
      ...(worktreeRoot ? { worktreeRoot } : {}),
      ...(extraRepoRoots.length > 0 ? { extraRepoRoots } : {}),
      ...(disposition !== undefined ? { disposition } : {}),
    });
  } catch {
    return {
      decision: "deny",
      reason: `Helper/Repo MCP "${server}" is denied because Project MCP permissions could not be resolved (fail-closed).`,
    };
  }

  const wrappedNames = Object.keys(partitions.wrapped);
  const hasWrapped = wrappedNames.length >= 1;

  if (isCodemodeServer) {
    if (hasWrapped) {
      return { decision: "allow" };
    }
    return {
      decision: "deny",
      reason: `Helper Code Mode gateway "${server}" is disabled because no wrapped Helper or trusted Repo MCP servers are enabled for this Project${disposition ? ` (${disposition})` : ""}.`,
    };
  }

  if (isCodemodeAlias) {
    if (hasWrapped) {
      return {
        decision: "deny",
        reason: `Do not call "${server}"; call "${AGY_HELPER_CODEMODE_SERVER_NAME}" instead.`,
      };
    }
    return {
      decision: "deny",
      reason: `Helper Code Mode gateway "${server}" is disabled because no wrapped Helper or trusted Repo MCP servers are enabled for this Project${disposition ? ` (${disposition})` : ""}.`,
    };
  }

  for (const pName of NATIVE_PASSTHROUGH_MCPS) {
    if (lowerServer === agyHelperMcpServerName(pName).toLowerCase()) {
      if (Object.hasOwn(partitions.passthrough, pName)) {
        return { decision: "allow" };
      }
      return {
        decision: "deny",
        reason: `Helper/Repo MCP "${server}" is not enabled for this Project${disposition ? ` (${disposition})` : ""}.`,
      };
    }
    if (aliasVariantsFor(pName).has(lowerServer)) {
      if (Object.hasOwn(partitions.passthrough, pName)) {
        return {
          decision: "deny",
          reason: `Do not call unauthenticated "${server}"; call Factory-authenticated Helper MCP "${agyHelperMcpServerName(pName)}" instead.`,
        };
      }
      return {
        decision: "deny",
        reason: `Helper/Repo MCP "${server}" is not enabled for this Project${disposition ? ` (${disposition})` : ""}.`,
      };
    }
  }

  const isEnabledWrappedTarget = wrappedNames.some(
    (name) => lowerServer === agyHelperMcpServerName(name).toLowerCase() || aliasVariantsFor(name).has(lowerServer),
  );
  if (isEnabledWrappedTarget) {
    return {
      decision: "deny",
      reason: `"${server}" is wrapped behind Helper Code Mode gateway; call "${AGY_HELPER_CODEMODE_SERVER_NAME}" (helper_search / helper_execute) instead.`,
    };
  }

  return {
    decision: "deny",
    reason: `Helper/Repo MCP "${server}" is not enabled for this Project${disposition ? ` (${disposition})` : ""}.`,
  };
}

function realpathWithFallback(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    // Walk up until an existing ancestor is found
    let current = abs;
    const suffix: string[] = [];
    while (current !== dirname(current)) {
      if (existsSync(current)) {
        try {
          return join(realpathSync(current), ...suffix);
        } catch {
          return abs;
        }
      }
      suffix.unshift(basename(current));
      current = dirname(current);
    }
    return abs;
  }
}

function isEqualOrInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel));
}

function expandTilde(rawPath: string, userHome: string): string {
  if (rawPath === "~") return userHome;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(userHome, rawPath.slice(2));
  }
  return rawPath;
}

function globalSkillRootsFor(userHome: string): string[] {
  const roots = [
    join(userHome, ".agents", "skills"),
    join(userHome, ".gemini", "config", "skills"),
    join(userHome, ".gemini", "antigravity", "skills"),
    join(userHome, ".gemini", "antigravity", "builtin", "skills"),
    join(userHome, ".claude", "skills"),
    join(userHome, ".codex", "skills"),
    join(userHome, ".pi", "agent", "skills"),
  ];
  const expanded = new Set<string>();
  for (const r of roots) {
    expanded.add(resolve(r));
    expanded.add(realpathWithFallback(r));
  }
  return [...expanded];
}

function agyPluginRootsFor(userHome: string): string[] {
  const root = join(userHome, ".gemini", "config", "plugins");
  return Array.from(new Set([resolve(root), realpathWithFallback(root)]));
}

function matchGlobalSkillRoot(
  candidatePath: string,
  globalRoots: readonly string[],
): { root: string; skillName: string; skillLexDir: string } | null {
  for (const root of globalRoots) {
    if (!isEqualOrInside(root, candidatePath)) continue;
    const rel = relative(root, candidatePath);
    if (rel === "") continue;
    const skillName = rel.split(/[\\/]/)[0] ?? "";
    if (skillName !== "" && !skillName.startsWith(".")) {
      return { root, skillName, skillLexDir: join(root, skillName) };
    }
  }
  return null;
}

function matchAgyPluginSkillRoot(
  candidatePath: string,
  agyPluginRoots: readonly string[],
): { skillName: string } | null {
  for (const root of agyPluginRoots) {
    if (!isEqualOrInside(root, candidatePath)) continue;
    const rel = relative(root, candidatePath);
    if (rel === "") continue;
    const segments = rel.split(/[\\/]/).filter(Boolean);
    const skillsIdx = segments.indexOf("skills");
    if (skillsIdx === -1 && basename(candidatePath) !== "SKILL.md") continue;
    if (skillsIdx !== -1) {
      const nextSeg = segments[skillsIdx + 1];
      const skillName =
        nextSeg && nextSeg !== "SKILL.md"
          ? nextSeg
          : segments[skillsIdx - 1] ?? basename(dirname(candidatePath));
      return { skillName };
    }
    return { skillName: basename(dirname(candidatePath)) };
  }
  return null;
}

function isInsideRealActiveRoot(candidatePath: string, activeRoots: readonly string[]): boolean {
  if (activeRoots.length === 0) return false;
  const resolvedCandidate = resolve(candidatePath);
  if (activeRoots.some((r) => isEqualOrInside(r, resolvedCandidate))) return true;
  const realRoots = new Set(activeRoots.map((r) => realpathWithFallback(r)));
  let current = resolvedCandidate;
  while (true) {
    if (realRoots.has(realpathWithFallback(current))) return true;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

type SkillClassification =
  | { isSkillRead: false }
  | { isSkillRead: true; skillName: string; isExternalCrossRepo: boolean; isAgyPluginSkill?: boolean };

function classifySkillCandidate(
  candidatePath: string,
  globalRoots: readonly string[],
  agyPluginRoots: readonly string[],
  activeRoots: readonly string[],
  repoSkills: readonly RepoSkillEntry[],
): SkillClassification {
  // 1. Check global skill roots (<root>/<skillName>(/...))
  const globalMatch = matchGlobalSkillRoot(candidatePath, globalRoots);
  if (globalMatch !== null) {
    return { isSkillRead: true, skillName: globalMatch.skillName, isExternalCrossRepo: false };
  }

  // 2. Check Antigravity plugin skill roots (~/.gemini/config/plugins/*/skills/...)
  const agyPluginMatch = matchAgyPluginSkillRoot(candidatePath, agyPluginRoots);
  if (agyPluginMatch !== null) {
    return {
      isSkillRead: true,
      skillName: agyPluginMatch.skillName,
      isExternalCrossRepo: false,
      isAgyPluginSkill: true,
    };
  }

  // 3. Check validated active repo skills
  const insideActiveRoot = isInsideRealActiveRoot(candidatePath, activeRoots);
  const realCandidate = insideActiveRoot ? realpathWithFallback(candidatePath) : undefined;
  for (const skill of repoSkills) {
    if (
      isEqualOrInside(resolve(skill.path), candidatePath) ||
      isEqualOrInside(resolve(skill.realPath), candidatePath) ||
      (realCandidate !== undefined && isEqualOrInside(resolve(skill.realPath), realCandidate))
    ) {
      return { isSkillRead: true, skillName: skill.name, isExternalCrossRepo: false };
    }
  }

  // 4. Check standard skill directory patterns inside active repo (catches rejected/invalid repo skills)
  const patternMatch = SKILL_DIR_PATTERN.exec(candidatePath);
  if (patternMatch?.[1]) {
    return {
      isSkillRead: true,
      skillName: patternMatch[1],
      isExternalCrossRepo: !insideActiveRoot,
    };
  }

  // 5. External SKILL.md outside active repo roots (e.g., cross-repo custom skill dir)
  if (!insideActiveRoot && basename(candidatePath) === "SKILL.md") {
    return {
      isSkillRead: true,
      skillName: basename(dirname(candidatePath)),
      isExternalCrossRepo: true,
    };
  }

  return { isSkillRead: false };
}

const DESIGN_LEAD_SKILLS = ["frontend-design", "web-design-guidelines", "codebase-design", "domain-modeling"] as const;
const DESIGN_PEER_DEFAULT_SKILLS = ["frontend-design", "web-design-guidelines", "mobile-store-release"] as const;

export function evaluateAgySkillRead(
  ctx: AgyHookContext,
  input: { targetPath: string },
): AgyPolicyDecision {
  if (ctx.seat !== "lead" && ctx.seat !== "agent" && ctx.seat !== "design_lead" && ctx.seat !== "design_peer") {
    return { decision: "allow" };
  }

  const rawTarget = input.targetPath.trim();
  if (rawTarget === "") return { decision: "allow" };

  const scope = resolveEffectiveAgyScope(ctx);
  const { stateDir, userHome, effectiveSlug, effectiveProjectRoot, worktreeRoot, contract } = scope;
  const expanded = expandTilde(rawTarget, userHome);

  const globalRoots = globalSkillRootsFor(userHome);
  const agyPluginRoots = agyPluginRootsFor(userHome);
  const activeRoots = Array.from(
    new Set(
      [effectiveProjectRoot, worktreeRoot]
        .filter((r): r is string => typeof r === "string" && r.trim() !== "")
        .flatMap((r) => [resolve(r), realpathWithFallback(r)]),
    ),
  );
  const worktreeActiveRoots = worktreeRoot
    ? Array.from(new Set([resolve(worktreeRoot), realpathWithFallback(worktreeRoot)]))
    : [];

  const explicitCwd = [ctx.payloadCwd, ctx.workspacePath]
    .map((b) => (typeof b === "string" ? b.trim() : ""))
    .find((b) => b !== "");
  const processCwd = process.cwd();
  const processCwdInActiveScope = isInsideRealActiveRoot(processCwd, activeRoots);

  const bases = explicitCwd
    ? [explicitCwd]
    : processCwdInActiveScope
      ? [processCwd]
      : Array.from(
          new Set(
            [processCwd, worktreeRoot, effectiveProjectRoot]
              .map((b) => (typeof b === "string" ? b.trim() : ""))
              .filter((b) => b !== ""),
          ),
        );
  if (bases.length === 0) bases.push(processCwd);

  const lexicalCandidates = isAbsolute(expanded)
    ? [resolve(expanded)]
    : Array.from(new Set(bases.map((base) => resolve(base, expanded))));

  const allCandidates: Array<{ lexical: string; real: string }> = lexicalCandidates.map((lex) => ({
    lexical: lex,
    real: realpathWithFallback(lex),
  }));

  let allowedSkills: Set<string>;
  if (ctx.seat === "lead") {
    allowedSkills = new Set(SLP_ROLE_SKILLS.lead);
  } else if (ctx.seat === "design_lead") {
    allowedSkills = new Set(DESIGN_LEAD_SKILLS);
  } else if (ctx.seat === "design_peer") {
    let configuredPacks: string[] | undefined;
    if (effectiveSlug && stateDir) {
      try {
        configuredPacks = readProjectSettings(stateDir, effectiveSlug).skillPacks;
      } catch {
        configuredPacks = undefined;
      }
    }
    const base = resolveRoleSkillsForProject({
      stateDir: stateDir || undefined,
      role: "peer",
      projectRoot: effectiveProjectRoot,
      userHome,
      configuredPacks,
    });
    allowedSkills = new Set([...DESIGN_PEER_DEFAULT_SKILLS, ...base]);
  } else {
    let configuredPacks: string[] | undefined;
    if (effectiveSlug && stateDir) {
      try {
        configuredPacks = readProjectSettings(stateDir, effectiveSlug).skillPacks;
      } catch {
        return {
          decision: "deny",
          reason: "Skill read denied because Project settings are unreadable or invalid (fail-closed).",
        };
      }
    }
    const contractSkills = Array.isArray(contract?.skills)
      ? contract.skills.filter((s): s is string => typeof s === "string")
      : undefined;
    allowedSkills = new Set(
      resolveRoleSkillsForProject({
        stateDir: stateDir || undefined,
        role: "peer",
        projectRoot: effectiveProjectRoot,
        userHome,
        configuredPacks,
        contractSkills,
      }),
    );
  }

  const projectRepoSkills = discoverRepoSkills(effectiveProjectRoot);
  const worktreeRepoSkills =
    worktreeRoot &&
    (!effectiveProjectRoot || realpathWithFallback(worktreeRoot) !== realpathWithFallback(effectiveProjectRoot))
      ? discoverRepoSkills(worktreeRoot)
      : [];
  const repoSkills = [...projectRepoSkills, ...worktreeRepoSkills];

  const isWorktreeSkillCandidate = (candidatePath: string): boolean =>
    worktreeRepoSkills.some(
      (s) => isEqualOrInside(resolve(s.path), candidatePath) || isEqualOrInside(resolve(s.realPath), candidatePath),
    );

  for (const { lexical, real } of allCandidates) {
    // Q1: Trust Owner-installed global skill symlinks (e.g. ~/.agents/skills/mobile-store-release)
    // provided the skill name is in the seat's allowlist and `real` remains contained inside that skill's resolved directory.
    const globalMatch = matchGlobalSkillRoot(lexical, globalRoots);
    if (globalMatch !== null) {
      const skillRealRoot = realpathWithFallback(globalMatch.skillLexDir);
      if (!isEqualOrInside(skillRealRoot, real)) {
        return {
          decision: "deny",
          reason: `Skill read "${rawTarget}" resolves outside global skill "${globalMatch.skillName}" (escaping symlink denied for ${ctx.seat}).`,
        };
      }
      if (ctx.seat === "lead" || ctx.seat === "design_lead") {
        if (!allowedSkills.has(globalMatch.skillName)) {
          return {
            decision: "deny",
            reason:
              ctx.seat === "design_lead"
                ? `Design Lead skill read "${rawTarget}" denied; Design Lead is pinned to [${DESIGN_LEAD_SKILLS.join(", ")}].`
                : `Lead skill read "${rawTarget}" denied; Lead is pinned to [${SLP_ROLE_SKILLS.lead.join(", ")}].`,
          };
        }
      } else if (!allowedSkills.has(globalMatch.skillName)) {
        return {
          decision: "deny",
          reason: `Skill "${globalMatch.skillName}" is not enabled for this Project/Task.`,
        };
      }
      continue;
    }

    const allowedByWorktreeSkill =
      isInsideRealActiveRoot(lexical, worktreeActiveRoots) && isWorktreeSkillCandidate(real);
    for (const candidate of [lexical, real]) {
      const classified = classifySkillCandidate(candidate, globalRoots, agyPluginRoots, activeRoots, repoSkills);
      if (!classified.isSkillRead) continue;

      if (classified.isAgyPluginSkill) {
        return {
          decision: "deny",
          reason: `Antigravity plugin skill read "${rawTarget}" is denied for ${ctx.seat}; import the skill into Skill Hub (~/.agents/skills) and enable its pack for this Project if needed.`,
        };
      }
      if (classified.isExternalCrossRepo) {
        return {
          decision: "deny",
          reason: `Skill read "${rawTarget}" is outside active Project scope (cross-repo skill "${classified.skillName}" denied for ${ctx.seat}).`,
        };
      }
      if (
        candidate === lexical &&
        isInsideRealActiveRoot(lexical, activeRoots) &&
        !isInsideRealActiveRoot(real, activeRoots) &&
        !globalRoots.some((r) => isEqualOrInside(r, real))
      ) {
        return {
          decision: "deny",
          reason: `Skill read "${rawTarget}" resolves outside active Project scope (escaping symlink in skill "${classified.skillName}" denied for ${ctx.seat}).`,
        };
      }
      if (ctx.seat === "lead" || ctx.seat === "design_lead") {
        // Lead / Design Lead are strictly pinned to globalRoots (no repo skills)
        const inGlobalRoot = globalRoots.some((r) => isEqualOrInside(r, candidate));
        const candidateReal = isInsideRealActiveRoot(candidate, activeRoots) ? realpathWithFallback(candidate) : undefined;
        const isRepoSkill = repoSkills.some(
          (s) =>
            isEqualOrInside(resolve(s.path), candidate) ||
            isEqualOrInside(resolve(s.realPath), candidate) ||
            (candidateReal !== undefined && isEqualOrInside(resolve(s.realPath), candidateReal)),
        );
        if (!inGlobalRoot || isRepoSkill || !allowedSkills.has(classified.skillName)) {
          return {
            decision: "deny",
            reason:
              ctx.seat === "design_lead"
                ? `Design Lead skill read "${rawTarget}" denied; Design Lead is pinned to [${DESIGN_LEAD_SKILLS.join(", ")}].`
                : `Lead skill read "${rawTarget}" denied; Lead is pinned to [${SLP_ROLE_SKILLS.lead.join(", ")}].`,
          };
        }
      } else if (!allowedSkills.has(classified.skillName) && !allowedByWorktreeSkill) {
        return {
          decision: "deny",
          reason: `Skill "${classified.skillName}" is not enabled for this Project/Task.`,
        };
      }
    }
  }

  return { decision: "allow" };
}

export function agyStoreUiDenial(
  ctx: AgyHookContext, name: string, server: string, tool: string, command: string,
): string | undefined {
  if (ctx.seat !== "lead" && ctx.seat !== "supervisor" && ctx.seat !== "design_lead" && ctx.seat !== "design_peer") return;
  const desktop = isDesktopControlTool(name, { server, tool });
  if (!desktop && !command) return;
  const projectRoot = resolveAgySeatProjectRoot(ctx);
  if ((desktop && resolveStoreReleaseCapability({ projectRoot }).isMobile) || isStoreUiCommand(command, projectRoot)) {
    return STORE_UI_DENIAL;
  }
}
