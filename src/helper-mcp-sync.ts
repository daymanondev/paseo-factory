import { inspectOpenDesignHost } from "./open-design/open-design.ts";
/** Peer-only Helper MCP discovery, credential ownership, isolated OAuth refresh, and bounded health checks (ADR 0039, ADR 0076). */
import { createHash } from "node:crypto";
import { existsSync, accessSync, constants, readdirSync, readFileSync, lstatSync, mkdirSync, rmSync, symlinkSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { isReadOnlyPeerDisposition, type PeerDisposition } from "./events.ts";
import { readHelperJson as read, writeHelperJson as save } from "./helper-mcp-store.ts";
import { resolveProject } from "./project.ts";
import { readProjectSettings, type ProjectSettings } from "./project-settings.ts";
import { discoverRepoMcps, inspectRepoMcps, type DiscoveredRepoMcp } from "./repo-capabilities.ts";
import { isValidMcpName } from "./safe-id.ts";

export const UNIVERSAL_HELPER_MCPS = ["exa", "context7", "zai-vision", "sequential-thinking"] as const;
export const READ_ONLY_HELPER_MCPS: ReadonlySet<string> = new Set([
  "exa",
  "context7",
  "zai-vision",
  "sequential-thinking",
  "open-design",
]);

export type HelperMcpReadOnlyAccess = "full" | "curated" | "none";

export function canonicalToolKey(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9_$]/g, "_");
}

export const READ_ONLY_TOOL_ALLOWLISTS: Readonly<Record<string, ReadonlySet<string>>> = {
  supabase: new Set([
    "list_tables",
    "list_extensions",
    "list_migrations",
    "list_projects",
    "get_project",
    "list_organizations",
    "get_organization",
    "get_advisors",
    "get_issues",
    "get_cost",
    "get_project_url",
    "get_publishable_keys",
    "generate_typescript_types",
    "list_edge_functions",
    "get_edge_function",
    "list_branches",
    "query_logs",
    "search_docs",
    "list_notebooks",
    "get_notebook",
  ]),
  "notion-mcp-server": new Set([
    "API-get-block-children",
    "API-get-self",
    "API-get-user",
    "API-get-users",
    "API-list-data-source-templates",
    "API-post-search",
    "API-query-data-source",
    "API-retrieve-a-block",
    "API-retrieve-a-comment",
    "API-retrieve-a-data-source",
    "API-retrieve-a-database",
    "API-retrieve-a-page",
    "API-retrieve-a-page-property",
    "API-retrieve-page-markdown",
  ]),
  "atlassian-mcp-server": new Set([
    "atlassianUserInfo",
    "fetch",
    "getAccessibleAtlassianResources",
    "getConfluenceCommentChildren",
    "getConfluencePage",
    "getConfluencePageDescendants",
    "getConfluencePageFooterComments",
    "getConfluencePageInlineComments",
    "getConfluenceSpaces",
    "getIssueLinkTypes",
    "getJiraIssue",
    "getJiraIssueRemoteIssueLinks",
    "getJiraIssueTypeMetaWithFields",
    "getJiraProjectIssueTypesMetadata",
    "getPagesInConfluenceSpace",
    "getTransitionsForJiraIssue",
    "getVisibleJiraProjects",
    "lookupJiraAccountId",
    "search",
    "searchConfluenceUsingCql",
    "searchJiraIssuesUsingJql",
  ]),
  StitchMCP: new Set([
    "list_projects",
    "get_project",
    "list_screens",
    "get_screen",
    "list_design_systems",
    "download_file",
  ]),
  "framelink-figma": new Set(["get_figma_data"]),
};

const NORMALIZED_READ_ONLY_TOOL_ALLOWLISTS = new Map<string, ReadonlySet<string>>(
  Object.entries(READ_ONLY_TOOL_ALLOWLISTS).map(([server, tools]) => [
    server,
    new Set([...tools].map((t) => canonicalToolKey(t))),
  ]),
);

function resolveCuratedAllowlistKey(serverName: string): string | undefined {
  if (Object.hasOwn(READ_ONLY_TOOL_ALLOWLISTS, serverName)) return serverName;
  const lower = serverName.trim().toLowerCase();
  if (lower === "supabase_mcp" || lower === "supabase-mcp") return "supabase";
  if (lower === "stitchmcp") return "StitchMCP";
  return undefined;
}

export const NATIVE_PASSTHROUGH_MCPS: ReadonlySet<string> = new Set([
  "zai-vision",
  "open-design",
  "chrome-devtools-mcp",
  "sequential-thinking",
]);

export type HelperMcpTransportMode = "codemode" | "passthrough";

export function isNativePassthroughMcp(name: string): boolean {
  return NATIVE_PASSTHROUGH_MCPS.has(name);
}

export function getHelperMcpTransportMode(name: string): HelperMcpTransportMode {
  return NATIVE_PASSTHROUGH_MCPS.has(name) ? "passthrough" : "codemode";
}

export function getCuratedReadOnlyTools(serverName: string): ReadonlySet<string> | undefined {
  if (READ_ONLY_HELPER_MCPS.has(serverName) || isNativePassthroughMcp(serverName)) return undefined;
  const key = resolveCuratedAllowlistKey(serverName);
  return key ? NORMALIZED_READ_ONLY_TOOL_ALLOWLISTS.get(key) : undefined;
}

export function getHelperMcpReadOnlyAccess(
  serverName: string,
  origin: "helper" | "repo" = "helper",
): HelperMcpReadOnlyAccess {
  if (origin === "repo") return "none";
  if (READ_ONLY_HELPER_MCPS.has(serverName)) return "full";
  if (!isNativePassthroughMcp(serverName) && getCuratedReadOnlyTools(serverName) !== undefined) {
    return "curated";
  }
  return "none";
}

export function isHelperMcpAllowedForReadOnly(
  serverName: string,
  origin: "helper" | "repo" = "helper",
): boolean {
  return getHelperMcpReadOnlyAccess(serverName, origin) !== "none";
}

export function isCuratedReadOnlyToolAllowed(serverName: string, toolName: string): boolean {
  const allowlist = getCuratedReadOnlyTools(serverName);
  if (!allowlist) return false;
  return allowlist.has(canonicalToolKey(toolName));
}

export type HelperMcpTargetProvider = "pi" | "claude" | "codex" | "opencode";
export const ALL_HELPER_TARGET_PROVIDERS: readonly HelperMcpTargetProvider[] = ["pi", "claude", "codex", "opencode"];
export interface HelperMcpConfigUpdate {
  enabled?: boolean;
  targetProviders?: HelperMcpTargetProvider[];
  vaultSync?: boolean;
}
export type HelperMcpTransport = "stdio" | "http";
export type HelperMcpHealthStatus = "connected" | "auth_expired" | "missing_env" | "unreachable" | "disabled";
export type HelperMcpAuthMode = "static_token" | "factory_oauth" | "host_readonly" | "none";
export interface HelperMcpStaticSecret {
  bearerToken?: string;
  headers?: Record<string, string>;
  updatedAt: string;
}
export interface HelperMcpServerEntry {
  name: string; transport: HelperMcpTransport; command?: string; args?: string[];
  env?: Record<string, string>; url?: string; headers?: Record<string, string>;
  enabled: boolean; targetProviders: HelperMcpTargetProvider[]; vaultSync: boolean; sources: Array<"antigravity" | "pi" | "claude" | "vault" | "factory">;
  status: HelperMcpHealthStatus; statusDetail?: string; oauthExpiresAt?: number; timeout?: number;
  authMode: HelperMcpAuthMode; vaultWarning?: string;
  auth?: Record<string, unknown>;
  oauthRequired?: boolean;
}
export interface HelperMcpOptions { stateDir: string; userHome?: string; piAgentDir?: string; piOnly?: boolean; roleHome?: string }
export interface ProjectHelperMcpOptions extends HelperMcpOptions {
  projectSlug?: string;
  projectRoot?: string;
  disposition?: PeerDisposition;
}
export interface HelperMcpCatalogSnapshot { servers: HelperMcpServerEntry[] }
export interface HelperOAuthBundle {
  serverUrl: string; clientInfo?: { clientId?: string; clientSecret?: string; redirectUris?: string[] };
  tokenUrl?: string;
  origin?: "factory" | "host";
  lastRefreshError?: string;
  tokens: { accessToken: string; refreshToken?: string; expiresAt?: number };
}
export interface OAuthServerMetadata {
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
}
type ObjectMap = Record<string, any>;
const UNSAFE_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function isPlainRecord(value: unknown): value is ObjectMap {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function ownGet<T>(record: unknown, key: string): T | undefined {
  return isPlainRecord(record) && Object.hasOwn(record, key) ? (record[key] as T) : undefined;
}
function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  if (UNSAFE_RECORD_KEYS.has(key)) return;
  Object.defineProperty(record, key, { value, enumerable: true, configurable: true, writable: true });
}
function paths(options: HelperMcpOptions) {
  const userHome = options.userHome ?? homedir();
  return { userHome, peerHome: options.roleHome ?? join(options.stateDir, "pi-agent/agent"), pi: options.piAgentDir ?? join(userHome, ".pi/agent"), ag: join(userHome, ".gemini/antigravity/mcp_oauth_tokens.json") };
}
export function helperOAuthPath(agentDir: string, name: string): string {
  return join(agentDir, "mcp-oauth", `sha256-${createHash("sha256").update(name).digest("hex")}`, "tokens.json");
}
export function helperMcpSecretsPath(stateDir: string): string {
  return join(stateDir, "helper-mcp-secrets.json");
}
export function readHelperMcpSecrets(stateDir: string, strict = false): Record<string, HelperMcpStaticSecret> {
  const raw = read(helperMcpSecretsPath(stateDir), strict);
  const servers = raw.servers;
  if (!isPlainRecord(servers)) return {};
  return Object.fromEntries(
    Object.entries(servers).filter(([key, value]) => isValidMcpName(key) && isPlainRecord(value)),
  ) as Record<string, HelperMcpStaticSecret>;
}
export function hasStaticOverride(secret?: HelperMcpStaticSecret): boolean {
  if (!secret) return false;
  if (typeof secret.bearerToken === "string" && secret.bearerToken.trim() !== "") return true;
  return Object.entries(secret.headers ?? {}).some(([key, value]) => key.toLowerCase() === "authorization" && expand(value).trim() !== "");
}
function staticOverrideHeaders(secret?: HelperMcpStaticSecret): Record<string, string> {
  if (!secret) return {};
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(secret.headers ?? {})) {
    if (typeof value !== "string" || UNSAFE_RECORD_KEYS.has(key)) continue;
    if (secret.bearerToken?.trim() && key.toLowerCase() === "authorization") continue;
    setOwn(headers, key, expand(value));
  }
  if (typeof secret.bearerToken === "string" && secret.bearerToken.trim() !== "") {
    headers.Authorization = `Bearer ${secret.bearerToken.trim()}`;
  }
  return headers;
}
function endpoint(url: string): string { try { const u = new URL(url); return u.origin + u.pathname.replace(/\/$/, ""); } catch { return url; } }
function canonical(name: string, entry: ObjectMap): string {
  if (/^expo[-_]mcp$/i.test(name) || (typeof entry.url === "string" && endpoint(entry.url) === "https://mcp.expo.dev/mcp")) return "expo-mcp";
  if (/^open[-_]design$/i.test(name)) return "open-design";
  const invocation = [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])].join(" ");
  if (/\bchrome-devtools-mcp(?:@|\b)/.test(invocation)) return "chrome-devtools-mcp";
  if (invocation.includes("@z_ai/mcp-server")) return "zai-vision";
  return name;
}
function strings(value: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value).filter((e): e is [string, string] => !UNSAFE_RECORD_KEYS.has(e[0]) && typeof e[1] === "string"),
  );
}
function expand(value: string): string { return value.replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z_0-9]*)\}/g, (_, key) => process.env[key] ?? ""); }
function credentialScore(entry: HelperMcpServerEntry, options: HelperMcpOptions): number {
  const staticSecrets = readHelperMcpSecrets(options.stateDir);
  const oauthBundles = readHelperOAuth(options, [entry]);
  return Object.entries(entry.env ?? {}).filter(([k, v]) => /KEY|TOKEN|SECRET|PASSWORD|OPENAPI_MCP_HEADERS/.test(k) && expand(v).trim()).length + Object.values(entry.headers ?? {}).filter(v => expand(v).trim()).length + (entry.url?.includes("ApiKey=") ? 1 : 0) + (hasStaticOverride(ownGet<HelperMcpStaticSecret>(staticSecrets, entry.name)) ? 20 : 0) + (valid(ownGet<HelperOAuthBundle>(oauthBundles, entry.name)) ? 10 : 0);
}
export function discoverHelperMcps(options: HelperMcpOptions): HelperMcpCatalogSnapshot {
  const p = paths(options), persisted = read(join(options.stateDir, "helper-mcps.json"));
  const staticSecrets = readHelperMcpSecrets(options.stateDir);
  const sources: Array<[HelperMcpServerEntry["sources"][number], ObjectMap]> = [];
  if (!options.piOnly) {
    const primary = join(p.userHome, ".gemini/config/mcp_config.json");
    sources.push(["antigravity", asPlainObject(read(existsSync(primary) ? primary : join(p.userHome, ".gemini/antigravity/mcp_config.json")).mcpServers)]);
  }
  sources.push(["pi", asPlainObject(read(join(p.pi, "mcp.json")).mcpServers)]);
  if (!options.piOnly) sources.push(["claude", asPlainObject(read(join(p.userHome, ".claude.json")).mcpServers)]);
  const stored = Array.isArray(persisted.servers)
    ? Object.fromEntries(
        persisted.servers
          .filter((s: unknown): s is ObjectMap => isPlainRecord(s) && isValidMcpName(s.name))
          .map((s) => [s.name, s]),
      )
    : asPlainObject(persisted.mcpServers);
  const host = inspectOpenDesignHost();
  if (host.cli) sources.push(["factory", { 'open-design': { command: host.binary, args: [host.cli, 'mcp'], env: { ELECTRON_RUN_AS_NODE: '1' }, enabled: false } }]);
  if (existsSync(join(p.userHome, '.agents/skills/expo-overview/SKILL.md'))) sources.push(['factory', { 'expo-mcp': { url: 'https://mcp.expo.dev/mcp', oauthRequired: true, enabled: false } }]);
  sources.push(["factory", stored]);
  const merged = new Map<string, HelperMcpServerEntry>(), disabled = new Set<string>(), currentPiNames = new Set<string>();
  for (const [source, servers] of sources) for (const [alias, raw] of Object.entries(servers)) {
    if (!isPlainRecord(raw) || !isValidMcpName(alias)) continue;
    const value = raw;
    let name = canonical(alias, value);
    if (!isValidMcpName(name)) continue;
    const url = typeof (value.url ?? value.serverUrl) === "string" ? (value.url ?? value.serverUrl) as string : undefined;
    if (!url && typeof value.command !== "string") continue;
    if (url) name = [...merged.values()].find(s => s.url && endpoint(s.url) === endpoint(url))?.name ?? name;
    if (!isValidMcpName(name)) continue;
    const entry: HelperMcpServerEntry = { targetProviders: [...ALL_HELPER_TARGET_PROVIDERS], vaultSync: false, name, transport: url ? "http" : "stdio", enabled: value.enabled !== false && value.disabled !== true,
      sources: source === "factory" && Array.isArray(value.sources) ? value.sources.filter((s: string) => ["antigravity", "pi", "claude", "vault", "factory"].includes(s)) : [source], status: "unreachable", authMode: "none",
      ...(url ? { url } : { command: normalizeCommand(value.command as string, p.userHome), args: Array.isArray(value.args) ? value.args.filter((s: unknown) => typeof s === "string") : [] }),
      ...(strings(value.env) ? { env: strings(value.env) } : {}), ...(strings(value.headers) ? { headers: strings(value.headers) } : {}),
      ...((name === "expo-mcp" || value.auth === "oauth" || value.oauthRequired === true) ? { oauthRequired: true } : {}),
      ...(typeof value.auth === "object" && value.auth !== null ? { auth: value.auth } : {}),
      ...(typeof value.timeout === "number" ? { timeout: value.timeout } : {}), ...(name === "zai-vision" ? { timeout: 300 } : {}) };
    if (source === "pi") currentPiNames.add(name);
    const previous = merged.get(name);
    const cachedDiscovery = source === "factory" && Array.isArray(value.sources) && !value.sources.some((s: string) => s === "factory" || s === "vault");
    if (previous && cachedDiscovery) continue;
    if (!entry.enabled && source !== "factory") disabled.add(name);
    merged.set(name, previous ? { ...(credentialScore(entry, options) > credentialScore(previous, options) ? entry : previous), sources: [...new Set([...previous.sources, ...entry.sources])] } : entry);
  }
  // Existing Factory provider-key conveniences remain available across harnesses.
  const zaiKey = read(join(p.pi, "auth.json")).zai?.key;
  if (typeof zaiKey === "string" && zaiKey.trim()) {
    currentPiNames.add("zai-vision");
    const prev = merged.get("zai-vision");
    merged.set("zai-vision", { targetProviders: [...ALL_HELPER_TARGET_PROVIDERS], vaultSync: false, name: "zai-vision", transport: "stdio", command: "npx", args: ["-y", "@z_ai/mcp-server"], enabled: true, status: "unreachable", authMode: "none", ...prev, env: { ...prev?.env, Z_AI_API_KEY: zaiKey.trim(), Z_AI_MODE: prev?.env?.Z_AI_MODE ?? "ZAI" }, sources: [...new Set([...(prev?.sources ?? []), "pi" as const])], timeout: 300 });
  }
  if (!currentPiNames.has("exa")) {
    const key = read(join(p.pi, "web-search.json")).exaApiKey ?? read(join(dirname(p.pi), "web-search.json")).exaApiKey;
    if (typeof key === "string" && key.trim()) {
      currentPiNames.add("exa");
      merged.set("exa", { targetProviders: [...ALL_HELPER_TARGET_PROVIDERS], vaultSync: false, name: "exa", transport: "http", url: `https://mcp.exa.ai/mcp?exaApiKey=${encodeURIComponent(key.trim())}`, enabled: true,
      sources: [...new Set([...(merged.get("exa")?.sources ?? []), "pi" as const])], status: "unreachable", authMode: "none" });
    }
  }
  const servers = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of servers) {
    const overrideEnabled = ownGet<boolean>(persisted.overrides, entry.name);
    entry.enabled = typeof overrideEnabled === "boolean" ? overrideEnabled
      : !disabled.has(entry.name) && (currentPiNames.has(entry.name) || entry.sources.includes("vault"));
    const targets = ownGet<unknown>(persisted.targets, entry.name);
    entry.targetProviders = Array.isArray(targets) && targets.every(p => ALL_HELPER_TARGET_PROVIDERS.includes(p))
      ? [...new Set<HelperMcpTargetProvider>(targets)] : [...ALL_HELPER_TARGET_PROVIDERS];
    const vaultSyncVal = ownGet<boolean>(persisted.vaultSync, entry.name);
    entry.vaultSync = typeof vaultSyncVal === "boolean" ? vaultSyncVal : entry.sources.includes("vault");
  }
  const bundles = readHelperOAuth(options, servers);
  return { servers: servers.map(entry => {
    const bundle = ownGet<HelperOAuthBundle>(bundles, entry.name);
    const staticSecret = ownGet<HelperMcpStaticSecret>(staticSecrets, entry.name);
    const checked = classify(entry, bundle, p.userHome, staticSecret), cached = ownGet<ObjectMap>(persisted.health, entry.name);
    return checked.status === "connected" && isPlainRecord(cached) && cached.fingerprint === fingerprint(entry, bundle, staticSecret) && Date.now() - cached.at < 300_000
      ? { ...checked, status: cached.status, statusDetail: cached.statusDetail } : checked;
  }) };
}
export function readHelperOAuth(options: HelperMcpOptions, servers: HelperMcpServerEntry[]): Record<string, HelperOAuthBundle> {
  const p = paths(options), ag = options.piOnly ? {} : read(p.ag), saved = read(join(options.stateDir, "helper-mcp-oauth.json"));
  const otherPiTokens = [p.pi, p.peerHome].flatMap(agentDir => {
    try { return readdirSync(join(agentDir, "mcp-oauth")).filter(n => /^sha256-[a-f0-9]+$/.test(n)).map(n => read(join(agentDir, "mcp-oauth", n, "tokens.json"))); } catch { return []; }
  });
  const result: Record<string, HelperOAuthBundle> = {};
  for (const server of servers.filter(s => s.transport === "http")) {
    if (!isValidMcpName(server.name)) continue;
    const candidates: HelperOAuthBundle[] = [];
    for (const [url, raw] of Object.entries(ag) as Array<[string, ObjectMap]>) if (endpoint(url) === endpoint(server.url!)) {
      if (!raw || typeof raw !== "object") continue;
      const token = raw.token ?? {};
      candidates.push({ serverUrl: server.url!, origin: "host", clientInfo: { ...(typeof raw.client_id === "string" ? { clientId: raw.client_id } : {}), ...(typeof raw.client_secret === "string" ? { clientSecret: raw.client_secret } : {}) }, tokenUrl: raw.token_url,
        tokens: { accessToken: typeof token.access_token === "string" ? token.access_token : "", refreshToken: token.refresh_token, ...(token.expiry ? { expiresAt: Date.parse(token.expiry) / 1000 } : {}) } });
    }
    const savedOwn = ownGet<ObjectMap>(saved, server.name);
    const factoryEntries = [
      savedOwn,
      ...(isPlainRecord(saved)
        ? Object.entries(saved)
            .filter(([k, v]) => !UNSAFE_RECORD_KEYS.has(k) && isPlainRecord(v) && typeof v.serverUrl === "string" && endpoint(v.serverUrl) === endpoint(server.url!))
            .map(([, v]) => v)
        : []),
    ];
    for (const raw of factoryEntries) {
      if (isPlainRecord(raw) && isPlainRecord(raw.tokens) && typeof raw.serverUrl === "string" && endpoint(raw.serverUrl) === endpoint(server.url!)) {
        candidates.push({
          ...raw,
          origin: raw.origin === "factory" ? "factory" : "host",
          tokens: { ...raw.tokens, accessToken: typeof raw.tokens.accessToken === "string" ? raw.tokens.accessToken : "" },
        } as HelperOAuthBundle);
      }
    }
    for (const raw of [...otherPiTokens, read(helperOAuthPath(p.pi, server.name)), read(helperOAuthPath(p.peerHome, server.name))]) {
      if (isPlainRecord(raw) && isPlainRecord(raw.tokens) && typeof raw.serverUrl === "string" && endpoint(raw.serverUrl) === endpoint(server.url!)) {
        candidates.push({
          ...raw,
          origin: "host",
          tokens: { ...raw.tokens, accessToken: typeof raw.tokens.accessToken === "string" ? raw.tokens.accessToken : "" },
        } as HelperOAuthBundle);
      }
    }
    candidates.sort((a, b) => {
      const owned = Number(b.origin === "factory") - Number(a.origin === "factory");
      if (owned) return owned;
      const access = Number(!!b.tokens.accessToken) - Number(!!a.tokens.accessToken);
      if (access) return access;
      const expiry = (bundle: HelperOAuthBundle) => bundle.tokens.expiresAt === undefined && bundle.tokens.accessToken ? Infinity : Number.isFinite(bundle.tokens.expiresAt) ? bundle.tokens.expiresAt! : 0;
      return expiry(b) - expiry(a);
    });
    if (candidates.length) {
      const winner = candidates[0];
      // Refresh credentials belong to one client registration, even when harnesses omit metadata.
      const sameOrigin = candidates.filter(c => (c.origin ?? "host") === (winner.origin ?? "host"));
      const client = sameOrigin.find(c => c.clientInfo?.clientId && (!winner.clientInfo?.clientId || c.clientInfo.clientId === winner.clientInfo.clientId));
      const clientInfo = { ...client?.clientInfo, ...winner.clientInfo };
      const compatible = sameOrigin.filter(c => !clientInfo.clientId || c.clientInfo?.clientId === clientInfo.clientId);
      const savedEntry = ownGet<HelperOAuthBundle>(saved, server.name);
      setOwn(result, server.name, {
        ...winner,
        origin: winner.origin ?? "host",
        serverUrl: server.url!,
        tokenUrl: winner.tokenUrl ?? compatible.find(c => c.tokenUrl)?.tokenUrl,
        ...(winner.origin === "factory" && savedEntry?.lastRefreshError && !winner.lastRefreshError ? { lastRefreshError: savedEntry.lastRefreshError } : {}),
        clientInfo,
        tokens: { ...winner.tokens, refreshToken: winner.tokens.refreshToken ?? compatible.find(c => c.tokens.refreshToken)?.tokens.refreshToken },
      });
    }
  }
  return result;
}
function valid(bundle?: HelperOAuthBundle): boolean { return Boolean(bundle?.tokens?.accessToken) && (bundle?.tokens?.expiresAt === undefined || (Number.isFinite(bundle.tokens.expiresAt) && bundle.tokens.expiresAt > Date.now() / 1000)); }
function candidateBinDirs(userHome = homedir()): string[] {
  const nvmRoot = join(userHome, ".nvm/versions/node");
  let nvmDirs: string[] = [];
  try { nvmDirs = readdirSync(nvmRoot).sort().reverse().map(v => join(nvmRoot, v, "bin")); } catch { nvmDirs = []; }
  return [...new Set([...(process.env.PATH ?? "").split(delimiter).filter(Boolean), dirname(process.execPath), ...nvmDirs, "/opt/homebrew/bin", "/usr/local/bin", join(userHome, ".local/bin")])];
}
function normalizeCommand(command: string, userHome = homedir()): string {
  if (!command || (!isAbsolute(command) && !command.includes("/"))) return command;
  try { accessSync(command, constants.X_OK); return command; } catch {
    const base = basename(command);
    if (["npx", "node", "npm", "uvx", "uv", "bunx", "bun"].includes(base) && commandExists(base, userHome)) return base;
    return command;
  }
}
function commandExists(command?: string, userHome = homedir()): boolean {
  if (!command) return false;
  return (isAbsolute(command) || command.includes("/") ? [command] : candidateBinDirs(userHome).map(p => join(p, command))).some(p => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } });
}
function hasDiscoveredAuthHeader(entry: HelperMcpServerEntry): boolean {
  return Object.entries(entry.headers ?? {}).some(([key, value]) => key.toLowerCase() === "authorization" && expand(value).trim() !== "");
}
function classify(entry: HelperMcpServerEntry, bundle?: HelperOAuthBundle, userHome = homedir(), staticSecret?: HelperMcpStaticSecret): HelperMcpServerEntry {
  let status: HelperMcpHealthStatus = "connected", statusDetail: string | undefined;
  let authMode: HelperMcpAuthMode = "none";
  const staticOverrideActive = entry.transport === "http" && hasStaticOverride(staticSecret);
  if (entry.transport === "http") {
    if (staticOverrideActive) authMode = "static_token";
    else if (bundle?.origin === "factory") authMode = "factory_oauth";
    else if (bundle) authMode = "host_readonly";
    else if (hasDiscoveredAuthHeader(entry)) authMode = "static_token";
  }

  if (!entry.enabled) {
    status = "disabled";
  } else if (entry.transport === "stdio") {
    authMode = "none";
    const required = new Set(Object.keys(entry.env ?? {}).filter(k => /KEY|TOKEN|SECRET|PASSWORD|OPENAPI_MCP_HEADERS/.test(k)));
    if (entry.name === "exa") required.add("EXA_API_KEY");
    if (entry.name === "zai-vision") required.add("Z_AI_API_KEY");
    const missing = [...required].filter(k => !expand(entry.env?.[k] ?? "").trim());
    const figma = entry.args?.findIndex(a => a === "--figma-api-key" || a.startsWith("--figma-api-key="));
    if (figma !== undefined && figma >= 0) {
      const key = expand(entry.args?.[figma].split("=").slice(1).join("=") || entry.args?.[figma + 1] || "").trim();
      if (!key || key.startsWith("--")) missing.push("--figma-api-key");
    }
    if (missing.length) { status = "missing_env"; statusDetail = `Missing credentials: ${missing.join(", ")}`; }
    else if (!commandExists(entry.command, userHome)) { status = "unreachable"; statusDetail = "Command unavailable on this host"; }
    else statusDetail = "Command and credentials present; server starts on first use";
  } else if (staticOverrideActive) {
    status = "connected";
    statusDetail = "Static token configured; use Check Connectivity to verify";
  } else if (bundle?.origin === "factory") {
    if (valid(bundle)) {
      status = "connected";
      statusDetail = "Factory OAuth active; use Check Connectivity to verify";
    } else {
      status = "auth_expired";
      statusDetail = bundle.lastRefreshError ?? "Factory OAuth token expired — sign in again or set a static token";
    }
  } else if (bundle) {
    if (valid(bundle)) {
      status = "connected";
      statusDetail = "Using read-only host token (not auto-refreshed by Factory); set a static token or sign in via Factory OAuth for stable access";
    } else {
      status = "auth_expired";
      statusDetail = "Host OAuth token expired (Factory does not refresh host tokens to avoid breaking your IDE) — set a static token or sign in via Factory OAuth";
    }
  } else if (hasDiscoveredAuthHeader(entry)) {
    status = "connected";
    statusDetail = "Static Authorization header configured; use Check Connectivity to verify";
  } else if (entry.oauthRequired || /mcp\.supabase\.com/.test(entry.url ?? "") || entry.auth) {
    status = "auth_expired";
    statusDetail = "Authentication required — set a static token or sign in via Factory OAuth";
  } else {
    status = "connected";
    statusDetail = "Credentials checked; use Check Connectivity to verify connectivity";
  }

  const vaultWarning = entry.enabled && entry.vaultSync && (authMode === "factory_oauth" || authMode === "host_readonly")
    ? "Rotating OAuth tokens are not synced via Private vault; set a Static Token for multi-machine sync or sign in on each machine."
    : undefined;
  return {
    ...entry,
    status,
    statusDetail,
    authMode,
    ...(vaultWarning ? { vaultWarning } : {}),
    ...(authMode !== "static_token" && bundle?.tokens?.expiresAt ? { oauthExpiresAt: bundle.tokens.expiresAt } : {}),
  };
}
/** Break legacy whole-store links before any managed token can be written. */
export function isolateHelperOAuthDirectory(options: HelperMcpOptions, managedNames: string[] = []): void {
  const target = join(paths(options).peerHome, "mcp-oauth");
  const unlink = (path: string) => {
    try { if (lstatSync(path).isSymbolicLink()) rmSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
  unlink(target);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  let discoveredWrapped: string[] = [];
  try {
    discoveredWrapped = discoverHelperMcps(options).servers
      .filter((s) => !isNativePassthroughMcp(s.name))
      .map((s) => s.name);
  } catch {
    discoveredWrapped = [];
  }
  const managed = new Set([
    ...Object.keys(read(join(options.stateDir, "helper-mcp-oauth.json"), true)),
    ...Object.keys(readHelperMcpSecrets(options.stateDir)),
    ...discoveredWrapped,
    ...managedNames,
  ].map(name => basename(dirname(helperOAuthPath("", name)))));
  for (const name of managed) unlink(join(target, name));
  const source = join(paths(options).pi, "mcp-oauth");
  let entries: string[] = [];
  try { entries = readdirSync(source); } catch { /* Host sources are optional and read-only. */ }
  for (const name of entries.filter(name => /^sha256-[a-f0-9]+$/.test(name) && !managed.has(name))) {
    const destination = join(target, name);
    try { lstatSync(destination); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      symlinkSync(join(source, name), destination);
    }
  }
}
function stripPeerOAuthDir(peerHome: string, name: string): void {
  rmSync(dirname(helperOAuthPath(peerHome, name)), { recursive: true, force: true });
}
export function materializeHelperOAuth(options: HelperMcpOptions, bundles: Record<string, HelperOAuthBundle>): void {
  const oauthPath = join(options.stateDir, "helper-mcp-oauth.json");
  const stored = read(oauthPath, true);
  const secrets = readHelperMcpSecrets(options.stateDir);
  const peerHome = paths(options).peerHome;
  const managedNames = new Set([
    ...Object.keys(bundles),
    ...Object.entries(secrets).filter(([, s]) => hasStaticOverride(s)).map(([name]) => name),
  ]);
  isolateHelperOAuthDirectory(options, [...managedNames]);

  const nextStored: Record<string, HelperOAuthBundle> = {};
  for (const [key, val] of Object.entries(stored)) {
    if (!UNSAFE_RECORD_KEYS.has(key) && val && typeof val === "object" && (val as HelperOAuthBundle).origin === "factory") {
      setOwn(nextStored, key, val as HelperOAuthBundle);
    }
  }
  for (const [name, bundle] of Object.entries(bundles)) {
    if (!UNSAFE_RECORD_KEYS.has(name) && bundle.origin === "factory") setOwn(nextStored, name, bundle);
  }
  save(oauthPath, nextStored);

  for (const name of Object.keys(secrets)) {
    if (hasStaticOverride(ownGet(secrets, name)) || !isNativePassthroughMcp(name)) stripPeerOAuthDir(peerHome, name);
  }
  for (const name of Object.keys(nextStored)) {
    if (!isNativePassthroughMcp(name)) stripPeerOAuthDir(peerHome, name);
  }
  for (const [name, bundle] of Object.entries(bundles)) {
    if (UNSAFE_RECORD_KEYS.has(name)) continue;
    if (!isNativePassthroughMcp(name)) {
      stripPeerOAuthDir(peerHome, name);
      continue;
    }
    if (hasStaticOverride(ownGet(secrets, name))) continue;
    // Single-Refresher Law (ADR 0076): Peer copies never carry refreshToken.
    const peerBundle: HelperOAuthBundle = {
      serverUrl: bundle.serverUrl,
      ...(bundle.clientInfo ? { clientInfo: bundle.clientInfo } : {}),
      ...(bundle.tokenUrl ? { tokenUrl: bundle.tokenUrl } : {}),
      tokens: {
        accessToken: bundle.tokens?.accessToken ?? "",
        ...(bundle.tokens?.expiresAt !== undefined ? { expiresAt: bundle.tokens.expiresAt } : {}),
      },
    };
    save(helperOAuthPath(peerHome, name), peerBundle);
  }
}
async function fetchJsonSafe(url: string): Promise<ObjectMap | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === "object" && !Array.isArray(data) ? data as ObjectMap : null;
  } catch {
    return null;
  }
}
export async function discoverOAuthMetadata(serverUrl: string): Promise<OAuthServerMetadata> {
  try {
    const parsed = new URL(serverUrl);
    const cleanPath = parsed.pathname.replace(/\/$/, "");
    const resourceCandidates = cleanPath && cleanPath !== "/"
      ? [`${parsed.origin}/.well-known/oauth-protected-resource${cleanPath}`, `${parsed.origin}/.well-known/oauth-protected-resource`]
      : [`${parsed.origin}/.well-known/oauth-protected-resource`];
    for (const candidate of resourceCandidates) {
      const resourceDoc = await fetchJsonSafe(candidate);
      const authServers = Array.isArray(resourceDoc?.authorization_servers) ? resourceDoc.authorization_servers.filter((u): u is string => typeof u === "string" && u.trim() !== "") : [];
      for (const authServer of authServers) {
        const authOrigin = authServer.replace(/\/$/, "");
        const meta = await fetchJsonSafe(`${authOrigin}/.well-known/oauth-authorization-server`);
        if (meta) {
          return {
            ...(typeof meta.authorization_endpoint === "string" ? { authorizationEndpoint: meta.authorization_endpoint } : {}),
            ...(typeof meta.token_endpoint === "string" ? { tokenEndpoint: meta.token_endpoint } : {}),
            ...(typeof meta.registration_endpoint === "string" ? { registrationEndpoint: meta.registration_endpoint } : {}),
            ...(Array.isArray(meta.scopes_supported) ? { scopesSupported: meta.scopes_supported.filter((s): s is string => typeof s === "string") } : {}),
          };
        }
      }
    }
    const fallback = await fetchJsonSafe(new URL("/.well-known/oauth-authorization-server", parsed.origin).toString());
    if (fallback) {
      return {
        ...(typeof fallback.authorization_endpoint === "string" ? { authorizationEndpoint: fallback.authorization_endpoint } : {}),
        ...(typeof fallback.token_endpoint === "string" ? { tokenEndpoint: fallback.token_endpoint } : {}),
        ...(typeof fallback.registration_endpoint === "string" ? { registrationEndpoint: fallback.registration_endpoint } : {}),
        ...(Array.isArray(fallback.scopes_supported) ? { scopesSupported: fallback.scopes_supported.filter((s): s is string => typeof s === "string") } : {}),
      };
    }
  } catch { /* Invalid URL or network failure falls through cleanly. */ }
  return {};
}
async function refresh(bundle: HelperOAuthBundle, refreshWindowSeconds = 300): Promise<HelperOAuthBundle> {
  // Never-Refresh-Borrowed-Host-Token Law (ADR 0076): never consume or rotate host IDE refresh tokens.
  if (bundle.origin !== "factory") return bundle;
  if (!bundle.tokens.refreshToken) return bundle;
  if (bundle.tokens.accessToken && (bundle.tokens.expiresAt ?? Infinity) > Date.now() / 1000 + refreshWindowSeconds) {
    return bundle.lastRefreshError ? { ...bundle, lastRefreshError: undefined } : bundle;
  }
  try {
    let tokenUrl = bundle.tokenUrl;
    if (!tokenUrl) {
      tokenUrl = (await discoverOAuthMetadata(bundle.serverUrl)).tokenEndpoint;
    }
    if (!tokenUrl) {
      return { ...bundle, lastRefreshError: "OAuth refresh failed: token endpoint unavailable — sign in again or set a static token" };
    }
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: bundle.tokens.refreshToken });
    if (bundle.clientInfo?.clientId) body.set("client_id", bundle.clientInfo.clientId);
    if (bundle.clientInfo?.clientSecret) body.set("client_secret", bundle.clientInfo.clientSecret);
    const response = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const errDoc = await response.json() as ObjectMap;
        if (typeof errDoc.error === "string" && errDoc.error.trim()) {
          detail = typeof errDoc.error_description === "string" && errDoc.error_description.trim()
            ? `${errDoc.error}: ${errDoc.error_description}`
            : errDoc.error;
        }
      } catch { /* Ignore non-JSON error bodies. */ }
      return { ...bundle, tokenUrl, lastRefreshError: `OAuth refresh failed (${detail}) — sign in again or set a static token` };
    }
    const token = await response.json() as ObjectMap;
    if (typeof token.access_token !== "string" || !token.access_token) {
      return { ...bundle, tokenUrl, lastRefreshError: "OAuth refresh failed (missing access_token in response) — sign in again or set a static token" };
    }
    return {
      ...bundle,
      origin: "factory",
      tokenUrl,
      lastRefreshError: undefined,
      tokens: {
        accessToken: token.access_token,
        refreshToken: token.refresh_token ?? bundle.tokens.refreshToken,
        ...(typeof token.expires_in === "number" ? { expiresAt: Math.floor(Date.now() / 1000) + token.expires_in } : {}),
      },
    };
  } catch (error) {
    return {
      ...bundle,
      lastRefreshError: `OAuth refresh failed (${error instanceof Error ? error.message : String(error)})`,
    };
  }
}
function helperHeaders(server: HelperMcpServerEntry, bundle?: HelperOAuthBundle, staticSecret?: HelperMcpStaticSecret): Record<string, string> {
  if (hasStaticOverride(staticSecret)) {
    const base = Object.fromEntries(
      Object.entries(server.headers ?? {})
        .filter(([key]) => key.toLowerCase() !== "authorization")
        .map(([key, value]) => [key, expand(value)]),
    );
    return { ...base, ...staticOverrideHeaders(staticSecret) };
  }
  const headers = Object.fromEntries(Object.entries(server.headers ?? {}).filter(([key]) => !valid(bundle) || key.toLowerCase() !== "authorization").map(([key, value]) => [key, expand(value)]));
  if (valid(bundle)) headers.Authorization = `Bearer ${bundle!.tokens.accessToken}`;
  return headers;
}
export async function probeHelperMcps(
  servers: HelperMcpServerEntry[],
  bundles: Record<string, HelperOAuthBundle> = {},
  secrets: Record<string, HelperMcpStaticSecret> = {},
): Promise<HelperMcpServerEntry[]> {
  return Promise.all(servers.map(async server => {
    const bundle = ownGet<HelperOAuthBundle>(bundles, server.name);
    const secret = ownGet<HelperMcpStaticSecret>(secrets, server.name);
    const entry = classify(server, bundle, undefined, secret);
    if (entry.transport !== "http" || ["disabled", "auth_expired", "missing_env"].includes(entry.status)) return entry;
    try {
      const response = await fetch(expand(entry.url!), { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...helperHeaders(entry, bundle, secret) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "paseo-factory", version: "1" } } }), signal: AbortSignal.timeout(6000) });
      void response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) {
        return { ...entry, status: "auth_expired" as const, statusDetail: `HTTP ${response.status} — token rejected; update static token or re-authenticate` };
      }
      return { ...entry, status: response.ok ? "connected" as const : "unreachable" as const, statusDetail: `HTTP ${response.status}` };
    } catch { return { ...entry, status: "unreachable" as const, statusDetail: "Endpoint did not respond within 6 seconds" }; }
  }));
}
const lastSyncTimes = new Map<string, number>();
async function syncUnlocked(options: HelperMcpOptions & { probe?: boolean; refreshWindowSeconds?: number }): Promise<HelperMcpCatalogSnapshot> {
  // Validate writable aggregates before a refresh can rotate a token remotely.
  read(join(options.stateDir, "helper-mcp-oauth.json"), true);
  read(join(options.stateDir, "helper-mcps.json"), true);
  const secrets = readHelperMcpSecrets(options.stateDir, true);
  const catalog = discoverHelperMcps(options), bundles = readHelperOAuth(options, catalog.servers.filter(s => s.enabled));
  const refreshWindow = options.refreshWindowSeconds ?? 300;
  await Promise.all(Object.entries(bundles).map(async ([name, bundle]) => {
    if (hasStaticOverride(ownGet(secrets, name))) return;
    setOwn(bundles, name, await refresh(bundle, refreshWindow));
  }));
  materializeHelperOAuth(options, bundles);
  const refreshedCatalog = discoverHelperMcps(options);
  const servers = options.probe ? await probeHelperMcps(refreshedCatalog.servers, bundles, secrets) : refreshedCatalog.servers;
  const stored = read(join(options.stateDir, "helper-mcps.json"), true);
  save(join(options.stateDir, "helper-mcps.json"), { ...stored, servers, ...(options.probe ? { health: Object.fromEntries(servers.map(s => [s.name, { fingerprint: fingerprint(s, ownGet(bundles, s.name), ownGet(secrets, s.name)), at: Date.now(), status: s.status, statusDetail: s.statusDetail }])) } : {}) });
  provisionHelperMcpConfig(options);
  lastSyncTimes.set(options.stateDir, Date.now());
  return { servers };
}
export function setHelperMcpEnabled(options: HelperMcpOptions, name: string, update: boolean | HelperMcpConfigUpdate): HelperMcpCatalogSnapshot {
  const previous = discoverHelperMcps(options).servers.find(s => s.name === name);
  if (!previous) throw new Error("Unknown Helper MCP server");
  const config = typeof update === "boolean" ? { enabled: update } : update;
  if (config.targetProviders && !config.targetProviders.every(p => ALL_HELPER_TARGET_PROVIDERS.includes(p))) throw new Error("Unknown Helper MCP target provider");
  const path = join(options.stateDir, "helper-mcps.json"), stored = read(path, true);
  read(join(options.stateDir, "helper-mcp-oauth.json"), true);
  save(path, { ...stored,
    ...(config.enabled !== undefined ? { overrides: { ...stored.overrides, [name]: config.enabled } } : {}),
    ...(config.targetProviders !== undefined ? { targets: { ...stored.targets, [name]: [...new Set(config.targetProviders)] } } : {}),
    ...(config.vaultSync !== undefined ? { vaultSync: { ...stored.vaultSync, [name]: config.vaultSync } } : {}),
  });
  const catalog = discoverHelperMcps(options);
  if (!previous.enabled && config.enabled === true) materializeHelperOAuth(options, readHelperOAuth(options, catalog.servers.filter(s => s.name === name)));
  provisionHelperMcpConfig(options);
  return catalog;
}
function asPlainObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readJsonPlainObject(path: string): Record<string, unknown> {
  try {
    return asPlainObject(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

export function detectProjectHelperMcps(projectRoot?: string, projectSettings?: ProjectSettings): string[] {
  const detected: string[] = [...UNIVERSAL_HELPER_MCPS];
  if (Boolean(projectSettings?.openDesignLink)) {
    detected.push("open-design");
  }
  if (!projectRoot || !existsSync(projectRoot)) {
    return detected;
  }
  let entries: Dirent[];
  try {
    entries = readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    return detected;
  }
  const entryNames = entries.map((e) => e.name);
  const pkg = readJsonPlainObject(join(projectRoot, "package.json"));
  const appJson = readJsonPlainObject(join(projectRoot, "app.json"));
  const deps: Record<string, unknown> = {
    ...asPlainObject(pkg.dependencies),
    ...asPlainObject(pkg.devDependencies),
    ...asPlainObject(pkg.peerDependencies),
  };

  if (
    Object.hasOwn(appJson, "expo") ||
    entryNames.includes("eas.json") ||
    entryNames.some((f) => f === "app.config.ts" || f === "app.config.js" || f === "app.config.mjs") ||
    ["expo", "react-native", "expo-router"].some((k) => Object.hasOwn(deps, k))
  ) {
    detected.push("expo-mcp");
  }

  if (
    entries.some((e) => e.name === "supabase" && e.isDirectory()) ||
    Object.keys(deps).some((k) => k.startsWith("@supabase/"))
  ) {
    detected.push("supabase");
  }

  if (
    ["firebase.json", ".firebaserc", "firestore.rules"].some((f) => entryNames.includes(f)) ||
    ["firebase", "firebase-admin"].some((k) => Object.hasOwn(deps, k)) ||
    Object.keys(deps).some((k) => k.startsWith("@react-native-firebase/"))
  ) {
    detected.push("firebase");
  }

  if (
    entryNames.includes("index.html") ||
    ["next", "vite", "react-dom", "playwright", "@playwright/test"].some((k) => Object.hasOwn(deps, k))
  ) {
    detected.push("chrome-devtools-mcp");
  }

  return [...new Set(detected)];
}

export type RepoMcpTrustState = "trusted" | "approval_required";

export interface ClassifiedRepoMcp extends DiscoveredRepoMcp {
  trustState: RepoMcpTrustState;
  approvedAt?: string;
  trustedSourceFile?: string;
}

function resolveOptionalProjectSlug(projectSlug?: string, projectRoot?: string): string | undefined {
  const normalizedSlug = projectSlug?.trim() || undefined;
  if (normalizedSlug !== undefined) return normalizedSlug;
  const normalizedRoot = projectRoot?.trim() || undefined;
  if (!normalizedRoot) return undefined;
  const resolved = resolveProject(normalizedRoot);
  return resolved.ok ? resolved.slug : undefined;
}

export function classifyRepoMcps(options: {
  stateDir?: string;
  projectSlug?: string;
  projectRoot?: string;
  projectSettings?: ProjectSettings;
}): ClassifiedRepoMcp[] {
  const normalizedRoot = options.projectRoot?.trim() || undefined;
  const repoMcps = discoverRepoMcps(normalizedRoot);
  if (repoMcps.length === 0) return [];

  let settings = options.projectSettings;
  if (settings === undefined && options.stateDir) {
    const slug = resolveOptionalProjectSlug(options.projectSlug, normalizedRoot);
    if (slug) {
      settings = readProjectSettings(options.stateDir, slug);
    }
  }

  const trustMap = settings?.repoMcpTrust;
  return repoMcps.map((entry) => {
    const trust = trustMap && Object.hasOwn(trustMap, entry.name) ? trustMap[entry.name] : undefined;
    const trusted = trust !== undefined && trust.sha256 === entry.sha256;
    return {
      ...entry,
      trustState: trusted ? "trusted" : "approval_required",
      ...(trusted && trust ? { approvedAt: trust.approvedAt, trustedSourceFile: trust.sourceFile } : {}),
    };
  });
}

export function resolveProjectHelperMcps(options: ProjectHelperMcpOptions): HelperMcpServerEntry[] {
  const { servers } = discoverHelperMcps(options);
  let enabled = servers.filter((s) => s.enabled);

  const normalizedSlug = options.projectSlug?.trim() || undefined;
  const normalizedRoot = options.projectRoot?.trim() || undefined;

  if (normalizedSlug !== undefined || normalizedRoot !== undefined) {
    const slug = resolveOptionalProjectSlug(normalizedSlug, normalizedRoot);
    const projectSettings = slug ? readProjectSettings(options.stateDir, slug) : undefined;
    const selectedNames = new Set(
      projectSettings?.helperMcps ?? detectProjectHelperMcps(normalizedRoot, projectSettings),
    );
    enabled = enabled.filter((s) => selectedNames.has(s.name));
  }

  if (options.disposition !== undefined && isReadOnlyPeerDisposition(options.disposition)) {
    enabled = enabled.filter((s) => isHelperMcpAllowedForReadOnly(s.name, "helper"));
  }

  return enabled;
}

/** Keep the existing bridge while replacing the managed helper set. */
function provisionHelperMcpConfig(options: HelperMcpOptions): void {
  const path = join(paths(options).peerHome, "mcp.json"), config = read(path, true);
  const mcpServers = resolveRoleScopedMcpServers({ ...options, role: "agent", pi: true });
  if (isPlainRecord(config.mcpServers) && Object.hasOwn(config.mcpServers, "paseo_factory")) mcpServers.paseo_factory = config.mcpServers.paseo_factory;
  save(path, { ...config, mcpServers });
}
function isElectronNodeProcess(execPath: string): boolean {
  return /Paseo Helper/i.test(execPath) || /electron/i.test(execPath) || process.versions.electron !== undefined;
}

export function resolveRoleScopedMcpServers(
  options: ProjectHelperMcpOptions & {
    role: string;
    pi?: boolean;
    provider?: string;
    worktreeRoot?: string;
    extraRepoRoots?: readonly string[];
    task?: string;
    nodePath?: string;
  },
): Record<string, unknown> {
  if (options.role !== "agent") return {};
  const partitions = resolvePeerHelperMcpPartitions(options);
  if (Object.keys(partitions.wrapped).length === 0) {
    return partitions.passthrough;
  }

  const nodePath = options.nodePath ?? process.execPath;
  const args = [
    join(options.stateDir, "runtime-bin", "helper-codemode.mjs"),
    "--state-dir",
    options.stateDir,
    "--role",
    "agent",
  ];
  if (options.projectSlug?.trim()) args.push("--project", options.projectSlug.trim());
  if (options.projectRoot?.trim()) args.push("--project-root", options.projectRoot.trim());
  if (options.worktreeRoot?.trim()) args.push("--worktree-root", options.worktreeRoot.trim());
  if (options.disposition !== undefined) args.push("--disposition", options.disposition);
  if (options.task?.trim()) args.push("--task", options.task.trim());
  const effectiveProvider = options.pi ? "pi" : options.provider?.trim();
  if (effectiveProvider) args.push("--provider", effectiveProvider);
  if (options.userHome?.trim()) args.push("--user-home", options.userHome.trim());
  if (options.piAgentDir?.trim()) args.push("--pi-agent-dir", options.piAgentDir.trim());
  if (options.piOnly) args.push("--pi-only");

  return {
    ...partitions.passthrough,
    paseo_helper_codemode: {
      command: nodePath,
      args,
      ...(isElectronNodeProcess(nodePath) ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
      ...(options.pi ? { exposure: "direct", lifecycle: "lazy" } : { type: "stdio" }),
    },
  };
}

export interface GatewayUpstreamServerConfig {
  name: string;
  transport: HelperMcpTransport;
  origin: "helper" | "repo";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  baseHeaders?: Record<string, string>;
  auth?: Record<string, unknown>;
  timeout?: number;
  sha256?: string;
  sourceFile?: string;
  repoRoot?: string;
}

export interface ResolvePeerHelperMcpPartitionsOptions extends ProjectHelperMcpOptions {
  role?: string;
  pi?: boolean;
  provider?: string;
  worktreeRoot?: string;
  extraRepoRoots?: readonly string[];
}

export interface PeerHelperMcpPartitions {
  passthrough: Record<string, unknown>;
  wrapped: Record<string, GatewayUpstreamServerConfig>;
  wrappedRepoNames: Set<string>;
}

export function resolveGatewayServerAuthHeaders(
  options: HelperMcpOptions,
  server: { name: string; url?: string; headers?: Record<string, string>; baseHeaders?: Record<string, string> },
): Record<string, string> {
  const secrets = readHelperMcpSecrets(options.stateDir);
  const secret = ownGet<HelperMcpStaticSecret>(secrets, server.name);
  const oauthBundles = server.url
    ? readHelperOAuth(options, [
        {
          name: server.name,
          transport: "http",
          url: server.url,
          enabled: true,
          targetProviders: [...ALL_HELPER_TARGET_PROVIDERS],
          vaultSync: false,
          sources: ["factory"],
          status: "connected",
          authMode: "none",
        },
      ])
    : {};
  const bundle = ownGet<HelperOAuthBundle>(oauthBundles, server.name);
  const baseHeaders = server.baseHeaders ?? server.headers;
  return helperHeaders(
    {
      name: server.name,
      transport: "http",
      url: server.url,
      ...(baseHeaders ? { headers: baseHeaders } : {}),
      enabled: true,
      targetProviders: [...ALL_HELPER_TARGET_PROVIDERS],
      vaultSync: false,
      sources: ["factory"],
      status: "connected",
      authMode: "none",
    },
    bundle,
    secret,
  );
}

export function resolvePeerHelperMcpPartitions(
  options: ResolvePeerHelperMcpPartitionsOptions,
): PeerHelperMcpPartitions {
  const passthrough: Record<string, unknown> = {};
  const wrapped: Record<string, GatewayUpstreamServerConfig> = {};
  const wrappedRepoNames = new Set<string>();
  if (options.role !== undefined && options.role !== "agent") {
    return { passthrough, wrapped, wrappedRepoNames };
  }

  const catalog = discoverHelperMcps(options);
  const catalogNames = new Set(catalog.servers.map((s) => s.name));
  const servers = resolveProjectHelperMcps(options);
  const bundles = readHelperOAuth(options, servers);
  const secrets = readHelperMcpSecrets(options.stateDir);
  const provider = options.pi ? "pi" : options.provider;
  const knownTargetProvider = Boolean(
    provider && ALL_HELPER_TARGET_PROVIDERS.includes(provider as HelperMcpTargetProvider),
  );

  for (const s of servers) {
    const allowedForProvider = knownTargetProvider
      ? s.targetProviders.includes(provider as HelperMcpTargetProvider)
      : s.targetProviders.length > 0;
    if (!allowedForProvider) continue;

    const secret = ownGet<HelperMcpStaticSecret>(secrets, s.name);
    const bundle = ownGet<HelperOAuthBundle>(bundles, s.name);
    const expandedEnv = s.env
      ? Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, expand(v)]))
      : undefined;
    const expandedBaseHeaders = s.headers
      ? Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k, expand(v)]))
      : undefined;
    const computedHeaders =
      s.headers || hasStaticOverride(secret) || valid(bundle) ? helperHeaders(s, bundle, secret) : undefined;

    if (isNativePassthroughMcp(s.name)) {
      passthrough[s.name] = {
        ...(s.url ? { url: expand(s.url) } : { command: s.command, args: s.args?.map(expand) }),
        ...(expandedEnv ? { env: expandedEnv } : {}),
        ...(s.auth && !hasStaticOverride(secret) ? { auth: s.auth } : {}),
        ...(s.timeout ? { timeout: s.timeout } : {}),
        ...(computedHeaders ? { headers: computedHeaders } : {}),
        ...(options.pi ? { exposure: "direct", lifecycle: "lazy" } : { type: s.transport }),
      };
    } else {
      wrapped[s.name] = {
        name: s.name,
        transport: s.transport,
        origin: "helper",
        ...(s.url ? { url: expand(s.url) } : { command: s.command, args: s.args?.map(expand) }),
        ...(expandedEnv ? { env: expandedEnv } : {}),
        ...(s.auth && !hasStaticOverride(secret) ? { auth: s.auth } : {}),
        ...(s.timeout ? { timeout: s.timeout } : {}),
        ...(computedHeaders ? { headers: computedHeaders } : {}),
        ...(expandedBaseHeaders ? { baseHeaders: expandedBaseHeaders } : {}),
      };
    }
  }

  const normalizedRoot = options.projectRoot?.trim() || undefined;
  const normalizedSlug = options.projectSlug?.trim() || undefined;
  const allowRepoMcps = options.disposition === undefined || !isReadOnlyPeerDisposition(options.disposition);
  if (allowRepoMcps && normalizedRoot !== undefined) {
    const classifiedRepoMcps = classifyRepoMcps({
      stateDir: options.stateDir,
      projectSlug: normalizedSlug,
      projectRoot: normalizedRoot,
    });
    for (const r of classifiedRepoMcps) {
      if (r.trustState !== "trusted" || !r.enabled) continue;
      if (Object.hasOwn(passthrough, r.name) || Object.hasOwn(wrapped, r.name) || catalogNames.has(r.name)) continue;
      const expandedEnv = r.env
        ? Object.fromEntries(Object.entries(r.env).map(([k, v]) => [k, expand(v)]))
        : undefined;
      const expandedHeaders = r.headers
        ? Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k, expand(v)]))
        : undefined;
      wrappedRepoNames.add(r.name);
      wrapped[r.name] = {
        name: r.name,
        transport: r.transport,
        origin: "repo",
        ...(r.url ? { url: expand(r.url) } : { command: r.command, args: (r.args ?? []).map(expand) }),
        ...(expandedEnv ? { env: expandedEnv } : {}),
        ...(r.timeout ? { timeout: r.timeout } : {}),
        ...(expandedHeaders ? { headers: expandedHeaders, baseHeaders: expandedHeaders } : {}),
        sha256: r.sha256,
        sourceFile: r.sourceFile,
        repoRoot: normalizedRoot,
      };
    }

    const extraRoots: string[] = [];
    const seenRoots = new Set<string>([resolve(normalizedRoot)]);
    for (const candidate of [options.worktreeRoot, ...(options.extraRepoRoots ?? [])]) {
      const trimmed = candidate?.trim();
      if (!trimmed) continue;
      const resolvedRoot = resolve(trimmed);
      if (seenRoots.has(resolvedRoot)) continue;
      seenRoots.add(resolvedRoot);
      extraRoots.push(trimmed);
    }
    for (const extraRoot of extraRoots) {
      const inspection = inspectRepoMcps(extraRoot);
      if (inspection.hasInvalidFile || inspection.hasSkippedEntries) {
        for (const repoName of wrappedRepoNames) {
          delete wrapped[repoName];
        }
        wrappedRepoNames.clear();
        break;
      }
      if (inspection.entries.length > 0) {
        const extraClassified = classifyRepoMcps({
          stateDir: options.stateDir,
          projectSlug: normalizedSlug,
          projectRoot: extraRoot,
        });
        for (const r of extraClassified) {
          if (r.trustState !== "trusted" || !r.enabled) {
            delete wrapped[r.name];
            wrappedRepoNames.delete(r.name);
          }
        }
      }
    }
  }

  return { passthrough, wrapped, wrappedRepoNames };
}
export interface ProjectHelperMcpRosterEntry {
  name: string;
  transport: HelperMcpTransport;
  transportMode?: HelperMcpTransportMode;
  readOnlyAccess?: HelperMcpReadOnlyAccess;
  enabled: boolean;
  status: HelperMcpHealthStatus | "approval_required";
  origin?: "helper" | "repo";
  trustState?: RepoMcpTrustState;
}

export function resolveProjectHelperMcpRoster(
  options: ProjectHelperMcpOptions & { includeApprovalRequiredRepoMcps?: boolean },
): ProjectHelperMcpRosterEntry[] {
  const catalogNames = new Set(
    discoverHelperMcps(options).servers.map((s) => s.name),
  );
  const helpers = resolveProjectHelperMcps(options);
  const roster: ProjectHelperMcpRosterEntry[] = helpers.map((s) => ({
    name: s.name,
    transport: s.transport,
    transportMode: getHelperMcpTransportMode(s.name),
    readOnlyAccess: getHelperMcpReadOnlyAccess(s.name, "helper"),
    enabled: s.enabled,
    status: s.status,
    origin: "helper",
  }));

  const normalizedRoot = options.projectRoot?.trim() || undefined;
  const normalizedSlug = options.projectSlug?.trim() || undefined;
  const allowRepoMcps =
    options.disposition === undefined || !isReadOnlyPeerDisposition(options.disposition);
  const includeApprovalRequired = options.includeApprovalRequiredRepoMcps !== false;

  if (allowRepoMcps && normalizedRoot !== undefined) {
    const existingNames = new Set(roster.map((entry) => entry.name));
    const classified = classifyRepoMcps({
      stateDir: options.stateDir,
      projectSlug: normalizedSlug,
      projectRoot: normalizedRoot,
    });
    for (const r of classified) {
      if (!r.enabled) continue;
      if (r.trustState !== "trusted" && !includeApprovalRequired) continue;
      if (existingNames.has(r.name) || catalogNames.has(r.name)) continue;
      existingNames.add(r.name);
      roster.push({
        name: r.name,
        transport: r.transport,
        transportMode: "codemode",
        readOnlyAccess: "none",
        enabled: true,
        status: r.trustState === "trusted" ? "connected" : "approval_required",
        origin: "repo",
        trustState: r.trustState,
      });
    }
  }

  return roster;
}

export function filterHelperMcpRosterForProject(
  servers: readonly ProjectHelperMcpRosterEntry[],
  options: {
    projectRoot?: string;
    projectSettings?: ProjectSettings;
    disposition?: PeerDisposition;
    includeApprovalRequiredRepoMcps?: boolean;
  },
): ProjectHelperMcpRosterEntry[] {
  const normalizedRoot = options.projectRoot?.trim() || undefined;
  const selectedNames = new Set(
    options.projectSettings?.helperMcps ??
      detectProjectHelperMcps(normalizedRoot, options.projectSettings),
  );
  const readOnly =
    options.disposition !== undefined && isReadOnlyPeerDisposition(options.disposition);
  const includeApprovalRequired =
    options.includeApprovalRequiredRepoMcps ?? options.disposition === undefined;

  return servers.filter((s) => {
    if (!s.enabled) return false;
    if (s.origin === "repo") {
      if (readOnly) return false;
      if (
        !includeApprovalRequired &&
        (s.trustState === "approval_required" || s.status === "approval_required")
      ) {
        return false;
      }
      return true;
    }
    if (!selectedNames.has(s.name)) return false;
    if (readOnly && !isHelperMcpAllowedForReadOnly(s.name, s.origin)) return false;
    return true;
  });
}

/** Public surface/prompt projection deliberately contains no credentials or endpoints. */
export function helperMcpRoster(servers: HelperMcpServerEntry[]) {
  return servers.map(({ name, transport, enabled, targetProviders, vaultSync, sources, status, statusDetail, oauthExpiresAt, authMode, vaultWarning }) => ({
    name, transport, enabled, targetProviders, vaultSync, sources, status, statusDetail, oauthExpiresAt, authMode, ...(vaultWarning ? { vaultWarning } : {}),
  }));
}
function normalizeRosterProvider(provider?: string): string | undefined {
  if (typeof provider !== "string") return undefined;
  const head = provider.trim().toLowerCase().split("/")[0]?.trim() ?? "";
  if (!head) return undefined;
  return head === "agy" ? "antigravity" : head;
}

function entryTransportMode(entry: ProjectHelperMcpRosterEntry): HelperMcpTransportMode {
  return entry.transportMode ?? (entry.origin === "repo" || entry.trustState !== undefined ? "codemode" : getHelperMcpTransportMode(entry.name));
}

export function renderHelperMcpRoster(
  servers: readonly ProjectHelperMcpRosterEntry[],
  options?: { role?: "lead" | "agent"; provider?: string; disposition?: PeerDisposition },
): string {
  const enabled = servers.filter((s) => s.enabled);
  const isReadOnly =
    options?.disposition !== undefined && isReadOnlyPeerDisposition(options.disposition);
  const normalizedProvider = normalizeRosterProvider(options?.provider);
  const isNonAgyPeer =
    options?.role === "agent" && normalizedProvider !== undefined && normalizedProvider !== "antigravity";
  const isAgyPeer = options?.role === "agent" && normalizedProvider === "antigravity";
  const hasCodemode = enabled.some((s) => entryTransportMode(s) === "codemode");
  const hasPassthrough = enabled.some((s) => entryTransportMode(s) === "passthrough");

  const invocationHints: string[] = [];
  if (enabled.length > 0) {
    if (isNonAgyPeer) {
      if (hasCodemode) {
        invocationHints.push(
          `Invoke [Code Mode] servers via \`paseo_helper_codemode\` (\`helper_search\` with \`query\`/\`queries\`, \`helper_execute\` with \`mcp.<server>.<tool>(args)\`, \`api(...)\`, \`store\`/\`load\`)${
            hasPassthrough ? " and [Passthrough] servers via their native MCP tools" : ""
          }.`,
        );
      } else if (hasPassthrough) {
        invocationHints.push("Invoke [Passthrough] servers via their native MCP tools.");
      }
    } else if (isAgyPeer) {
      if (hasCodemode) {
        invocationHints.push(
          `Antigravity seats: invoke [Code Mode] servers via \`paseo-factory_helper_codemode\` (\`helper_search\` with \`query\`/\`queries\`, \`helper_execute\` with \`mcp.<server>.<tool>(args)\`, \`api(...)\`, \`store\`/\`load\`)${
            hasPassthrough ? " and [Passthrough] servers via `paseo-factory_helper_<name>`" : ""
          }, not legacy <name> or <name>_mcp.`,
        );
      } else if (hasPassthrough) {
        invocationHints.push(
          "Antigravity seats: invoke [Passthrough] servers via `paseo-factory_helper_<name>` (e.g. `paseo-factory_helper_zai-vision`), not legacy <name> or <name>_mcp.",
        );
      }
    } else {
      if (hasCodemode) {
        invocationHints.push(
          `Non-Antigravity Peers: invoke [Code Mode] servers via \`paseo_helper_codemode\` (\`helper_search\` with \`query\`/\`queries\`, \`helper_execute\` with \`api(...)\`, \`store\`/\`load\`); Antigravity seats: invoke [Code Mode] servers via \`paseo-factory_helper_codemode\`${
            hasPassthrough ? " and [Passthrough] servers via `paseo-factory_helper_<name>` (e.g. `paseo-factory_helper_zai-vision`)" : ""
          }, not legacy <name> or <name>_mcp.`,
        );
      } else if (hasPassthrough) {
        invocationHints.push(
          "Antigravity seats: invoke [Passthrough] servers via `paseo-factory_helper_<name>` (e.g. `paseo-factory_helper_zai-vision`), not legacy <name> or <name>_mcp.",
        );
      }
    }
  }

  const repoNote = enabled.some((s) => s.origin === "repo")
    ? [
        isNonAgyPeer
          ? "Note: Approved Repo MCPs (.mcp.json / .pi/mcp.json) run via Code Mode (`paseo_helper_codemode`)."
          : "Note: Approved Repo MCPs (.mcp.json / .pi/mcp.json) run via Code Mode across all 4 Peer providers (Pi, Claude Code, Codex, OpenCode, and Antigravity).",
      ]
    : [];

  const formatEntry = (s: ProjectHelperMcpRosterEntry): string => {
    const modeLabel = entryTransportMode(s) === "passthrough" ? "Passthrough" : "Code Mode";
    const readOnlyAccess = s.readOnlyAccess ?? getHelperMcpReadOnlyAccess(s.name, s.origin);
    const readOnlyLabel = isReadOnly && readOnlyAccess === "curated" ? " · read-only tools" : "";
    if (s.trustState === "approval_required" || s.status === "approval_required") {
      return `${s.name} [${s.transport} · approval_required · ${modeLabel}] — pending Owner approval before dispatch`;
    }
    if (s.trustState === "trusted") {
      return `${s.name} [${s.transport} · repo · trusted · ${modeLabel}]`;
    }
    return `${s.name} [${s.transport} · ${s.status} · ${modeLabel}${readOnlyLabel}]${["auth_expired", "missing_env"].includes(s.status) ? " — WARNING: credentials need Owner attention before dependent dispatch" : ""}`;
  };
  return [
    "Available Peer Helper MCPs:",
    ...enabled.map(formatEntry),
    ...(enabled.length ? invocationHints : ["none configured"]),
    ...repoNote,
  ].join("\n");
}

function fingerprint(server: HelperMcpServerEntry, bundle?: HelperOAuthBundle, staticSecret?: HelperMcpStaticSecret): string {
  return createHash("sha256").update(JSON.stringify([server.command, server.args, server.env, server.url, server.headers, bundle?.tokens, staticSecret])).digest("hex");
}
const syncOperations = new Map<string, Promise<unknown>>();
function runSerialized<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const previous = syncOperations.get(stateDir) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(fn);
  syncOperations.set(stateDir, pending);
  return pending.finally(() => { if (syncOperations.get(stateDir) === pending) syncOperations.delete(stateDir); });
}
/** Serialize refresh-token rotation across simultaneous Peer creates and Owner sync. */
export async function syncHelperMcps(options: HelperMcpOptions & { probe?: boolean; refreshWindowSeconds?: number }): Promise<HelperMcpCatalogSnapshot> {
  return runSerialized(options.stateDir, () => syncUnlocked(options));
}
export function hasExpiringFactoryOAuth(options: HelperMcpOptions, refreshWindowSeconds = 600): boolean {
  const catalog = discoverHelperMcps(options);
  const secrets = readHelperMcpSecrets(options.stateDir);
  const enabledHttp = catalog.servers.filter(s => s.enabled && s.transport === "http" && !hasStaticOverride(ownGet(secrets, s.name)));
  if (enabledHttp.length === 0) return false;
  const bundles = readHelperOAuth(options, enabledHttp);
  const threshold = Date.now() / 1000 + refreshWindowSeconds;
  return enabledHttp.some(server => {
    const bundle = ownGet<HelperOAuthBundle>(bundles, server.name);
    return bundle?.origin === "factory" && Boolean(bundle?.tokens?.refreshToken) && (bundle?.tokens?.expiresAt ?? Infinity) <= threshold;
  });
}
export async function syncHelperMcpsIfNeeded(
  options: HelperMcpOptions & { minIntervalMs?: number; probe?: boolean; refreshWindowSeconds?: number },
): Promise<HelperMcpCatalogSnapshot> {
  const minIntervalMs = options.minIntervalMs ?? 30_000;
  const refreshWindow = options.refreshWindowSeconds ?? 300;
  const lastAt = lastSyncTimes.get(options.stateDir) ?? 0;
  if (Date.now() - lastAt >= minIntervalMs || hasExpiringFactoryOAuth(options, refreshWindow)) {
    return syncHelperMcps(options);
  }
  return discoverHelperMcps(options);
}
export async function setHelperMcpStaticToken(
  options: HelperMcpOptions & { probe?: boolean },
  name: string,
  input: { bearerToken?: string; headers?: Record<string, string> },
): Promise<HelperMcpCatalogSnapshot> {
  return runSerialized(options.stateDir, async () => {
    const catalog = discoverHelperMcps(options);
    const target = catalog.servers.find(s => s.name === name);
    if (!target) throw new Error("Unknown Helper MCP server");
    if (target.transport !== "http") throw new Error("Static tokens are only supported for HTTP Helper MCP servers");
    const bearerToken = typeof input.bearerToken === "string" ? input.bearerToken.trim() : undefined;
    const headers = strings(input.headers);
    const nextSecret: HelperMcpStaticSecret = {
      ...(bearerToken ? { bearerToken } : {}),
      ...(headers && Object.keys(headers).length ? { headers } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (!hasStaticOverride(nextSecret)) throw new Error("Static token cannot be empty");

    const secrets = readHelperMcpSecrets(options.stateDir, true);
    setOwn(secrets, name, nextSecret);
    save(helperMcpSecretsPath(options.stateDir), { servers: secrets });
    stripPeerOAuthDir(paths(options).peerHome, name);

    const mcpsPath = join(options.stateDir, "helper-mcps.json");
    const stored = read(mcpsPath, true);
    const health = { ...(isPlainRecord(stored.health) ? stored.health : {}) };
    delete health[name];
    save(mcpsPath, { ...stored, health });

    const refreshed = discoverHelperMcps(options);
    const shouldProbe = options.probe !== false;
    if (shouldProbe) {
      const updatedTarget = refreshed.servers.find(s => s.name === name);
      if (updatedTarget && updatedTarget.enabled) {
        const [probed] = await probeHelperMcps([updatedTarget], {}, secrets);
        const latestStored = read(mcpsPath, true);
        save(mcpsPath, {
          ...latestStored,
          servers: refreshed.servers.map(s => s.name === name ? probed : s),
          health: {
            ...(isPlainRecord(latestStored.health) ? latestStored.health : {}),
            [name]: { fingerprint: fingerprint(probed, undefined, nextSecret), at: Date.now(), status: probed.status, statusDetail: probed.statusDetail },
          },
        });
        provisionHelperMcpConfig(options);
        return { servers: refreshed.servers.map(s => s.name === name ? probed : s) };
      }
    }
    provisionHelperMcpConfig(options);
    return refreshed;
  });
}
export async function clearHelperMcpAuth(options: HelperMcpOptions, name: string): Promise<HelperMcpCatalogSnapshot> {
  return runSerialized(options.stateDir, async () => {
    const target = discoverHelperMcps(options).servers.find(s => s.name === name);
    if (!target) throw new Error("Unknown Helper MCP server");

    const secrets = readHelperMcpSecrets(options.stateDir, true);
    if (Object.hasOwn(secrets, name)) {
      delete secrets[name];
      save(helperMcpSecretsPath(options.stateDir), { servers: secrets });
    }
    const oauthPath = join(options.stateDir, "helper-mcp-oauth.json");
    const storedOAuth = read(oauthPath, true);
    if (isPlainRecord(storedOAuth) && Object.hasOwn(storedOAuth, name)) {
      delete storedOAuth[name];
      save(oauthPath, storedOAuth);
    }
    stripPeerOAuthDir(paths(options).peerHome, name);

    const mcpsPath = join(options.stateDir, "helper-mcps.json");
    const storedMcps = read(mcpsPath, true);
    if (isPlainRecord(storedMcps.health) && Object.hasOwn(storedMcps.health, name)) {
      const health = { ...storedMcps.health };
      delete health[name];
      save(mcpsPath, { ...storedMcps, health });
    }
    provisionHelperMcpConfig(options);
    return discoverHelperMcps(options);
  });
}
export async function saveFactoryOAuthBundle(
  options: HelperMcpOptions & { probe?: boolean },
  name: string,
  bundle: Omit<HelperOAuthBundle, "origin">,
): Promise<HelperMcpCatalogSnapshot> {
  return runSerialized(options.stateDir, async () => {
    const target = discoverHelperMcps(options).servers.find(s => s.name === name);
    if (!target) throw new Error("Unknown Helper MCP server");
    if (target.transport !== "http") throw new Error("OAuth grants are only supported for HTTP Helper MCP servers");

    // Clear any prior static override for this server so the new Factory OAuth session takes effect cleanly.
    const secrets = readHelperMcpSecrets(options.stateDir, true);
    if (Object.hasOwn(secrets, name)) {
      delete secrets[name];
      save(helperMcpSecretsPath(options.stateDir), { servers: secrets });
    }

    const oauthPath = join(options.stateDir, "helper-mcp-oauth.json");
    read(oauthPath, true);
    const factoryBundle: HelperOAuthBundle = { ...bundle, origin: "factory", lastRefreshError: undefined };
    materializeHelperOAuth(options, { [name]: factoryBundle });

    const mcpsPath = join(options.stateDir, "helper-mcps.json");
    const storedMcps = read(mcpsPath, true);
    const health = { ...(isPlainRecord(storedMcps.health) ? storedMcps.health : {}) };
    delete health[name];
    save(mcpsPath, { ...storedMcps, health });

    const refreshed = discoverHelperMcps(options);
    const shouldProbe = options.probe !== false;
    if (shouldProbe) {
      const updatedTarget = refreshed.servers.find(s => s.name === name);
      if (updatedTarget && updatedTarget.enabled) {
        const bundles = readHelperOAuth(options, [updatedTarget]);
        const [probed] = await probeHelperMcps([updatedTarget], bundles, secrets);
        const latestStored = read(mcpsPath, true);
        save(mcpsPath, {
          ...latestStored,
          servers: refreshed.servers.map(s => s.name === name ? probed : s),
          health: {
            ...(isPlainRecord(latestStored.health) ? latestStored.health : {}),
            [name]: { fingerprint: fingerprint(probed, ownGet(bundles, name), ownGet(secrets, name)), at: Date.now(), status: probed.status, statusDetail: probed.statusDetail },
          },
        });
        provisionHelperMcpConfig(options);
        return { servers: refreshed.servers.map(s => s.name === name ? probed : s) };
      }
    }
    provisionHelperMcpConfig(options);
    return refreshed;
  });
}
