#!/usr/bin/env node
/**
 * Helper Code Mode gateway (`paseo_helper_codemode`, ADR 0082).
 *
 * Pure-Node stdio JSON-RPC 2.0 MCP server exposing strictly `helper_search`
 * and `helper_execute`. Enforces host-side Gateway RPC policy (seat fence,
 * Project scope, read-only disposition boundary, destructive-tool denylist,
 * SHA-256 repo MCP trust verification, host-only credential reads) and
 * executes LLM scripts inside an OS-network-isolated `node --permission`
 * child (`helper-codemode-runner`).
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readCorrelations, type SeatCorrelationRecord } from "./correlations.ts";
import { isReadOnlyPeerDisposition, type PeerDisposition } from "./events.ts";
import {
  NATIVE_PASSTHROUGH_MCPS,
  READ_ONLY_HELPER_MCPS,
  canonicalToolKey,
  getHelperMcpReadOnlyAccess,
  isCuratedReadOnlyToolAllowed,
  resolveGatewayServerAuthHeaders,
  resolvePeerHelperMcpPartitions,
  type GatewayUpstreamServerConfig,
  type HelperMcpOptions,
} from "./helper-mcp-sync.ts";
import { projectLedgerStreams } from "./ledger-project.ts";
import { createJsonRpcTransport } from "./mcp/json-rpc.ts";
import {
  buildOsNetworkIsolatedSpawn,
  probeOsNetworkSandbox,
  type OsNetworkSandboxProbeResult,
} from "./os-sandbox.ts";
import { isElectronNodeBinary } from "./pi-home.ts";
import { readProjectRegistration, resolveProject } from "./project.ts";
import { readProjectSettings } from "./project-settings.ts";
import { inspectRepoMcps } from "./repo-capabilities.ts";

export const MAX_CODE_BYTES = 32 * 1024;
export const MAX_RETURN_BYTES = 16 * 1024;
export const DEFAULT_EXECUTE_TIMEOUT_MS = 15_000;
export const MIN_EXECUTE_TIMEOUT_MS = 200;
export const MAX_EXECUTE_TIMEOUT_MS = 60_000;
export const MAX_TOOLS_LIST_PAGES = 20;
export const MAX_ARGS_PREVIEW_CHARS = 200;

export const DEFAULT_DENY_TOOLS: ReadonlySet<string> = new Set([
  "delete_project",
  "pause_project",
  "reset_branch",
  "delete_branch",
]);

const WRITE_VERB_PREFIX =
  "(?:create|update|delete|remove|apply|deploy|pause|reset|append|transition|insert|upsert|drop|mutate|write)";

export const WRITE_VERB_RE = new RegExp(`^${WRITE_VERB_PREFIX}[_-]`, "i");
const CAMEL_WRITE_VERB_RE = new RegExp(`^${WRITE_VERB_PREFIX}[A-Z]`);

const VALID_DISPOSITIONS = new Set<PeerDisposition>(["engineer", "scout", "architect", "reviewer"]);

const PARENT_ENV_KEYS = [
  "PASEO_FACTORY_CORRELATION",
  "PASEO_FACTORY_SEAT",
  "PASEO_FACTORY_STATE_DIR",
  "PASEO_FACTORY_PROJECT",
  "PASEO_AGENT_ID",
  "PASEO_AGENT_CWD",
  "PASEO_HOME",
  "PASEO_FACTORY_PROJECT_ROOT",
  "PASEO_FACTORY_WORKTREE_ROOT",
  "PASEO_FACTORY_DISPOSITION",
  "PASEO_FACTORY_TASK",
  "PASEO_FACTORY_USER_HOME",
] as const;

export interface HelperExecuteTraceEntry {
  server: string;
  tool: string;
  ok: boolean;
  blocked: boolean;
  ms: number;
  resultBytes: number;
  argsPreview: string;
  error?: string;
}

export interface HelperExecuteStats {
  upstreamBytes: number;
  returnedBytes: number;
  subCalls: number;
}

export interface HelperExecuteResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  logs: string[];
  _trace: HelperExecuteTraceEntry[];
  stats: HelperExecuteStats;
}

export interface HelperSearchConnectionError {
  server: string;
  code?: string;
  error: string;
}

export interface HelperSearchResult {
  error?: string;
  totalServers: number;
  totalTools: number;
  matchedCount: number;
  returnedCount: number;
  connectionErrors?: HelperSearchConnectionError[];
  dts: string;
}

export interface UpstreamToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface CodeModeCliFlags {
  stateDir?: string;
  home?: string;
  role?: string;
  projectSlug?: string;
  projectRoot?: string;
  worktreeRoot?: string;
  workspace?: string;
  disposition?: string;
  task?: string;
  correlationId?: string;
  userHome?: string;
  piAgentDir?: string;
  piOnly?: boolean;
  provider?: string;
  denyTools?: string[];
  runnerPath?: string;
}

export interface ResolvedGatewayContext {
  stateDir: string;
  userHome: string;
  piAgentDir?: string;
  piOnly: boolean;
  provider?: string;
  role?: string;
  projectSlug?: string;
  projectRoot?: string;
  worktreeRoot?: string;
  disposition: PeerDisposition;
  task?: string;
  correlationId?: string;
  agentId?: string;
  denyTools: Set<string>;
  runnerPath: string;
}

export class UpstreamRpcError extends Error {
  readonly code?: number;
  readonly httpStatus?: number;
  readonly errorCode?: string;

  constructor(
    message: string,
    opts?: { code?: number; httpStatus?: number; errorCode?: string },
  ) {
    super(message);
    this.name = "UpstreamRpcError";
    this.code = opts?.code;
    this.httpStatus = opts?.httpStatus;
    this.errorCode = opts?.errorCode;
  }
}

export function parseCodeModeCliArgs(argv: readonly string[]): CodeModeCliFlags {
  const out: CodeModeCliFlags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--state-dir" && i + 1 < argv.length) out.stateDir = argv[++i];
    else if (arg === "--home" && i + 1 < argv.length) out.home = argv[++i];
    else if (arg === "--role" && i + 1 < argv.length) out.role = argv[++i];
    else if (arg === "--project" && i + 1 < argv.length) out.projectSlug = argv[++i];
    else if (arg === "--project-root" && i + 1 < argv.length) out.projectRoot = argv[++i];
    else if (arg === "--worktree-root" && i + 1 < argv.length) out.worktreeRoot = argv[++i];
    else if (arg === "--workspace" && i + 1 < argv.length) out.workspace = argv[++i];
    else if (arg === "--disposition" && i + 1 < argv.length) out.disposition = argv[++i];
    else if (arg === "--task" && i + 1 < argv.length) out.task = argv[++i];
    else if (arg === "--correlation" && i + 1 < argv.length) out.correlationId = argv[++i];
    else if (arg === "--user-home" && i + 1 < argv.length) out.userHome = argv[++i];
    else if (arg === "--pi-agent-dir" && i + 1 < argv.length) out.piAgentDir = argv[++i];
    else if (arg === "--pi-only") out.piOnly = true;
    else if (arg === "--provider" && i + 1 < argv.length) out.provider = argv[++i];
    else if (arg === "--deny-tools" && i + 1 < argv.length) {
      out.denyTools = argv[++i]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--runner" && i + 1 < argv.length) {
      out.runnerPath = argv[++i];
    }
  }
  return out;
}

function expandHome(raw: string, userHome = homedir()): string {
  if (raw === "~") return userHome;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(userHome, raw.slice(2));
  return raw;
}

function parseDisposition(value: unknown): PeerDisposition | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return VALID_DISPOSITIONS.has(trimmed as PeerDisposition) ? (trimmed as PeerDisposition) : undefined;
}

export function parseParentProcessEnvOutput(output: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PARENT_ENV_KEYS) {
    const re = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`);
    const match = re.exec(output);
    if (match?.[1]) {
      env[key] = match[1];
    }
  }
  return env;
}

export function readParentProcessEnv(): Record<string, string> {
  if (process.platform === "win32" || typeof process.ppid !== "number" || process.ppid <= 1) {
    return {};
  }
  try {
    const out = execFileSync("ps", ["eww", "-o", "command=", "-p", String(process.ppid)], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseParentProcessEnvOutput(out);
  } catch {
    return {};
  }
}

function realpathWithFallback(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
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
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel))
  );
}

export function parseTaskWorktreePath(
  stateDir: string,
  candidate: string | undefined,
  expectedSlug?: string,
): { slug: string; task: string; root: string } | undefined {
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
  if (expectedSlug && matched.slug !== expectedSlug) return undefined;

  const stateDirRoot = join(projectsDirLex, matched.slug, "worktrees", matched.task);
  const realWorktreeRoot = realpathWithFallback(stateDirRoot);
  if (!isEqualOrInside(projectsDirReal, realWorktreeRoot)) return undefined;
  if (realpathWithFallback(join(projectsDirReal, matched.slug, "worktrees", matched.task)) !== realWorktreeRoot) {
    return undefined;
  }
  return { slug: matched.slug, task: matched.task, root: stateDirRoot };
}

interface LooseTaskContract {
  disposition?: string;
  workspace?: string;
  worktree?: string;
}

function loadLooseTaskContract(
  stateDir: string,
  task: string,
  projectSlug?: string,
): LooseTaskContract | null {
  if (!stateDir || !task) return null;
  const candidates: string[] = [];
  if (typeof projectSlug === "string" && projectSlug.trim() !== "") {
    candidates.push(join(stateDir, "projects", projectSlug.trim(), "ledger.jsonl"));
  }
  if (!projectSlug) {
    for (const stream of projectLedgerStreams(stateDir)) {
      if (!candidates.includes(stream.path) && existsSync(stream.path)) {
        candidates.push(stream.path);
      }
    }
  }
  const rootLedger = join(stateDir, "ledger.jsonl");
  if (!candidates.includes(rootLedger)) candidates.push(rootLedger);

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

export function defaultRunnerPath(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const siblingMjs = join(here, "helper-codemode-runner.mjs");
    if (existsSync(siblingMjs)) return siblingMjs;
    const siblingTs = join(here, "helper-codemode-runner.ts");
    if (existsSync(siblingTs)) return siblingTs;
    const pluginBinMjs = resolve(here, "../plugin/bin/helper-codemode-runner.mjs");
    if (existsSync(pluginBinMjs)) return pluginBinMjs;
  } catch {
    // ignore URL resolution errors
  }
  return "";
}

export function resolveGatewayContext(
  cliFlags: CodeModeCliFlags,
  deps?: {
    env?: NodeJS.ProcessEnv;
    readParentEnv?: () => Record<string, string>;
    cwd?: string;
  },
): ResolvedGatewayContext {
  const env = deps?.env ?? process.env;
  const needParentFallback =
    !cliFlags.correlationId &&
    !env.PASEO_FACTORY_CORRELATION &&
    !cliFlags.role &&
    !env.PASEO_FACTORY_SEAT;
  const pEnv = needParentFallback ? (deps?.readParentEnv ?? readParentProcessEnv)() : {};

  const rawUserHome =
    cliFlags.userHome ??
    env.PASEO_FACTORY_USER_HOME ??
    pEnv.PASEO_FACTORY_USER_HOME ??
    homedir();
  const userHome = rawUserHome.trim() !== "" ? resolve(rawUserHome.trim()) : homedir();

  const homeRaw = cliFlags.home ?? env.PASEO_HOME ?? pEnv.PASEO_HOME ?? join(userHome, ".paseo");
  const home = expandHome(homeRaw, userHome);

  const stateDirRaw =
    cliFlags.stateDir ??
    env.PASEO_FACTORY_STATE_DIR ??
    pEnv.PASEO_FACTORY_STATE_DIR ??
    join(home, "plugin-state", "paseo-factory");
  const stateDir = resolve(expandHome(stateDirRaw, userHome));

  const correlationId =
    (cliFlags.correlationId ?? env.PASEO_FACTORY_CORRELATION ?? pEnv.PASEO_FACTORY_CORRELATION ?? "").trim() ||
    undefined;
  const agentId = (env.PASEO_AGENT_ID ?? pEnv.PASEO_AGENT_ID ?? "").trim() || undefined;

  let record: SeatCorrelationRecord | undefined;
  if (stateDir && (correlationId || agentId)) {
    const records = readCorrelations(stateDir);
    if (correlationId) {
      record = records.find((r) => r.correlationId === correlationId);
    }
    if (!record && agentId) {
      for (let i = records.length - 1; i >= 0; i -= 1) {
        if (records[i]!.agentId === agentId) {
          record = records[i];
          break;
        }
      }
    }
  }

  const rawRole = (
    record?.role ??
    cliFlags.role ??
    env.PASEO_FACTORY_SEAT ??
    pEnv.PASEO_FACTORY_SEAT ??
    ""
  ).trim();
  const role = rawRole !== "" ? rawRole : undefined;

  const task =
    (record?.task ?? cliFlags.task ?? env.PASEO_FACTORY_TASK ?? pEnv.PASEO_FACTORY_TASK ?? "").trim() || undefined;

  let effectiveSlug = [
    cliFlags.projectSlug,
    record?.projectSlug,
    env.PASEO_FACTORY_PROJECT,
    env.PASEO_FACTORY_PROJECT_SLUG,
    pEnv.PASEO_FACTORY_PROJECT,
  ]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .find((v) => v !== "");

  const contract = stateDir && task ? loadLooseTaskContract(stateDir, task, effectiveSlug) : null;

  const explicitEnvRoot =
    (env.PASEO_FACTORY_PROJECT_ROOT ?? pEnv.PASEO_FACTORY_PROJECT_ROOT ?? "").trim() || undefined;
  const explicitCliRoot = cliFlags.projectRoot?.trim() || undefined;
  const corrRoot = record?.projectRoot?.trim() || undefined;
  const workspaceArg = cliFlags.workspace?.trim() || undefined;
  const agentCwd = (env.PASEO_AGENT_CWD ?? pEnv.PASEO_AGENT_CWD ?? "").trim() || undefined;
  const processCwd = deps?.cwd ?? process.cwd();
  const contractWorkspace = contract?.workspace?.trim() || undefined;
  const contractWorktree = contract?.worktree?.trim() || undefined;
  const explicitCliWorktree = cliFlags.worktreeRoot?.trim() || undefined;
  const explicitEnvWorktree =
    (env.PASEO_FACTORY_WORKTREE_ROOT ?? pEnv.PASEO_FACTORY_WORKTREE_ROOT ?? "").trim() || undefined;

  if (!effectiveSlug) {
    for (const candidate of [
      explicitCliRoot,
      corrRoot,
      explicitEnvRoot,
      contractWorkspace,
      workspaceArg,
      agentCwd,
      processCwd,
    ]) {
      if (!candidate || parseTaskWorktreePath(stateDir, candidate)) continue;
      const resolved = resolveProject(candidate);
      if (resolved.ok) {
        effectiveSlug = resolved.slug;
        break;
      }
    }
  }

  if (!effectiveSlug) {
    for (const candidate of [
      explicitCliWorktree,
      explicitEnvWorktree,
      contractWorktree,
      corrRoot,
      explicitCliRoot,
      explicitEnvRoot,
      workspaceArg,
      agentCwd,
      processCwd,
    ]) {
      const wt = parseTaskWorktreePath(stateDir, candidate);
      if (!wt) continue;
      try {
        if (readProjectRegistration(stateDir, wt.slug)) {
          effectiveSlug = wt.slug;
          break;
        }
      } catch {
        // ignore unreadable project.json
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

  const isCompatibleRoot = (candidate: string | undefined): boolean => {
    if (!candidate || parseTaskWorktreePath(stateDir, candidate)) return false;
    if (!effectiveSlug) return true;
    const resolved = resolveProject(candidate);
    return !resolved.ok || resolved.slug === effectiveSlug;
  };

  const nonWorktreeCandidates: Array<string | undefined> = [
    registeredRoot && !parseTaskWorktreePath(stateDir, registeredRoot) ? registeredRoot : undefined,
    isCompatibleRoot(explicitCliRoot) ? explicitCliRoot : undefined,
    isCompatibleRoot(corrRoot) ? corrRoot : undefined,
    isCompatibleRoot(explicitEnvRoot) ? explicitEnvRoot : undefined,
    isCompatibleRoot(contractWorkspace) ? contractWorkspace : undefined,
    isCompatibleRoot(workspaceArg) ? workspaceArg : undefined,
    isCompatibleRoot(agentCwd) ? agentCwd : undefined,
  ];

  const matchedWorktreeRoot = [
    explicitCliWorktree,
    explicitEnvWorktree,
    contractWorktree,
    corrRoot,
    explicitCliRoot,
    explicitEnvRoot,
    workspaceArg,
    agentCwd,
    processCwd,
  ]
    .map((c) => parseTaskWorktreePath(stateDir, c, effectiveSlug)?.root)
    .find((c): c is string => c !== undefined);

  const worktreeRoot =
    explicitCliWorktree ??
    explicitEnvWorktree ??
    contractWorktree ??
    matchedWorktreeRoot;

  const projectRoot =
    nonWorktreeCandidates.find((c): c is string => typeof c === "string" && c !== "") ??
    worktreeRoot;

  const disposition =
    parseDisposition(contract?.disposition) ??
    parseDisposition(cliFlags.disposition) ??
    parseDisposition(env.PASEO_FACTORY_DISPOSITION) ??
    parseDisposition(pEnv.PASEO_FACTORY_DISPOSITION) ??
    "engineer";

  const denyTools = new Set<string>(DEFAULT_DENY_TOOLS);
  if (cliFlags.denyTools) {
    for (const tool of cliFlags.denyTools) {
      denyTools.add(tool);
    }
  }

  const runnerPath = cliFlags.runnerPath?.trim()
    ? resolve(expandHome(cliFlags.runnerPath.trim(), userHome))
    : defaultRunnerPath();

  return {
    stateDir,
    userHome,
    ...(cliFlags.piAgentDir?.trim() ? { piAgentDir: resolve(expandHome(cliFlags.piAgentDir.trim(), userHome)) } : {}),
    piOnly: Boolean(cliFlags.piOnly),
    ...(cliFlags.provider?.trim() ? { provider: cliFlags.provider.trim() } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(effectiveSlug !== undefined ? { projectSlug: effectiveSlug } : {}),
    ...(projectRoot !== undefined ? { projectRoot } : {}),
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    disposition,
    ...(task !== undefined ? { task } : {}),
    ...(record?.correlationId ?? correlationId ? { correlationId: record?.correlationId ?? correlationId } : {}),
    ...(record?.agentId ?? agentId ? { agentId: record?.agentId ?? agentId } : {}),
    denyTools,
    runnerPath,
  };
}

// ---- Identifier & .d.ts Generation -----------------------------------------

export function toValidIdent(name: string): string {
  let ident = name.replace(/[^a-zA-Z0-9_$]/g, "_");
  if (/^[0-9]/.test(ident)) ident = `_${ident}`;
  if (!ident) ident = "_";
  return ident;
}

function isSimpleJsIdent(name: string): boolean {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name);
}

export function schemaToTsType(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== "object") return "unknown";
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.enum) && s.enum.length > 0) {
    return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  if (Array.isArray(s.type)) {
    return s.type.map((t) => schemaToTsType({ ...s, type: t }, depth)).join(" | ");
  }
  if (s.type === "string") return "string";
  if (s.type === "number" || s.type === "integer") return "number";
  if (s.type === "boolean") return "boolean";
  if (s.type === "null") return "null";
  if (s.type === "array") {
    return `Array<${schemaToTsType(s.items, depth + 1)}>`;
  }
  if (s.type === "object" || (s.properties && typeof s.properties === "object")) {
    if (depth >= 2 || !s.properties || typeof s.properties !== "object") {
      return "Record<string, unknown>";
    }
    const req = new Set(Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === "string") : []);
    const fields = Object.entries(s.properties as Record<string, unknown>).map(([k, v]) => {
      const opt = req.has(k) ? "" : "?";
      const propKey = isSimpleJsIdent(k) ? k : JSON.stringify(k);
      return `${propKey}${opt}: ${schemaToTsType(v, depth + 1)}`;
    });
    return fields.length > 0 ? `{ ${fields.join("; ")} }` : "Record<string, unknown>";
  }
  if (Array.isArray(s.anyOf)) return s.anyOf.map((item) => schemaToTsType(item, depth + 1)).join(" | ");
  if (Array.isArray(s.oneOf)) return s.oneOf.map((item) => schemaToTsType(item, depth + 1)).join(" | ");
  return "unknown";
}

export function formatToolsAsDts(
  entries: ReadonlyArray<{ server: string; tool: UpstreamToolDef }>,
): string {
  const byServer = new Map<string, UpstreamToolDef[]>();
  for (const entry of entries) {
    let list = byServer.get(entry.server);
    if (!list) {
      list = [];
      byServer.set(entry.server, list);
    }
    list.push(entry.tool);
  }
  const chunks: string[] = [];
  for (const [server, tools] of byServer) {
    const serverIdent = toValidIdent(server);
    const lines = [`declare namespace mcp.${serverIdent} {`];
    for (const tool of tools) {
      const desc = String(tool.description ?? "")
        .replace(/\s+/g, " ")
        .replace(/\*\//g, "* /")
        .trim()
        .slice(0, 140);
      if (desc) lines.push(`  /** ${desc} */`);
      const argType = schemaToTsType(tool.inputSchema, 0);
      const toolIdent = toValidIdent(tool.name);
      const optionalArg = argType === "Record<string, unknown>" ? "?" : "";
      lines.push(`  function ${toolIdent}(args${optionalArg}: ${argType}): Promise<unknown>;`);
    }
    lines.push("}");
    chunks.push(lines.join("\n"));
  }
  return chunks.join("\n\n");
}

// ---- Upstream MCP Clients (stdio + Streamable HTTP/SSE) ---------------------

export interface UpstreamClient {
  listTools(opts?: { refresh?: boolean }): Promise<UpstreamToolDef[]>;
  callTool(tool: string, args: unknown): Promise<unknown>;
  close(): Promise<void>;
}

interface PendingStdioRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

function resolveUpstreamTimeoutMs(rawTimeout: number | undefined, fallbackMs: number): number {
  if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
    return fallbackMs;
  }
  return rawTimeout > 3600 ? rawTimeout : rawTimeout * 1000;
}

export class StdioUpstreamClient implements UpstreamClient {
  readonly name: string;
  readonly cfg: GatewayUpstreamServerConfig;
  private nextId = 1;
  private pending = new Map<number, PendingStdioRequest>();
  private proc: ChildProcessWithoutNullStreams | null = null;
  private toolsCache: UpstreamToolDef[] | null = null;
  private initPromise: Promise<void> | null = null;
  private stdoutBuffer: Buffer = Buffer.alloc(0);

  constructor(name: string, cfg: GatewayUpstreamServerConfig) {
    this.name = name;
    this.cfg = cfg;
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  private handleParsedMessage(msg: unknown): void {
    if (!msg || typeof msg !== "object") return;
    const record = msg as Record<string, unknown>;
    if (record.id === undefined || record.id === null) return;
    const id = typeof record.id === "number" ? record.id : Number(record.id);
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (record.error && typeof record.error === "object") {
      const errObj = record.error as Record<string, unknown>;
      const code = typeof errObj.code === "number" ? errObj.code : undefined;
      const message =
        typeof errObj.message === "string" ? errObj.message : JSON.stringify(record.error);
      entry.reject(new UpstreamRpcError(message, { code, errorCode: "rpc_error" }));
    } else if (record.error !== undefined) {
      entry.reject(new UpstreamRpcError(String(record.error), { errorCode: "rpc_error" }));
    } else {
      entry.resolve(record.result);
    }
  }

  private drainStdoutBuffer(): void {
    while (this.stdoutBuffer.length > 0) {
      const preview = this.stdoutBuffer
        .subarray(0, Math.min(this.stdoutBuffer.length, 64))
        .toString("utf8");
      const trimmedPreview = preview.replace(/^[\r\n]+/, "");
      if (trimmedPreview.length < preview.length) {
        const trimBytes = Buffer.byteLength(
          preview.slice(0, preview.length - trimmedPreview.length),
          "utf8",
        );
        this.stdoutBuffer = this.stdoutBuffer.subarray(trimBytes);
        if (this.stdoutBuffer.length === 0) break;
      }

      const headStr = this.stdoutBuffer
        .subarray(0, Math.min(this.stdoutBuffer.length, 32))
        .toString("utf8");
      if (/^Content-Length:/i.test(headStr)) {
        const crlfSep = this.stdoutBuffer.indexOf("\r\n\r\n");
        const lfSep = this.stdoutBuffer.indexOf("\n\n");
        let headerEnd = -1;
        let sepLen = 4;
        if (crlfSep !== -1 && (lfSep === -1 || crlfSep < lfSep)) {
          headerEnd = crlfSep;
          sepLen = 4;
        } else if (lfSep !== -1) {
          headerEnd = lfSep;
          sepLen = 2;
        }
        if (headerEnd === -1) return;
        const headerText = this.stdoutBuffer.subarray(0, headerEnd).toString("utf8");
        const match = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          this.stdoutBuffer = this.stdoutBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = Number(match[1]);
        const totalLen = headerEnd + sepLen + contentLen;
        if (this.stdoutBuffer.length < totalLen) return;
        const bodyStr = this.stdoutBuffer.subarray(headerEnd + sepLen, totalLen).toString("utf8");
        this.stdoutBuffer = this.stdoutBuffer.subarray(totalLen);
        try {
          this.handleParsedMessage(JSON.parse(bodyStr));
        } catch {
          continue;
        }
      } else {
        const nlIndex = this.stdoutBuffer.indexOf("\n");
        if (nlIndex === -1) return;
        const line = this.stdoutBuffer.subarray(0, nlIndex).toString("utf8").trim();
        this.stdoutBuffer = this.stdoutBuffer.subarray(nlIndex + 1);
        if (!line) continue;
        try {
          this.handleParsedMessage(JSON.parse(line));
        } catch {
          continue;
        }
      }
    }
  }

  async ensureConnected(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      if (!this.cfg.command) {
        throw new UpstreamRpcError(`Upstream "${this.name}" is missing command`, { errorCode: "rpc_error" });
      }
      this.stdoutBuffer = Buffer.alloc(0);
      const child = spawn(this.cfg.command, this.cfg.args ?? [], {
        env: { ...process.env, ...(this.cfg.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.proc = child;

      child.stderr.on("data", () => {
        // Swallow upstream stderr so it never pollutes gateway stdio framing.
      });

      child.stdout.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, buf]);
        this.drainStdoutBuffer();
      });

      child.on("error", (err) => {
        this.rejectAllPending(
          new UpstreamRpcError(`Upstream "${this.name}" failed to start: ${err.message}`, {
            errorCode: "rpc_error",
          }),
        );
        this.proc = null;
        this.initPromise = null;
      });

      child.on("exit", (code, signal) => {
        this.rejectAllPending(
          new UpstreamRpcError(
            `Upstream "${this.name}" exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
            { errorCode: "rpc_error" },
          ),
        );
        this.proc = null;
        this.initPromise = null;
      });

      try {
        await this.request("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "paseo-helper-codemode", version: "1.0.0" },
        });
        this.notify("notifications/initialized", {});
      } catch (err) {
        this.initPromise = null;
        await this.close().catch(() => {});
        throw err;
      }
    })();
    return this.initPromise;
  }

  private notify(method: string, params: unknown): void {
    if (!this.proc || !this.proc.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private request(method: string, params: unknown, timeoutMs = 20_000): Promise<Record<string, unknown>> {
    return new Promise((resolveReq, rejectReq) => {
      if (!this.proc || !this.proc.stdin.writable) {
        rejectReq(
          new UpstreamRpcError(`Upstream "${this.name}" process is not running`, {
            errorCode: "rpc_error",
          }),
        );
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(
          new UpstreamRpcError(`Upstream "${this.name}" timed out on ${method}`, {
            errorCode: "rpc_error",
          }),
        );
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolveReq((val && typeof val === "object" ? val : {}) as Record<string, unknown>);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectReq(err);
        },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async listTools(opts?: { refresh?: boolean }): Promise<UpstreamToolDef[]> {
    if (opts?.refresh) {
      this.toolsCache = null;
    }
    if (this.toolsCache) return this.toolsCache;
    await this.ensureConnected();

    const collected: UpstreamToolDef[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page += 1) {
      const res = await this.request("tools/list", cursor !== undefined ? { cursor } : {});
      const pageTools = Array.isArray(res?.tools) ? (res.tools as UpstreamToolDef[]) : [];
      collected.push(...pageTools);
      const nextCursor =
        typeof res?.nextCursor === "string" && res.nextCursor.trim() !== "" ? res.nextCursor.trim() : undefined;
      if (!nextCursor) break;
      cursor = nextCursor;
    }
    this.toolsCache = collected;
    return this.toolsCache;
  }

  async callTool(tool: string, args: unknown): Promise<unknown> {
    await this.ensureConnected();
    const timeoutMs = resolveUpstreamTimeoutMs(this.cfg.timeout, 30_000);
    return this.request("tools/call", { name: tool, arguments: args ?? {} }, timeoutMs);
  }

  async close(): Promise<void> {
    this.rejectAllPending(new UpstreamRpcError(`Upstream "${this.name}" closed`, { errorCode: "rpc_error" }));
    if (this.proc) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // ignore kill error
      }
      this.proc = null;
    }
    this.initPromise = null;
    this.toolsCache = null;
  }
}

export class HttpUpstreamClient implements UpstreamClient {
  readonly name: string;
  readonly cfg: GatewayUpstreamServerConfig;
  private readonly getAuthOptions: () => HelperMcpOptions | undefined;
  private nextId = 1;
  private sessionId: string | null = null;
  private toolsCache: UpstreamToolDef[] | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(
    name: string,
    cfg: GatewayUpstreamServerConfig,
    getAuthOptions: () => HelperMcpOptions | undefined = () => undefined,
  ) {
    this.name = name;
    this.cfg = cfg;
    this.getAuthOptions = getAuthOptions;
  }

  private resolveHeaders(): Record<string, string> {
    const authOpts = this.getAuthOptions();
    const dynamicHeaders =
      authOpts && this.cfg.origin === "helper"
        ? resolveGatewayServerAuthHeaders(authOpts, this.cfg)
        : (this.cfg.baseHeaders ?? this.cfg.headers ?? {});
    return {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...dynamicHeaders,
    };
  }

  private async postJsonRpc(
    payload: Record<string, unknown>,
    headers: Record<string, string>,
  ): Promise<Response> {
    if (!this.cfg.url) {
      throw new UpstreamRpcError(`Upstream "${this.name}" is missing url`, { errorCode: "rpc_error" });
    }
    return fetch(this.cfg.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(resolveUpstreamTimeoutMs(this.cfg.timeout, 25_000)),
    });
  }

  private async rpc(
    method: string,
    params: unknown,
    isNotification = false,
    retriedAuth = false,
    retriedSession = false,
  ): Promise<unknown> {
    const headers = this.resolveHeaders();
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;

    const payload: Record<string, unknown> = isNotification
      ? { jsonrpc: "2.0", method, params }
      : { jsonrpc: "2.0", id: this.nextId++, method, params };

    let res = await this.postJsonRpc(payload, headers);
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (res.status === 401) {
      void res.body?.cancel().catch(() => {});
      if (!retriedAuth) {
        const refreshedHeaders = this.resolveHeaders();
        if (this.sessionId) refreshedHeaders["mcp-session-id"] = this.sessionId;
        res = await this.postJsonRpc(payload, refreshedHeaders);
        const retrySid = res.headers.get("mcp-session-id");
        if (retrySid) this.sessionId = retrySid;
      }
      if (res.status === 401 || res.status === 403) {
        void res.body?.cancel().catch(() => {});
        throw new UpstreamRpcError(
          `auth_expired: HTTP ${res.status} from "${this.name}" — re-authenticate or update static token in Factory.`,
          { httpStatus: res.status, errorCode: "auth_expired" },
        );
      }
    }

    if (res.status === 404 && this.sessionId !== null && method !== "initialize" && !retriedSession) {
      void res.body?.cancel().catch(() => {});
      this.sessionId = null;
      this.initPromise = null;
      await this.ensureConnected();
      return this.rpc(method, params, isNotification, retriedAuth, true);
    }

    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      const errorCode = res.status === 401 || res.status === 403 ? "auth_expired" : "rpc_error";
      throw new UpstreamRpcError(`HTTP ${res.status} ${res.statusText} from "${this.name}"`, {
        httpStatus: res.status,
        errorCode,
      });
    }

    if (isNotification || res.status === 202 || res.status === 204) {
      void res.body?.cancel().catch(() => {});
      return null;
    }

    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const rawText = await res.text();
    if (!rawText.trim()) return null;

    let msg: Record<string, unknown> | undefined;
    if (ct.includes("text/event-stream")) {
      const messages: Array<Record<string, unknown>> = [];
      for (const line of rawText.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const parsed = JSON.parse(data) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              messages.push(parsed as Record<string, unknown>);
            }
          } catch {
            // ignore non-json SSE comments/chunks
          }
        }
      }
      msg = messages.find((m) => m.id === payload.id) ?? messages[messages.length - 1];
      if (!msg) {
        throw new UpstreamRpcError(`Empty SSE response from "${this.name}"`, { errorCode: "rpc_error" });
      }
    } else {
      const parsed = JSON.parse(rawText) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new UpstreamRpcError(`Invalid JSON-RPC response from "${this.name}"`, {
          errorCode: "rpc_error",
        });
      }
      msg = parsed as Record<string, unknown>;
    }

    if (msg.error !== undefined && msg.error !== null) {
      if (typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        const code = typeof errObj.code === "number" ? errObj.code : undefined;
        const message =
          typeof errObj.message === "string" ? errObj.message : JSON.stringify(msg.error);
        throw new UpstreamRpcError(message, { code, errorCode: "rpc_error" });
      }
      throw new UpstreamRpcError(String(msg.error), { errorCode: "rpc_error" });
    }
    return msg.result;
  }

  async ensureConnected(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      try {
        await this.rpc("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "paseo-helper-codemode", version: "1.0.0" },
        });
        await this.rpc("notifications/initialized", {}, true).catch(() => {});
      } catch (err) {
        this.initPromise = null;
        throw err;
      }
    })();
    return this.initPromise;
  }

  async listTools(opts?: { refresh?: boolean }): Promise<UpstreamToolDef[]> {
    if (opts?.refresh) {
      this.toolsCache = null;
      this.sessionId = null;
      this.initPromise = null;
    }
    if (this.toolsCache) return this.toolsCache;
    await this.ensureConnected();

    const collected: UpstreamToolDef[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page += 1) {
      const res = (await this.rpc("tools/list", cursor !== undefined ? { cursor } : {})) as
        | Record<string, unknown>
        | null;
      const pageTools = Array.isArray(res?.tools) ? (res.tools as UpstreamToolDef[]) : [];
      collected.push(...pageTools);
      const nextCursor =
        typeof res?.nextCursor === "string" && res.nextCursor.trim() !== "" ? res.nextCursor.trim() : undefined;
      if (!nextCursor) break;
      cursor = nextCursor;
    }
    this.toolsCache = collected;
    return this.toolsCache;
  }

  async callTool(tool: string, args: unknown): Promise<unknown> {
    await this.ensureConnected();
    return this.rpc("tools/call", { name: tool, arguments: args ?? {} });
  }

  async close(): Promise<void> {
    this.initPromise = null;
    this.sessionId = null;
    this.toolsCache = null;
  }
}

// ---- Policy & Helpers -------------------------------------------------------

function isDeniedTool(toolName: string, denyTools: ReadonlySet<string>): boolean {
  if (denyTools.has(toolName)) return true;
  const canonical = canonicalToolKey(toolName);
  for (const denied of denyTools) {
    if (canonicalToolKey(denied) === canonical) return true;
  }
  return false;
}

function isWriteVerbTool(toolName: string): boolean {
  const trimmed = toolName.trim();
  const ident = toValidIdent(trimmed);
  return (
    WRITE_VERB_RE.test(trimmed) ||
    CAMEL_WRITE_VERB_RE.test(trimmed) ||
    WRITE_VERB_RE.test(ident) ||
    CAMEL_WRITE_VERB_RE.test(ident)
  );
}

function buildServerLookup(serverNames: readonly string[]): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const s of serverNames) {
    lookup.set(s, s);
  }
  for (const s of serverNames) {
    const ident = toValidIdent(s);
    if (!lookup.has(ident)) {
      lookup.set(ident, s);
    }
  }
  return lookup;
}

function resolveUpstreamToolName(tools: readonly UpstreamToolDef[], requestedTool: string): string {
  const exact = tools.find((t) => t.name === requestedTool);
  if (exact) return exact.name;
  const byIdent = tools.find((t) => toValidIdent(t.name) === requestedTool);
  if (byIdent) return byIdent.name;
  return requestedTool;
}

export function formatArgsPreview(args: unknown): string {
  let raw: string;
  try {
    raw = JSON.stringify(args ?? {});
  } catch {
    raw = String(args ?? "");
  }
  if (typeof raw !== "string") raw = "{}";
  const singleLine = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (singleLine.length <= MAX_ARGS_PREVIEW_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_ARGS_PREVIEW_CHARS - 3)}...`;
}

export function normalizeUpstreamResult(res: unknown): { value: unknown; rawBytes: number } {
  if (!res || typeof res !== "object") {
    const rawBytes = Buffer.byteLength(JSON.stringify(res ?? null), "utf8");
    return { value: res, rawBytes };
  }
  const obj = res as Record<string, unknown>;
  if (obj.isError) {
    const msg = Array.isArray(obj.content)
      ? obj.content
          .map((c) => (c && typeof c === "object" && typeof (c as Record<string, unknown>).text === "string" ? (c as Record<string, unknown>).text : ""))
          .join("\n")
      : JSON.stringify(res);
    throw new UpstreamRpcError(msg || "Upstream MCP tool returned isError=true", { errorCode: "rpc_error" });
  }
  if (obj.structuredContent !== undefined) {
    const rawBytes = Buffer.byteLength(JSON.stringify(obj.structuredContent), "utf8");
    return { value: obj.structuredContent, rawBytes };
  }
  if (Array.isArray(obj.content)) {
    const texts = obj.content
      .filter(
        (c): c is { type: string; text: string } =>
          c !== null && typeof c === "object" && (c as Record<string, unknown>).type === "text" && typeof (c as Record<string, unknown>).text === "string",
      )
      .map((c) => c.text);
    const rawText = texts.join("\n");
    const rawBytes = Buffer.byteLength(rawText, "utf8");
    if (texts.length === 1) {
      try {
        return { value: JSON.parse(texts[0]!), rawBytes };
      } catch {
        return { value: texts[0]!, rawBytes };
      }
    }
    if (texts.length > 0) return { value: rawText, rawBytes };
  }
  return { value: res, rawBytes: Buffer.byteLength(JSON.stringify(res), "utf8") };
}

function finalizeExecuteOutput(
  payload: Omit<HelperExecuteResult, "stats">,
  upstreamBytes: number,
  trace: HelperExecuteTraceEntry[],
): HelperExecuteResult {
  const buildWithStats = (base: Omit<HelperExecuteResult, "stats">): HelperExecuteResult => {
    const draft: HelperExecuteResult = {
      ...base,
      stats: { upstreamBytes, returnedBytes: 0, subCalls: trace.length },
    };
    let bytes = Buffer.byteLength(JSON.stringify(draft), "utf8");
    draft.stats.returnedBytes = bytes;
    bytes = Buffer.byteLength(JSON.stringify(draft), "utf8");
    draft.stats.returnedBytes = bytes;
    return draft;
  };

  const full = buildWithStats(payload);
  if (full.stats.returnedBytes <= MAX_RETURN_BYTES) {
    return full;
  }

  const errMsg = `Output exceeded ${MAX_RETURN_BYTES} bytes (${full.stats.returnedBytes} bytes). Filter or aggregate data inside your script before returning.`;
  let boundedTrace = [...trace];
  let candidate = buildWithStats({
    ok: false,
    error: errMsg,
    logs: [],
    _trace: boundedTrace,
  });

  if (candidate.stats.returnedBytes > MAX_RETURN_BYTES) {
    boundedTrace = boundedTrace.map((entry) => ({
      ...entry,
      argsPreview: entry.argsPreview.slice(0, 60),
      ...(entry.error ? { error: entry.error.slice(0, 100) } : {}),
    }));
    candidate = buildWithStats({
      ok: false,
      error: errMsg,
      logs: [],
      _trace: boundedTrace,
    });
  }

  while (candidate.stats.returnedBytes > MAX_RETURN_BYTES && boundedTrace.length > 0) {
    boundedTrace.pop();
    candidate = buildWithStats({
      ok: false,
      error: errMsg,
      logs: [],
      _trace: boundedTrace,
    });
  }

  return candidate;
}

// ---- Gateway Tools Schema ---------------------------------------------------

export const GATEWAY_TOOLS = [
  {
    name: "helper_search",
    description:
      "Search available Helper MCP tools across configured servers and return compact TypeScript signatures (`declare namespace mcp.<server>`). Call this first to inspect exact tool names and parameter types before calling `helper_execute`.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keyword filter matching server name, tool name, description, or argument names.",
        },
        server: {
          type: "string",
          description: "Optional exact upstream server name filter.",
        },
        limit: {
          type: "integer",
          description: "Max matching tools to return (default 10, max 30).",
        },
        refresh: {
          type: "boolean",
          description: "Force-refresh upstream tool schemas and credentials before searching.",
        },
      },
    },
  },
  {
    name: "helper_execute",
    description:
      "Execute a short async JavaScript body inside an isolated OS/Node sandbox with `mcp.<server>.<tool>(args)` RPC bindings. Use loops, `Promise.all`, and `.filter()`/`.map()` inside the script and `return` only the concise final data needed.",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "Async function body using `mcp.<server>.<tool>(args)` and ending with `return ...`.",
        },
        timeoutMs: {
          type: "integer",
          description: "Optional execution timeout in ms (200..60000, default 15000).",
        },
      },
      required: ["code"],
    },
  },
] as const;

// ---- Gateway Instance Factory -----------------------------------------------

export interface CodeModeGatewayOptions {
  context?: Partial<ResolvedGatewayContext>;
  cliFlags?: CodeModeCliFlags;
  upstreamConfigs?: Record<string, GatewayUpstreamServerConfig>;
  probeOsSandbox?: () => OsNetworkSandboxProbeResult;
  nodePath?: string;
}

export interface CodeModeGateway {
  readonly context: ResolvedGatewayContext;
  handleHelperSearch(args?: Record<string, unknown>): Promise<HelperSearchResult & { _seatDenied?: boolean }>;
  handleHelperExecute(args?: Record<string, unknown>): Promise<HelperExecuteResult & { _seatDenied?: boolean }>;
  handleRpcMessage(msg: unknown, write: (payload: unknown) => void): Promise<void>;
  shutdownUpstreams(): Promise<void>;
}

export function createCodeModeGateway(options: CodeModeGatewayOptions = {}): CodeModeGateway {
  const baseContext = resolveGatewayContext(options.cliFlags ?? {});
  const context: ResolvedGatewayContext = {
    ...baseContext,
    ...options.context,
    denyTools: options.context?.denyTools
      ? new Set(options.context.denyTools)
      : baseContext.denyTools,
  };
  const hasExplicitUpstreams = options.upstreamConfigs !== undefined;
  const clients = new Map<string, UpstreamClient>();
  let cachedConfigs: Record<string, GatewayUpstreamServerConfig> | null = null;

  function checkSeatPermission(): string | null {
    if (context.role !== "agent") {
      return `Helper Code Mode gateway is Peer-only (received role="${context.role ?? "unbound"}").`;
    }
    if (!hasExplicitUpstreams && context.stateDir && !context.projectSlug && !context.projectRoot) {
      return "Helper Code Mode gateway denied: no active Project context could be resolved (fail-closed).";
    }
    return null;
  }

  function helperOptions(): HelperMcpOptions {
    return {
      stateDir: context.stateDir,
      userHome: context.userHome,
      ...(context.piAgentDir ? { piAgentDir: context.piAgentDir } : {}),
      piOnly: context.piOnly,
    };
  }

  async function getUpstreamConfigs(opts?: { refresh?: boolean }): Promise<Record<string, GatewayUpstreamServerConfig>> {
    if (options.upstreamConfigs !== undefined) {
      return options.upstreamConfigs;
    }
    if (cachedConfigs !== null && !opts?.refresh) {
      return cachedConfigs;
    }
    const partitions = resolvePeerHelperMcpPartitions({
      ...helperOptions(),
      role: context.role ?? "agent",
      ...(context.projectSlug ? { projectSlug: context.projectSlug } : {}),
      ...(context.projectRoot ? { projectRoot: context.projectRoot } : {}),
      ...(context.worktreeRoot ? { worktreeRoot: context.worktreeRoot } : {}),
      disposition: context.disposition,
      ...(context.provider ? { provider: context.provider } : {}),
    });
    cachedConfigs = partitions.wrapped;
    return cachedConfigs;
  }

  async function closeClient(serverName: string): Promise<void> {
    const existing = clients.get(serverName);
    if (!existing) return;
    clients.delete(serverName);
    await existing.close().catch(() => {});
  }

  async function verifyRepoMcpTrust(serverName: string, cfg: GatewayUpstreamServerConfig): Promise<void> {
    if (cfg.origin !== "repo") return;
    if (hasExplicitUpstreams && (!context.stateDir || !context.projectSlug || !context.projectRoot)) {
      return;
    }
    const effectiveRoot = cfg.repoRoot ?? context.projectRoot;
    const effectiveSlug = context.projectSlug;
    if (!context.stateDir || !effectiveSlug || !effectiveRoot) {
      await closeClient(serverName);
      throw new UpstreamRpcError(
        `approval_required: Repo MCP "${serverName}" cannot be verified without Project context.`,
        { errorCode: "approval_required" },
      );
    }

    let settings;
    try {
      settings = readProjectSettings(context.stateDir, effectiveSlug);
    } catch {
      await closeClient(serverName);
      throw new UpstreamRpcError(
        `approval_required: Project settings unreadable while verifying repo MCP "${serverName}".`,
        { errorCode: "approval_required" },
      );
    }

    const trust = settings.repoMcpTrust && Object.hasOwn(settings.repoMcpTrust, serverName)
      ? settings.repoMcpTrust[serverName]
      : undefined;
    if (!trust) {
      await closeClient(serverName);
      throw new UpstreamRpcError(
        `approval_required: Repo MCP "${serverName}" is not approved in project-settings.json (repoMcpTrust).`,
        { errorCode: "approval_required" },
      );
    }

    const projectInspection = inspectRepoMcps(effectiveRoot);
    if (projectInspection.hasInvalidFile || projectInspection.hasSkippedEntries) {
      await closeClient(serverName);
      throw new UpstreamRpcError(
        `approval_required: Repo MCP configuration in "${effectiveRoot}" is malformed or has invalid entries.`,
        { errorCode: "approval_required" },
      );
    }
    const repoEntry = projectInspection.entries.find((e) => e.name === serverName);
    if (!repoEntry || !repoEntry.enabled || repoEntry.sha256 !== trust.sha256 || (cfg.sha256 && repoEntry.sha256 !== cfg.sha256)) {
      await closeClient(serverName);
      throw new UpstreamRpcError(
        `approval_required: Repo MCP "${serverName}" SHA-256 drifted or was disabled/removed; Owner re-approval required.`,
        { errorCode: "approval_required" },
      );
    }

    if (context.worktreeRoot && resolve(context.worktreeRoot) !== resolve(effectiveRoot)) {
      const wtInspection = inspectRepoMcps(context.worktreeRoot);
      if (wtInspection.hasInvalidFile || wtInspection.hasSkippedEntries) {
        await closeClient(serverName);
        throw new UpstreamRpcError(
          `approval_required: Worktree Repo MCP configuration in "${context.worktreeRoot}" is malformed or has invalid entries.`,
          { errorCode: "approval_required" },
        );
      }
      const wtEntry = wtInspection.entries.find((e) => e.name === serverName);
      if (wtEntry && (!wtEntry.enabled || wtEntry.sha256 !== trust.sha256)) {
        await closeClient(serverName);
        throw new UpstreamRpcError(
          `approval_required: Worktree Repo MCP "${serverName}" SHA-256 drifted or was disabled; Owner re-approval required.`,
          { errorCode: "approval_required" },
        );
      }
    }
  }

  async function getClient(serverName: string, configs: Record<string, GatewayUpstreamServerConfig>): Promise<UpstreamClient | null> {
    const cfg = configs[serverName];
    if (!cfg) return null;
    await verifyRepoMcpTrust(serverName, cfg);
    const existing = clients.get(serverName);
    if (existing) return existing;
    const client: UpstreamClient = cfg.url
      ? new HttpUpstreamClient(serverName, cfg, () => (context.stateDir ? helperOptions() : undefined))
      : new StdioUpstreamClient(serverName, cfg);
    clients.set(serverName, client);
    return client;
  }

  function evaluateToolPolicy(
    server: string,
    cfg: GatewayUpstreamServerConfig,
    candidateTool: string,
  ): string | null {
    if (NATIVE_PASSTHROUGH_MCPS.has(server)) {
      return `Server "${server}" is Native passthrough and cannot be invoked through Code Mode.`;
    }
    if (isDeniedTool(candidateTool, context.denyTools)) {
      return `Blocked by Gateway RPC policy: tool "${candidateTool}" is in denylist.`;
    }
    if (isReadOnlyPeerDisposition(context.disposition)) {
      if (cfg.origin === "repo") {
        return `Blocked by read-only disposition (${context.disposition}): "${server}.${candidateTool}" is not permitted.`;
      }
      if (READ_ONLY_HELPER_MCPS.has(server)) {
        if (isWriteVerbTool(candidateTool)) {
          return `Blocked by read-only disposition (${context.disposition}): "${server}.${candidateTool}" is not permitted.`;
        }
        return null;
      }
      if (getHelperMcpReadOnlyAccess(server, cfg.origin) === "curated") {
        if (!isCuratedReadOnlyToolAllowed(server, candidateTool)) {
          return `Blocked by read-only disposition (${context.disposition}): "${server}.${candidateTool}" is not in the read-only tool allowlist.`;
        }
        return null;
      }
      return `Blocked by read-only disposition (${context.disposition}): "${server}.${candidateTool}" is not permitted.`;
    }
    return null;
  }

  async function shutdownUpstreams(): Promise<void> {
    for (const client of clients.values()) {
      await client.close().catch(() => {});
    }
    clients.clear();
  }

  async function handleHelperSearch(args: Record<string, unknown> = {}): Promise<HelperSearchResult & { _seatDenied?: boolean }> {
    const seatErr = checkSeatPermission();
    if (seatErr) {
      return {
        _seatDenied: true,
        error: seatErr,
        totalServers: 0,
        totalTools: 0,
        matchedCount: 0,
        returnedCount: 0,
        dts: "",
      };
    }

    const refresh = args.refresh === true;
    let configs: Record<string, GatewayUpstreamServerConfig>;
    try {
      configs = await getUpstreamConfigs({ refresh });
    } catch (err) {
      return {
        _seatDenied: true,
        error: err instanceof Error ? err.message : String(err),
        totalServers: 0,
        totalTools: 0,
        matchedCount: 0,
        returnedCount: 0,
        dts: "",
      };
    }
    const targetServer = typeof args.server === "string" && args.server.trim() ? args.server.trim() : undefined;
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 10;
    const limit = Math.max(1, Math.min(rawLimit, 30));

    const serverNames = targetServer
      ? (Object.hasOwn(configs, targetServer) ? [targetServer] : [])
      : Object.keys(configs);

    const allEntries: Array<{ server: string; tool: UpstreamToolDef }> = [];
    const connectionErrors: HelperSearchConnectionError[] = [];

    for (const name of serverNames) {
      try {
        const client = await getClient(name, configs);
        if (!client) continue;
        const cfg = configs[name]!;
        const tools = await client.listTools({ refresh });
        for (const tool of tools) {
          if (evaluateToolPolicy(name, cfg, tool.name) !== null) continue;
          allEntries.push({ server: name, tool });
        }
      } catch (err) {
        const errorCode =
          err instanceof UpstreamRpcError
            ? (err.errorCode ?? (err.httpStatus === 401 || err.httpStatus === 403 ? "auth_expired" : undefined))
            : undefined;
        connectionErrors.push({
          server: name,
          ...(errorCode ? { code: errorCode } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
    const matched = allEntries.filter(({ server, tool }) => {
      if (tokens.length === 0) return true;
      const props =
        tool.inputSchema && typeof tool.inputSchema.properties === "object" && tool.inputSchema.properties !== null
          ? Object.keys(tool.inputSchema.properties as Record<string, unknown>).join(" ")
          : "";
      const haystack = `${server} ${tool.name} ${tool.description ?? ""} ${props}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });

    const sliced = matched.slice(0, limit);
    return {
      totalServers: Object.keys(configs).length,
      totalTools: allEntries.length,
      matchedCount: matched.length,
      returnedCount: sliced.length,
      ...(connectionErrors.length > 0 ? { connectionErrors } : {}),
      dts: formatToolsAsDts(sliced),
    };
  }

  async function handleHelperExecute(args: Record<string, unknown> = {}): Promise<HelperExecuteResult & { _seatDenied?: boolean }> {
    const seatErr = checkSeatPermission();
    if (seatErr) {
      return {
        ...finalizeExecuteOutput(
          { ok: false, error: seatErr, logs: [], _trace: [] },
          0,
          [],
        ),
        _seatDenied: true,
      };
    }

    const code = typeof args.code === "string" ? args.code : "";
    if (!code.trim()) {
      return finalizeExecuteOutput(
        { ok: false, error: "`code` must be a non-empty JavaScript body.", logs: [], _trace: [] },
        0,
        [],
      );
    }
    const codeBytes = Buffer.byteLength(code, "utf8");
    if (codeBytes > MAX_CODE_BYTES) {
      return finalizeExecuteOutput(
        {
          ok: false,
          error: `Code exceeds max size (${MAX_CODE_BYTES} bytes, got ${codeBytes} bytes).`,
          logs: [],
          _trace: [],
        },
        0,
        [],
      );
    }

    const rawTimeout =
      typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
        ? Math.floor(args.timeoutMs)
        : DEFAULT_EXECUTE_TIMEOUT_MS;
    const timeoutMs = Math.max(MIN_EXECUTE_TIMEOUT_MS, Math.min(rawTimeout, MAX_EXECUTE_TIMEOUT_MS));

    const sandboxProbe = (options.probeOsSandbox ?? probeOsNetworkSandbox)();
    if (!sandboxProbe.supported) {
      return finalizeExecuteOutput(
        {
          ok: false,
          error:
            sandboxProbe.detail ??
            "OS network isolation is unavailable on this host; helper_execute fails closed.",
          logs: [],
          _trace: [],
        },
        0,
        [],
      );
    }

    if (!context.runnerPath || !existsSync(context.runnerPath)) {
      return finalizeExecuteOutput(
        {
          ok: false,
          error: `Code Mode runner script not found (${context.runnerPath || "unset"}).`,
          logs: [],
          _trace: [],
        },
        0,
        [],
      );
    }

    const resolvedRunnerPath = realpathWithFallback(context.runnerPath);
    const nodePath = options.nodePath ?? process.execPath;
    const nodeArgs = ["--permission", "--disable-proto=delete", resolvedRunnerPath];
    const spawnSpec = buildOsNetworkIsolatedSpawn(sandboxProbe, nodePath, nodeArgs);
    const runnerEnv: NodeJS.ProcessEnv = isElectronNodeBinary(nodePath)
      ? { ELECTRON_RUN_AS_NODE: "1" }
      : {};

    let configs: Record<string, GatewayUpstreamServerConfig>;
    try {
      configs = await getUpstreamConfigs();
    } catch (err) {
      return {
        ...finalizeExecuteOutput(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            logs: [],
            _trace: [],
          },
          0,
          [],
        ),
        _seatDenied: true,
      };
    }
    const serverNames = Object.keys(configs);
    const serverLookup = buildServerLookup(serverNames);
    const runnerServerNames = [...new Set([...serverNames, ...serverNames.map(toValidIdent)])];

    const trace: HelperExecuteTraceEntry[] = [];
    let upstreamBytes = 0;

    return new Promise((resolveExec) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(spawnSpec.command, spawnSpec.args, {
          env: runnerEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err) {
        resolveExec(
          finalizeExecuteOutput(
            {
              ok: false,
              error: `Failed to spawn sandboxed runner: ${err instanceof Error ? err.message : String(err)}`,
              logs: [],
              _trace: trace,
            },
            upstreamBytes,
            trace,
          ),
        );
        return;
      }

      let settled = false;
      let stderrBuf = "";
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });

      const finish = (payload: Omit<HelperExecuteResult, "stats">) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rl.close();
        resolveExec(finalizeExecuteOutput(payload, upstreamBytes, trace));
      };

      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore kill failure
        }
        finish({
          ok: false,
          error: `Sandbox timed out after ${timeoutMs}ms (SIGKILL)`,
          logs: [],
          _trace: trace,
        });
      }, timeoutMs);

      child.stderr.on("data", (d: Buffer | string) => {
        if (stderrBuf.length < 2048) {
          stderrBuf += Buffer.isBuffer(d) ? d.toString("utf8") : String(d);
        }
      });

      child.on("error", (err) => {
        finish({
          ok: false,
          error: `Sandbox spawn error: ${err.message}`,
          logs: [],
          _trace: trace,
        });
      });

      const sendRpcResult = (frame: { id: number; ok: boolean; value?: unknown; error?: string }) => {
        if (settled || !child.stdin.writable) return;
        try {
          child.stdin.write(`${JSON.stringify({ type: "rpc_result", ...frame })}\n`);
        } catch {
          // ignore closed stdin pipe
        }
      };

      rl.on("line", async (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === "done") {
          finish({
            ok: Boolean(msg.ok),
            ...(msg.ok ? { result: msg.result } : { error: String(msg.error ?? "Sandbox execution failed") }),
            logs: Array.isArray(msg.logs) ? msg.logs.map(String) : [],
            _trace: trace,
          });
          return;
        }

        if (msg.type === "rpc_call") {
          const startedAt = Date.now();
          const callId = Number(msg.id);
          const rawServer = typeof msg.server === "string" ? msg.server : "";
          const requestedTool = typeof msg.tool === "string" ? msg.tool : "";
          const toolArgs = msg.args;
          const server = serverLookup.get(rawServer) ?? rawServer;
          const argsPreview = formatArgsPreview(toolArgs);

          const checkPolicyForTool = (candidateTool: string): string | null => {
            if (!Object.hasOwn(configs, server)) {
              return `Server "${server}" is not permitted in this scope.`;
            }
            return evaluateToolPolicy(server, configs[server]!, candidateTool);
          };

          const preDenyReason = checkPolicyForTool(requestedTool);
          if (preDenyReason) {
            trace.push({
              server,
              tool: requestedTool,
              ok: false,
              blocked: true,
              ms: Date.now() - startedAt,
              resultBytes: 0,
              argsPreview,
              error: preDenyReason,
            });
            sendRpcResult({ id: callId, ok: false, error: preDenyReason });
            return;
          }

          let resolvedToolName = requestedTool;
          try {
            const client = await getClient(server, configs);
            if (!client) {
              throw new UpstreamRpcError(`Server "${server}" is unavailable.`, { errorCode: "rpc_error" });
            }
            let tools = await client.listTools();
            resolvedToolName = resolveUpstreamToolName(tools, requestedTool);

            const resolvedDenyReason = checkPolicyForTool(resolvedToolName);
            if (resolvedDenyReason) {
              trace.push({
                server,
                tool: resolvedToolName,
                ok: false,
                blocked: true,
                ms: Date.now() - startedAt,
                resultBytes: 0,
                argsPreview,
                error: resolvedDenyReason,
              });
              sendRpcResult({ id: callId, ok: false, error: resolvedDenyReason });
              return;
            }

            let rawRes: unknown;
            try {
              rawRes = await client.callTool(resolvedToolName, toolArgs);
            } catch (callErr) {
              if (callErr instanceof UpstreamRpcError && callErr.code === -32601) {
                tools = await client.listTools({ refresh: true });
                resolvedToolName = resolveUpstreamToolName(tools, requestedTool);
                const recheckDenyReason = checkPolicyForTool(resolvedToolName);
                if (recheckDenyReason) {
                  trace.push({
                    server,
                    tool: resolvedToolName,
                    ok: false,
                    blocked: true,
                    ms: Date.now() - startedAt,
                    resultBytes: 0,
                    argsPreview,
                    error: recheckDenyReason,
                  });
                  sendRpcResult({ id: callId, ok: false, error: recheckDenyReason });
                  return;
                }
                rawRes = await client.callTool(resolvedToolName, toolArgs);
              } else {
                throw callErr;
              }
            }

            const { value, rawBytes } = normalizeUpstreamResult(rawRes);
            upstreamBytes += rawBytes;
            trace.push({
              server,
              tool: resolvedToolName,
              ok: true,
              blocked: false,
              ms: Date.now() - startedAt,
              resultBytes: rawBytes,
              argsPreview,
            });
            sendRpcResult({ id: callId, ok: true, value });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            const isBlocked = err instanceof UpstreamRpcError && err.errorCode === "approval_required";
            trace.push({
              server,
              tool: resolvedToolName,
              ok: false,
              blocked: isBlocked,
              ms: Date.now() - startedAt,
              resultBytes: 0,
              argsPreview,
              error: errMsg,
            });
            sendRpcResult({ id: callId, ok: false, error: errMsg });
          }
        }
      });

      child.on("exit", (codeExit, signal) => {
        if (!settled) {
          finish({
            ok: false,
            error: `Sandbox exited unexpectedly (code=${codeExit ?? "null"}, signal=${signal ?? "null"})${
              stderrBuf.trim() ? `: ${stderrBuf.trim()}` : ""
            }`,
            logs: [],
            _trace: trace,
          });
        }
      });

      try {
        child.stdin.write(`${JSON.stringify({ type: "run", code, servers: runnerServerNames })}\n`);
      } catch (err) {
        finish({
          ok: false,
          error: `Failed to write run frame to sandbox: ${err instanceof Error ? err.message : String(err)}`,
          logs: [],
          _trace: trace,
        });
      }
    });
  }

  async function handleRpcMessage(rawMsg: unknown, write: (payload: unknown) => void): Promise<void> {
    if (!rawMsg || typeof rawMsg !== "object") return;
    const msg = rawMsg as Record<string, unknown>;
    if (msg.id === undefined || msg.id === null) return;
    const { id, method, params } = msg;

    if (method === "initialize") {
      write({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "paseo-helper-codemode", version: "1.0.0" },
        },
      });
      return;
    }

    if (method === "ping") {
      write({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      write({ jsonrpc: "2.0", id, result: { tools: GATEWAY_TOOLS } });
      return;
    }

    if (method === "tools/call") {
      const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
      const toolName = typeof p.name === "string" ? p.name : "";
      let toolArgs: Record<string, unknown> = {};
      if (typeof p.arguments === "string") {
        try {
          const parsed = JSON.parse(p.arguments) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            toolArgs = parsed as Record<string, unknown>;
          }
        } catch {
          toolArgs = {};
        }
      } else if (p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments)) {
        toolArgs = p.arguments as Record<string, unknown>;
      }

      if (toolName === "helper_search") {
        const out = await handleHelperSearch(toolArgs);
        const { _seatDenied, ...publicOut } = out;
        write({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(publicOut) }],
            ...(_seatDenied ? { isError: true } : {}),
          },
        });
        return;
      }

      if (toolName === "helper_execute") {
        const out = await handleHelperExecute(toolArgs);
        const { _seatDenied, ...publicOut } = out;
        write({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(publicOut) }],
            ...(_seatDenied ? { isError: true } : {}),
          },
        });
        return;
      }

      write({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      });
      return;
    }

    write({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  }

  return {
    context,
    handleHelperSearch,
    handleHelperExecute,
    handleRpcMessage,
    shutdownUpstreams,
  };
}

function isMainModule(): boolean {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return import.meta.url === pathToFileURL(realpathWithFallback(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const gateway = createCodeModeGateway({
    cliFlags: parseCodeModeCliArgs(process.argv.slice(2)),
  });
  const transport = createJsonRpcTransport(
    (msg) => gateway.handleRpcMessage(msg, (payload) => transport.write(payload)),
    process.stdin,
    process.stdout,
    async () => {
      await gateway.shutdownUpstreams();
      process.exit(0);
    },
    (err, rawMsg) => {
      if (rawMsg && typeof rawMsg === "object" && !Array.isArray(rawMsg)) {
        const id = (rawMsg as { id?: unknown }).id;
        if (id !== undefined && id !== null) {
          transport.write({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }
    },
  );
  transport.start();
}
