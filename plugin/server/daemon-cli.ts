/**
 * The daemon bridge (v0.0.13, ADR 0009 §3; updated ADR 0086): the few daemon
 * acts the in-process PaseoApi does not expose — setting a live agent's model
 * or thinking option, and stopping a running agent — speak Paseo's session
 * WebSocket (`<home>/paseo.pid` + `<home>/local-credential`). `stopAgentViaCli`
 * retains a plain `paseo agent stop` CLI fallback; model/thinking updates are
 * WebSocket-only. All are best-effort callers: a failure is a named reason in
 * the reply, never a thrown error — the config of record stays lanes.json
 * either way.
 *
 * v0.0.17 (ADR 0012 §2–§4): the session WebSocket grew a payload-returning
 * core (`daemonWsRequestPayload`) and the plugin lifecycle trio
 * (`listDaemonPlugins` / `installDaemonPlugin` / `manageDaemonPlugin`) speaks
 * Paseo's native plugin.* messages over it, CLI fallbacks behind — every
 * function takes the daemon `home` first.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { isElectronNodeBinary } from "./core/pi-home.ts";
import { healFactoryRoleProvidersInConfig } from "./core/role-providers.ts";
import type {
  ImportRevivableAgentInput,
  RevivableFetchedAgent,
  RevivablePersistenceHandle,
  ReviveAgentOutcome,
  ReviveAgentOverrides,
  ReviveDaemonBridge,
} from "./core/revivable-seats.ts";

export type DaemonReply = { ok: true } | { ok: false; reason: string };

/** How long a bridge call may take before the socket/child is closed. */
export const BRIDGE_TIMEOUT_MS = 30_000;

/** How long a plugin install/update may take — a Git clone/fetch over the network never times out prematurely (v0.0.17, ADR 0012 §4). */
export const PLUGIN_IO_TIMEOUT_MS = 300_000;

/** How long a daemon plugin list stays fresh (v0.0.20, ADR 0013 §1) — the 5s UI poll cadence shares one list. */
export const PLUGIN_LIST_TTL_MS = 15_000;

/** How long an idle pooled daemon WebSocket stays open before closing cleanly. */
export const DAEMON_WS_IDLE_TIMEOUT_MS = 60_000;

/** A daemon reply that also carries the response message's payload (v0.0.17). */
export type DaemonPayloadReply<T> = { ok: true; payload: T } | { ok: false; reason: string };

interface PendingWsRequest {
  responseType: string;
  matchStatuses?: readonly string[];
  settle: (reply: DaemonPayloadReply<unknown>) => void;
}

interface PooledWsConnection {
  poolKey: string;
  home: string;
  listen: string;
  token: string;
  daemonPid: string | null;
  idleTimeoutMs: number;
  ws: WebSocket;
  ready: boolean;
  connectSettled: boolean;
  closed: boolean;
  connectPromise: Promise<{ ok: true } | { ok: false; reason: string }>;
  resolveConnect: (result: { ok: true } | { ok: false; reason: string }) => void;
  pending: Map<string, PendingWsRequest>;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

const daemonWsPool = new Map<string, PooledWsConnection>();
let configuredIdleTimeoutMs = DAEMON_WS_IDLE_TIMEOUT_MS;

/** Deterministic clientId per `(pid, home)` so daemon sessions do not accumulate across calls. */
export function daemonClientIdForHome(home: string): string {
  const normalized = resolvePath(home);
  const homeHash = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  return `paseo-factory-surface-${process.pid}-${homeHash}`;
}

/** Overrides the idle close timeout for pooled daemon WebSockets (primarily for tests). */
export function setDaemonWsIdleTimeoutMs(ms: number): void {
  configuredIdleTimeoutMs = Number.isFinite(ms) && ms >= 0 ? ms : DAEMON_WS_IDLE_TIMEOUT_MS;
}

/** Returns the number of currently pooled daemon WebSocket connections. */
export function getDaemonWsPoolSize(): number {
  return daemonWsPool.size;
}

function clearPooledIdleTimer(entry: PooledWsConnection): void {
  if (entry.idleTimer !== undefined) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
}

function closePooledConnection(entry: PooledWsConnection, reason: string): void {
  if (entry.closed) return;
  entry.closed = true;
  clearPooledIdleTimer(entry);
  if (daemonWsPool.get(entry.poolKey) === entry) {
    daemonWsPool.delete(entry.poolKey);
  }
  if (!entry.connectSettled) {
    entry.connectSettled = true;
    entry.resolveConnect({ ok: false, reason });
  }
  for (const [reqId, req] of entry.pending.entries()) {
    entry.pending.delete(reqId);
    req.settle({ ok: false, reason });
  }
  try {
    entry.ws.close();
  } catch {}
}

function schedulePooledIdleClose(entry: PooledWsConnection): void {
  clearPooledIdleTimer(entry);
  if (entry.closed || !entry.ready || entry.pending.size > 0) return;
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = undefined;
    if (!entry.closed && entry.pending.size === 0) {
      closePooledConnection(entry, "daemon socket idle timeout");
    }
  }, entry.idleTimeoutMs);
  entry.idleTimer.unref?.();
}

/** Closes pooled daemon WebSocket connection(s) cleanly (shutdown / tests). */
export function closeDaemonWsPool(home?: string): void {
  if (home !== undefined) {
    const key = resolvePath(home);
    const entry = daemonWsPool.get(key);
    if (entry !== undefined) closePooledConnection(entry, "daemon socket pool closed");
    return;
  }
  for (const entry of [...daemonWsPool.values()]) {
    closePooledConnection(entry, "daemon socket pool closed");
  }
}

function createPooledConnection(
  poolKey: string,
  home: string,
  listen: string,
  token: string,
  daemonPid: string | null,
  idleTimeoutMs: number,
): PooledWsConnection | { errorReason: string } {
  let ws: WebSocket;
  try {
    ws = new WebSocket(`ws://${listen}/ws`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { errorReason: `invalid daemon socket address (ws://${listen}/ws): ${detail}` };
  }

  let resolveConnect!: (result: { ok: true } | { ok: false; reason: string }) => void;
  const connectPromise = new Promise<{ ok: true } | { ok: false; reason: string }>((resolve) => {
    resolveConnect = resolve;
  });

  const entry: PooledWsConnection = {
    poolKey,
    home,
    listen,
    token,
    daemonPid,
    idleTimeoutMs,
    ws,
    ready: false,
    connectSettled: false,
    closed: false,
    connectPromise,
    resolveConnect,
    pending: new Map(),
    idleTimer: undefined,
  };

  daemonWsPool.set(poolKey, entry);

  ws.addEventListener("open", () => {
    if (entry.closed) return;
    try {
      ws.send(
        JSON.stringify({
          type: "hello",
          clientId: daemonClientIdForHome(home),
          clientType: "cli",
          protocolVersion: 1,
          capabilities: { all_providers: true },
          auth: { kind: "localCredential", token },
        }),
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      closePooledConnection(entry, `daemon socket send error (ws://${listen}/ws): ${detail}`);
    }
  });

  ws.addEventListener("message", (event) => {
    if (entry.closed) return;
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(String(event.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (envelope.type === "hello.rejected") {
      closePooledConnection(entry, `daemon rejected hello: ${String(envelope.reason ?? "")}`);
      return;
    }
    if (envelope.type !== "session" || typeof envelope.message !== "object" || envelope.message === null) return;
    const msg = envelope.message as { type?: string; payload?: { status?: string; requestId?: string; error?: string | null } };
    if (msg.type === "status" && msg.payload?.status === "server_info") {
      entry.ready = true;
      if (!entry.connectSettled) {
        entry.connectSettled = true;
        entry.resolveConnect({ ok: true });
      }
      schedulePooledIdleClose(entry);
      return;
    }
    const reqId = typeof msg.payload?.requestId === "string" ? msg.payload.requestId : undefined;
    if (reqId === undefined) return;
    const req = entry.pending.get(reqId);
    if (req === undefined) return;
    if (msg.type === "rpc_error") {
      entry.pending.delete(reqId);
      schedulePooledIdleClose(entry);
      req.settle({ ok: false, reason: msg.payload?.error ?? "daemon rpc error" });
      return;
    }
    if (req.matchStatuses !== undefined) {
      if (msg.type === "status" && typeof msg.payload?.status === "string" && req.matchStatuses.includes(msg.payload.status)) {
        entry.pending.delete(reqId);
        schedulePooledIdleClose(entry);
        req.settle({ ok: true, payload: msg.payload });
      }
      return;
    }
    if (msg.type === req.responseType) {
      entry.pending.delete(reqId);
      schedulePooledIdleClose(entry);
      if (typeof msg.payload?.error === "string" && msg.payload.error !== "") {
        req.settle({ ok: false, reason: msg.payload.error });
      } else {
        req.settle({ ok: true, payload: msg.payload });
      }
    }
  });

  ws.addEventListener("error", () => {
    closePooledConnection(entry, `daemon socket error (ws://${listen}/ws)`);
  });
  ws.addEventListener("close", () => {
    closePooledConnection(entry, "daemon socket closed before response");
  });

  return entry;
}

function sendPooledWsRequest<T>(
  home: string,
  message: Record<string, unknown>,
  responseType: string,
  matchStatuses: readonly string[] | undefined,
  timeoutMs: number = BRIDGE_TIMEOUT_MS,
  options?: { idleTimeoutMs?: number },
): Promise<DaemonPayloadReply<T>> | null {
  healFactoryRoleProvidersInConfig(home);
  const poolKey = resolvePath(home);
  const pidPath = join(home, "paseo.pid");
  const credPath = join(home, "local-credential");
  if (!existsSync(pidPath) || !existsSync(credPath)) {
    const stale = daemonWsPool.get(poolKey);
    if (stale !== undefined) closePooledConnection(stale, "daemon socket credentials unavailable");
    return null;
  }
  let listen: string;
  let token: string;
  let daemonPid: string | null = null;
  try {
    const pid = JSON.parse(readFileSync(pidPath, "utf8")) as { listen?: unknown; pid?: unknown };
    token = readFileSync(credPath, "utf8").trim();
    if (typeof pid.listen !== "string" || pid.listen === "" || token === "") {
      const stale = daemonWsPool.get(poolKey);
      if (stale !== undefined) closePooledConnection(stale, "daemon socket credentials unavailable");
      return null;
    }
    listen = pid.listen;
    if (typeof pid.pid === "number" && Number.isFinite(pid.pid)) daemonPid = String(pid.pid);
    else if (typeof pid.pid === "string" && pid.pid.trim() !== "") daemonPid = pid.pid.trim();
  } catch {
    return null;
  }

  const idleTimeoutMs = options?.idleTimeoutMs ?? configuredIdleTimeoutMs;
  let entry = daemonWsPool.get(poolKey);
  if (
    entry !== undefined &&
    (entry.closed ||
      entry.ws.readyState === WebSocket.CLOSING ||
      entry.ws.readyState === WebSocket.CLOSED ||
      entry.listen !== listen ||
      entry.token !== token ||
      entry.daemonPid !== daemonPid)
  ) {
    closePooledConnection(entry, "daemon restarted or socket closed");
    entry = undefined;
  }

  if (entry === undefined) {
    const created = createPooledConnection(poolKey, home, listen, token, daemonPid, idleTimeoutMs);
    if ("errorReason" in created) {
      return Promise.resolve({ ok: false, reason: created.errorReason });
    }
    entry = created;
  } else {
    entry.idleTimeoutMs = idleTimeoutMs;
    clearPooledIdleTimer(entry);
  }

  const activeEntry = entry;
  const requestId = `factory-bridge-${randomUUID().slice(0, 8)}`;
  const waitLabel = matchStatuses !== undefined ? `status (${matchStatuses.join("|")})` : responseType;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (reply: DaemonPayloadReply<T>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeEntry.pending.delete(requestId);
      schedulePooledIdleClose(activeEntry);
      resolve(reply);
    };

    const timer = setTimeout(() => finish({ ok: false, reason: `no ${waitLabel} within ${timeoutMs}ms` }), timeoutMs);
    timer.unref?.();

    const sendRequest = (): void => {
      if (settled) return;
      if (activeEntry.closed || activeEntry.ws.readyState !== WebSocket.OPEN) {
        finish({ ok: false, reason: "daemon socket closed before response" });
        return;
      }
      clearPooledIdleTimer(activeEntry);
      activeEntry.pending.set(requestId, {
        responseType,
        ...(matchStatuses !== undefined ? { matchStatuses } : {}),
        settle: (reply) => finish(reply as DaemonPayloadReply<T>),
      });
      try {
        activeEntry.ws.send(JSON.stringify({ type: "session", message: { ...message, requestId } }));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        closePooledConnection(activeEntry, `daemon socket send error (ws://${listen}/ws): ${detail}`);
      }
    };

    if (activeEntry.ready && activeEntry.ws.readyState === WebSocket.OPEN) {
      sendRequest();
      return;
    }

    void activeEntry.connectPromise.then((connectResult) => {
      if (settled) return;
      if (!connectResult.ok) {
        finish({ ok: false, reason: connectResult.reason });
        return;
      }
      sendRequest();
    });
  });
}

/**
 * Direct daemon WebSocket call using `<home>/paseo.pid` and `<home>/local-credential`
 * over a persistent/pooled per-`home` WebSocket connection (multiplexed by
 * `requestId`, single-flight handshake, auto-reconnect on close/error/PID change,
 * and clean idle close), returning the response payload.
 */
export function daemonWsRequestPayload<T>(
  home: string,
  message: Record<string, unknown>,
  responseType: string,
  timeoutMs: number = BRIDGE_TIMEOUT_MS,
  options?: { idleTimeoutMs?: number },
): Promise<DaemonPayloadReply<T>> | null {
  return sendPooledWsRequest<T>(home, message, responseType, undefined, timeoutMs, options);
}

/**
 * Direct daemon WebSocket call matching a correlated `{ type: "status", payload: { status, requestId } }`
 * reply (such as `agent_resumed` / `agent_create_failed` for `resume_agent_request` and `import_agent_request`).
 */
export function daemonWsStatusPayload<
  T extends { status: string; requestId: string } = { status: string; requestId: string } & Record<string, unknown>,
>(
  home: string,
  message: Record<string, unknown>,
  statuses: readonly string[],
  timeoutMs: number = BRIDGE_TIMEOUT_MS,
  options?: { idleTimeoutMs?: number },
): Promise<DaemonPayloadReply<T>> | null {
  return sendPooledWsRequest<T>(home, message, "status", statuses, timeoutMs, options);
}

/** The ok-only view of a WebSocket call — the payload-discarding wrapper the seat bridges keep. */
function daemonWsRequest(
  home: string,
  message: Record<string, unknown>,
  responseType: string,
): Promise<DaemonReply> | null {
  const call = daemonWsRequestPayload<unknown>(home, message, responseType);
  if (call === null) return null;
  return call.then((reply): DaemonReply => (reply.ok ? { ok: true } : { ok: false, reason: reply.reason }));
}

function daemonWsAgentRequest(
  home: string | undefined,
  message: Record<string, unknown>,
  responseType: string,
): Promise<DaemonReply> {
  const targetHome = home ?? process.env.PASEO_HOME;
  if (typeof targetHome !== "string" || targetHome.trim() === "") {
    return Promise.resolve({ ok: false, reason: "no daemon home — pass home or set PASEO_HOME to reach the daemon WebSocket" });
  }
  const wsCall = daemonWsRequest(targetHome, message, responseType);
  if (wsCall === null) {
    return Promise.resolve({ ok: false, reason: `no daemon socket credentials at ${targetHome} (paseo.pid or local-credential unavailable)` });
  }
  return wsCall;
}

/** Updates a live agent's model over the daemon's WebSocket RPC. */
export function setAgentModelViaCli(agentId: string, model: string, home?: string): Promise<DaemonReply> {
  return daemonWsAgentRequest(home, { type: "set_agent_model_request", agentId, modelId: model }, "set_agent_model_response");
}

/** Updates a live agent's thinking option over the daemon's WebSocket RPC. */
export function setAgentThinkingViaCli(agentId: string, thinkingOptionId: string, home?: string): Promise<DaemonReply> {
  return daemonWsAgentRequest(home, { type: "set_agent_thinking_request", agentId, thinkingOptionId }, "set_agent_thinking_response");
}

/** Cancels a running agent over the daemon's WebSocket RPC (or `paseo agent stop` fallback). */
export function stopAgentViaCli(agentId: string, home?: string): Promise<DaemonReply> {
  const targetHome = home ?? process.env.PASEO_HOME;
  if (targetHome !== undefined) {
    const wsCall = daemonWsRequest(targetHome, { type: "cancel_agent_request", agentId }, "cancel_agent_response");
    if (wsCall !== null) return wsCall;
  }
  return new Promise((resolve) => {
    const argv = home === undefined ? ["agent", "stop", agentId] : ["--home", home, "agent", "stop", agentId];
    const env = home === undefined ? process.env : { ...process.env, PASEO_HOME: home };
    const probe = spawnSync("paseo", argv, { encoding: "utf8", timeout: BRIDGE_TIMEOUT_MS, env });
    if (probe.status === 0) return resolve({ ok: true });
    const detail = (probe.stderr || probe.stdout || "").trim().split("\n")[0] ?? "";
    resolve({ ok: false, reason: detail !== "" ? detail : `paseo agent stop exited with ${probe.status ?? "a signal"}` });
  });
}

// ---- the plugin lifecycle bridge (v0.0.17, ADR 0012 §2–§4) ---------------------------------
//
// Paseo's native plugin lifecycle, spoken over the same session WebSocket
// (`<home>/paseo.pid` + `<home>/local-credential`) with the paseo CLI as the
// fallback when no daemon answers. Every function takes the daemon `home`
// first — trial (`~/.paseo-factory`) and production (`~/.paseo`) plugin
// state never cross-contaminate.

/** How a plugin was installed — the protocol's `PluginSourceIdentity` kinds. */
export type DaemonPluginIdentity =
  | { kind: "directory"; path: string }
  | { kind: "git"; remote: string; pluginPath?: string; registry?: { url: string; id: string } }
  | { kind: "npm"; packageName: string; pluginPath?: string; registry?: { url: string; id: string } };

/** A daemon plugin list item — the structural slice of the protocol's `PluginListItem` the surface reads. */
export interface DaemonPluginItem {
  id: string;
  name?: string;
  path: string;
  enabled: boolean;
  status: "running" | "failed" | "disabled";
  source?: "git" | "directory";
  npm?: { packageName: string; requestedSpec?: string; version?: string; integrity?: string };
  installation?: { identity: DaemonPluginIdentity; currentRevision?: string };
  remote?: string;
  ref?: string;
  commit?: string;
  /** Semantic version resolved from npm metadata or <path>/package.json / <path>/../package.json (v0.0.25, ADR 0012 §3). */
  version?: string;
  error?: string;
}

/** One plugin's remote update status from `plugin.source.status.response` (v0.0.25, ADR 0012 §4). */
export interface DaemonPluginSourceStatus {
  id: string;
  currentRevision: string | null;
  latestRevision: string | null;
  commitsBehind: number | null;
  updateAvailable: boolean | null;
}

/** Cached on-demand update check result for a daemon home (v0.0.25, ADR 0012 §4). */
export interface DaemonPluginUpdateCheckSnapshot {
  statuses: ReadonlyMap<string, DaemonPluginSourceStatus>;
  checkedAt: string;
}

/**
 * Reads the semantic `"version"` field from `<pluginPath>/package.json`,
 * `<pluginPath>/../package.json`, or `<pluginPath>/paseo-plugin.json` when
 * present on disk (v0.0.25, ADR 0012 §3). Never throws.
 */
export function readPluginVersionFromDisk(pluginPath: string): string | undefined {
  if (typeof pluginPath !== "string" || pluginPath.trim() === "") return undefined;
  const candidates = [
    join(pluginPath, "package.json"),
    join(pluginPath, "..", "package.json"),
    join(pluginPath, "paseo-plugin.json"),
  ];
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown };
      if (typeof parsed?.version === "string" && parsed.version.trim() !== "") {
        return parsed.version.trim();
      }
    } catch {
      // ignore unreadable or malformed manifest
    }
  }
  return undefined;
}

function enrichDaemonPluginItem(item: DaemonPluginItem): DaemonPluginItem {
  const version = item.version ?? item.npm?.version ?? readPluginVersionFromDisk(item.path);
  return version === undefined ? item : { ...item, version };
}

/** One row of a `plugin.source.update.response` — what changed for one plugin id. */
export interface DaemonPluginUpdateRow {
  id: string;
  previousCommit?: string;
  currentCommit?: string;
  commits?: number;
  updated: boolean;
}

/** The manage actions the bridge speaks (spec §Implementation Decisions 4). */
export type DaemonPluginAction = "enable" | "disable" | "reload" | "update" | "remove";

function isDaemonPluginItem(value: unknown): value is DaemonPluginItem {
  if (typeof value !== "object" || value === null) return false;
  const item = value as { id?: unknown; path?: unknown };
  return typeof item.id === "string" && typeof item.path === "string";
}

/** One `paseo` CLI invocation answering parsed `--json` stdout — a named reason on any death. */
function pluginCliJson(home: string, argv: string[], timeoutMs: number): { ok: true; value: unknown } | { ok: false; reason: string } {
  healFactoryRoleProvidersInConfig(home);
  const env = { ...process.env, PASEO_HOME: home, NO_COLOR: "1" };
  const probe = spawnSync("paseo", argv, { encoding: "utf8", timeout: timeoutMs, env });
  if (probe.error !== undefined) return { ok: false, reason: probe.error.message };
  if (probe.status !== 0) {
    const detail = (probe.stderr || probe.stdout || "").trim().split("\n")[0] ?? "";
    return { ok: false, reason: detail !== "" ? detail : `paseo ${argv.join(" ")} exited with ${probe.status ?? "a signal"}` };
  }
  try {
    return { ok: true, value: JSON.parse(probe.stdout) };
  } catch {
    const detail = probe.stdout.trim().split("\n")[0] ?? "";
    return { ok: false, reason: detail !== "" ? `paseo ${argv.join(" ")} printed non-JSON output: ${detail}` : `paseo ${argv.join(" ")} printed no output` };
  }
}

/** Unwraps a CLI `--json` answer that may be the item itself or wrapped as `{ plugin }` / listed under `plugins`. */
function pluginsFromCliJson(value: unknown): DaemonPluginItem[] {
  const candidates = Array.isArray(value)
    ? value
    : typeof value === "object" && value !== null && Array.isArray((value as { plugins?: unknown }).plugins)
      ? ((value as { plugins: unknown[] }).plugins)
      : typeof value === "object" && value !== null && isDaemonPluginItem((value as { plugin?: unknown }).plugin)
        ? [(value as { plugin: unknown }).plugin]
        : [value];
  return candidates.filter(isDaemonPluginItem);
}

/**
 * The per-`home` plugin-list cache (v0.0.20, ADR 0013 §1): a 15s TTL plus an
 * in-flight Promise map, so concurrent `factory.surface.snapshot` calls share
 * one WebSocket `plugin.list.request` — the providers precedent
 * (`PROVIDERS_TTL_MS`/`cachedProviders`/`inFlightProviders` in
 * surface-rpc.ts) restated for the bridge. Keyed per `home` (the bridge's own
 * trial/prod isolation law above); only ok replies are cached — a
 * `{ ok: false }` answer returns uncached so the surface's degrade law keeps
 * retrying on the next snapshot. `installDaemonPlugin` and
 * `manageDaemonPlugin` drop their `home` entry at entry, so a failed mutation
 * still costs at most one re-list.
 */
interface PluginListCacheEntry {
  plugins: DaemonPluginItem[];
  cachedAt: number;
}
const pluginListCache = new Map<string, PluginListCacheEntry>();
const pluginListInFlight = new Map<string, Promise<{ ok: true; plugins: DaemonPluginItem[] } | { ok: false; reason: string }>>();
const pluginListGeneration = new Map<string, number>();
const pluginUpdateCache = new Map<string, DaemonPluginUpdateCheckSnapshot>();

/**
 * Drops the cached plugin list (and cached update statuses) for `home` — and
 * bumps its generation, so a pre-mutation list still in flight when the
 * mutation began cannot land in the cache behind the mutation's back.
 */
function invalidatePluginListCache(home: string): void {
  pluginListCache.delete(home);
  pluginUpdateCache.delete(home);
  pluginListGeneration.set(home, (pluginListGeneration.get(home) ?? 0) + 1);
}

/** Returns the cached on-demand update check snapshot for `home`, or `null` if not yet checked (v0.0.25, ADR 0012 §4). */
export function getCachedPluginUpdateStatus(home: string): DaemonPluginUpdateCheckSnapshot | null {
  return pluginUpdateCache.get(home) ?? null;
}

/** The uncached bridge body: `plugin.list.request` → `payload.plugins`, falling back to `paseo --home <home> plugin ls --json`. */
async function listDaemonPluginsUncached(home: string): Promise<{ ok: true; plugins: DaemonPluginItem[] } | { ok: false; reason: string }> {
  const wsCall = daemonWsRequestPayload<{ plugins?: unknown }>(home, { type: "plugin.list.request" }, "plugin.list.response");
  if (wsCall !== null) {
    const reply = await wsCall;
    if (!reply.ok) return { ok: false, reason: reply.reason };
    const plugins = Array.isArray(reply.payload?.plugins) ? reply.payload.plugins.filter(isDaemonPluginItem).map(enrichDaemonPluginItem) : null;
    if (plugins === null) return { ok: false, reason: "the daemon's plugin.list.response carried no plugins array" };
    return { ok: true, plugins };
  }
  const cli = pluginCliJson(home, ["--home", home, "plugin", "ls", "--json"], BRIDGE_TIMEOUT_MS);
  if (!cli.ok) return { ok: false, reason: cli.reason };
  return { ok: true, plugins: pluginsFromCliJson(cli.value).map(enrichDaemonPluginItem) };
}

/**
 * Lists the daemon's plugins through the per-`home` cache: a fresh-enough
 * entry answers from memory, callers racing the same refresh share one
 * in-flight request, and only an ok reply lands in the cache (v0.0.20,
 * ADR 0013 §1).
 */
export async function listDaemonPlugins(home: string): Promise<{ ok: true; plugins: DaemonPluginItem[] } | { ok: false; reason: string }> {
  const cached = pluginListCache.get(home);
  if (cached !== undefined && Date.now() - cached.cachedAt < PLUGIN_LIST_TTL_MS) {
    return { ok: true, plugins: cached.plugins };
  }
  const inFlight = pluginListInFlight.get(home);
  if (inFlight !== undefined) return inFlight;
  const generation = pluginListGeneration.get(home) ?? 0;
  const job = (async () => {
    const reply = await listDaemonPluginsUncached(home);
    if (reply.ok && (pluginListGeneration.get(home) ?? 0) === generation) {
      pluginListCache.set(home, { plugins: reply.plugins, cachedAt: Date.now() });
    }
    return reply;
  })().finally(() => {
    if (pluginListInFlight.get(home) === job) pluginListInFlight.delete(home);
  });
  pluginListInFlight.set(home, job);
  return job;
}

/**
 * An explicit local path source — routes the install to the directory request.
 * `/`, `.`, `~`, or a Windows drive path (`C:\…` / `C:/…`); `~` stays literal,
 * the daemon resolves it (spec §Implementation Decisions 4).
 */
function isLocalPathSource(source: string): boolean {
  return source.startsWith("/") || source.startsWith(".") || source.startsWith("~") || /^[A-Za-z]:[\\/]/.test(source);
}

/**
 * If a local directory source points at a repo root whose plugin manifest lives
 * under `<dir>/plugin/paseo-plugin.json` (and not `<dir>/paseo-plugin.json`),
 * resolves to the `plugin` subdirectory; non-existent paths stay literal.
 */
function normalizeLocalPluginSource(source: string): string {
  if (!isLocalPathSource(source) || /^[A-Za-z]:[\\/]/.test(source)) return source;
  const expanded =
    source === "~"
      ? homedir()
      : source.startsWith("~/")
        ? join(homedir(), source.slice(2))
        : resolvePath(source);
  if (!existsSync(expanded)) return source;
  if (!existsSync(join(expanded, "paseo-plugin.json")) && existsSync(join(expanded, "plugin", "paseo-plugin.json"))) {
    return source.startsWith("~/") ? `${source.replace(/\/+$/, "")}/plugin` : join(expanded, "plugin");
  }
  return source;
}

const REPLACE_CORE_PLUGIN_SCRIPT = `
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

process.on("SIGHUP", () => {});
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

const [home, source, ref, fallbackSource] = process.argv.slice(1);
const pidPath = join(home, "paseo.pid");
const credPath = join(home, "local-credential");
const pid = JSON.parse(readFileSync(pidPath, "utf8"));
const token = readFileSync(credPath, "utf8").trim();
const listen = pid.listen;

function isLocal(s) {
  return s.startsWith("/") || s.startsWith(".") || s.startsWith("~") || /^[A-Za-z]:[\\\\/]/.test(s);
}

function buildInstallMsg(s, r) {
  return isLocal(s)
    ? { type: "plugin.directory.install.request", path: s, id: "paseo-factory" }
    : { type: "plugin.source.install.request", source: s, id: "paseo-factory", ...(r ? { ref: r } : {}) };
}

function wsRequest(message, responseType, timeoutMs = 300000) {
  const requestId = "factory-core-switch-" + randomUUID().slice(0, 8);
  return new Promise((resolve) => {
    const ws = new WebSocket("ws://" + listen + "/ws");
    let settled = false;
    const finish = (reply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(reply);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: "no " + responseType + " within " + timeoutMs + "ms" }), timeoutMs);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({
        type: "hello",
        clientId: "paseo-factory-core-switch-" + randomUUID().slice(0, 8),
        clientType: "cli",
        protocolVersion: 1,
        capabilities: { all_providers: true },
        auth: { kind: "localCredential", token },
      }));
    });
    ws.addEventListener("message", (event) => {
      let env;
      try { env = JSON.parse(String(event.data)); } catch { return; }
      if (env.type === "hello.rejected") {
        finish({ ok: false, reason: "daemon rejected hello: " + String(env.reason ?? "") });
        return;
      }
      if (env.type !== "session" || typeof env.message !== "object" || env.message === null) return;
      const msg = env.message;
      if (msg.type === "status" && msg.payload?.status === "server_info") {
        ws.send(JSON.stringify({ type: "session", message: { ...message, requestId } }));
        return;
      }
      if (msg.type === "rpc_error" && msg.payload?.requestId === requestId) {
        finish({ ok: false, reason: msg.payload.error ?? "daemon rpc error" });
        return;
      }
      if (msg.type === responseType && msg.payload?.requestId === requestId) {
        if (typeof msg.payload.error === "string" && msg.payload.error !== "") {
          finish({ ok: false, reason: msg.payload.error });
        } else {
          finish({ ok: true, payload: msg.payload });
        }
      }
    });
    ws.addEventListener("error", () => finish({ ok: false, reason: "daemon socket error" }));
    ws.addEventListener("close", () => finish({ ok: false, reason: "daemon socket closed before response" }));
  });
}

await wsRequest({ type: "plugin.remove.request", pluginId: "paseo-factory" }, "plugin.remove.response", 30000);
const installMsg = buildInstallMsg(source, ref);
const installRespType = installMsg.type.replace(".request", ".response");
const installed = await wsRequest(installMsg, installRespType, 300000);
if (!installed.ok && fallbackSource) {
  const fbMsg = buildInstallMsg(fallbackSource, "");
  await wsRequest(fbMsg, fbMsg.type.replace(".request", ".response"), 300000);
}
process.stdout.write(JSON.stringify(installed));
`;

/**
 * Replaces the active `paseo-factory` Core plugin on `home` via a detached
 * helper process so that when `plugin.remove.request` stops the current
 * `paseo-factory` worker, the helper survives to complete the follow-up
 * `plugin.source.install.request` / `plugin.directory.install.request` (and
 * rolls back to `fallbackSource` if the new install fails).
 */
async function replaceCoreDaemonPluginViaHelper(
  home: string,
  input: { source: string; ref?: string; fallbackSource?: string },
): Promise<{ ok: true; plugin: DaemonPluginItem } | { ok: false; reason: string } | null> {
  const pidPath = join(home, "paseo.pid");
  const credPath = join(home, "local-credential");
  if (!existsSync(pidPath) || !existsSync(credPath)) return null;

  return new Promise((resolve) => {
    const env = {
      ...process.env,
      PASEO_HOME: home,
      NO_COLOR: "1",
      ...(isElectronNodeBinary(process.execPath) ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    };
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", REPLACE_CORE_PLUGIN_SCRIPT, home, input.source, input.ref ?? "", input.fallbackSource ?? ""],
      {
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.unref();
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      resolve({ ok: false, reason: `replacing paseo-factory timed out after ${PLUGIN_IO_TIMEOUT_MS}ms` });
    }, PLUGIN_IO_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, reason: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString("utf8").trim();
      if (stdout !== "") {
        try {
          const parsed = JSON.parse(stdout) as { ok?: boolean; payload?: { plugin?: unknown }; reason?: string };
          if (parsed.ok && isDaemonPluginItem(parsed.payload?.plugin)) {
            return resolve({ ok: true, plugin: enrichDaemonPluginItem(parsed.payload.plugin) });
          }
          if (parsed.ok === false && typeof parsed.reason === "string") {
            return resolve({ ok: false, reason: parsed.reason });
          }
        } catch {
          // fall through
        }
      }
      const stderr = Buffer.concat(err).toString("utf8").trim();
      resolve({ ok: false, reason: stderr || `core plugin switch helper exited with ${code ?? "a signal"}` });
    });
  });
}

/** Installs a plugin (`plugin.source.install.request` / `plugin.directory.install.request`), falling back to the paseo CLI. */
export async function installDaemonPlugin(
  home: string,
  input: { id: string; source: string; ref?: string },
): Promise<{ ok: true; plugin: DaemonPluginItem } | { ok: false; reason: string }> {
  const source = normalizeLocalPluginSource(input.source);
  const cachedExisting = pluginListCache.get(home)?.plugins.find((p) => p.id === input.id);
  invalidatePluginListCache(home);

  if (input.id === "paseo-factory") {
    const fallbackSource =
      cachedExisting?.installation?.identity.kind === "directory"
        ? cachedExisting.installation.identity.path
        : cachedExisting?.path && cachedExisting.source === "directory"
          ? cachedExisting.path
          : "git:daymanondev/paseo-factory:plugin";
    const helperReply = await replaceCoreDaemonPluginViaHelper(home, {
      source,
      ...(input.ref ? { ref: input.ref } : {}),
      fallbackSource,
    });
    if (helperReply !== null) return helperReply;
    await manageDaemonPlugin(home, "paseo-factory", "remove");
  } else if (!isLocalPathSource(source) && cachedExisting !== undefined) {
    // Switching an already-installed companion to a remote Git source: remove
    // first so @getpaseo/server does not clone and then reject as already configured.
    await manageDaemonPlugin(home, input.id, "remove");
  }

  const runSingleInstall = async (): Promise<{ ok: true; plugin: DaemonPluginItem } | { ok: false; reason: string }> => {
    const request = isLocalPathSource(source)
      ? { type: "plugin.directory.install.request", path: source, id: input.id }
      : { type: "plugin.source.install.request", source, id: input.id, ...(input.ref ? { ref: input.ref } : {}) };
    const responseType = request.type.replace(".request", ".response");
    const wsCall = daemonWsRequestPayload<{ plugin?: unknown }>(home, request, responseType, PLUGIN_IO_TIMEOUT_MS);
    if (wsCall !== null) {
      const reply = await wsCall;
      if (!reply.ok) return { ok: false, reason: reply.reason };
      const plugin = (reply.payload as { plugin?: unknown } | undefined)?.plugin;
      if (!isDaemonPluginItem(plugin)) return { ok: false, reason: `the daemon's ${responseType} carried no plugin` };
      return { ok: true, plugin: enrichDaemonPluginItem(plugin) };
    }
    const argv = ["--home", home, "plugin", "install", source, "--id", input.id, ...(input.ref ? ["--ref", input.ref] : []), "--json"];
    const cli = pluginCliJson(home, argv, PLUGIN_IO_TIMEOUT_MS);
    if (!cli.ok) return { ok: false, reason: cli.reason };
    const plugin = pluginsFromCliJson(cli.value)[0];
    if (plugin === undefined) return { ok: false, reason: `paseo plugin install printed no plugin JSON` };
    return { ok: true, plugin: enrichDaemonPluginItem(plugin) };
  };

  const firstAttempt = await runSingleInstall();
  if (!firstAttempt.ok && /already configured/i.test(firstAttempt.reason)) {
    const removed = await manageDaemonPlugin(home, input.id, "remove");
    if (removed.ok) {
      return runSingleInstall();
    }
  }
  return firstAttempt;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function extractTargetRevision(target: unknown): string | undefined {
  if (!isRecord(target)) return undefined;
  if (target.kind === "git") return nonEmptyString(target.commit);
  return nonEmptyString(target.version) ?? nonEmptyString(target.commit);
}

function findPluginUpdateEntry(raw: unknown, pluginId: string): Record<string, unknown> | undefined {
  const rows = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.plugins)
      ? raw.plugins
      : [];
  const entries = rows.filter(isRecord);
  const byId = entries.find((entry) => entry.id === pluginId);
  if (byId !== undefined) return byId;
  if (entries.length === 1 && typeof entries[0]!.id !== "string") return entries[0];
  return undefined;
}

function extractUpdateRow(
  entry: Record<string, unknown>,
  pluginId: string,
  options?: { fallbackEntry?: Record<string, unknown>; defaultUpdated?: boolean },
): DaemonPluginUpdateRow | undefined {
  const fallback = options?.fallbackEntry;
  const currentObj = isRecord(entry.current) ? entry.current : isRecord(fallback?.current) ? fallback.current : undefined;
  const proposalObj = isRecord(entry.proposal) ? entry.proposal : isRecord(fallback?.proposal) ? fallback.proposal : undefined;
  const proposalExpected = isRecord(proposalObj?.expected) ? proposalObj.expected : undefined;
  const pluginObj = isRecord(entry.plugin) ? entry.plugin : undefined;
  const installObj = isRecord(pluginObj?.installation) ? pluginObj.installation : undefined;

  if (typeof entry.outcome === "string") {
    if (entry.outcome === "error" || entry.outcome === "local") return undefined;
    if (entry.outcome === "update" && isRecord(entry.proposal) && options?.defaultUpdated !== true) {
      return undefined;
    }
    if (entry.outcome === "current" || entry.outcome === "installed-newer" || (entry.outcome === "update" && !isRecord(entry.proposal))) {
      const currentCommit =
        nonEmptyString(currentObj?.currentRevision) ??
        nonEmptyString(installObj?.currentRevision) ??
        nonEmptyString(pluginObj?.commit) ??
        extractTargetRevision(entry.target) ??
        nonEmptyString(entry.currentCommit);
      return {
        id: pluginId,
        ...(currentCommit !== undefined ? { previousCommit: currentCommit, currentCommit } : {}),
        commits: 0,
        updated: false,
      };
    }
  } else if (typeof entry.updated === "boolean") {
    const previousCommit = nonEmptyString(entry.previousCommit);
    const currentCommit = nonEmptyString(entry.currentCommit);
    return {
      id: pluginId,
      ...(previousCommit !== undefined ? { previousCommit } : {}),
      ...(currentCommit !== undefined ? { currentCommit } : {}),
      ...(typeof entry.commits === "number" ? { commits: entry.commits } : {}),
      updated: entry.updated,
    };
  }

  if (entry.outcome === "updated" || options?.defaultUpdated === true) {
    const previousCommit =
      nonEmptyString(proposalExpected?.revision) ??
      nonEmptyString(currentObj?.currentRevision) ??
      nonEmptyString(entry.previousCommit) ??
      nonEmptyString(fallback?.previousCommit);
    const currentCommit =
      nonEmptyString(installObj?.currentRevision) ??
      nonEmptyString(pluginObj?.commit) ??
      extractTargetRevision(entry.target) ??
      extractTargetRevision(proposalObj?.target) ??
      extractTargetRevision(fallback?.target) ??
      nonEmptyString(entry.currentCommit);
    return {
      id: pluginId,
      ...(previousCommit !== undefined ? { previousCommit } : {}),
      ...(currentCommit !== undefined ? { currentCommit } : {}),
      ...(typeof entry.commits === "number" ? { commits: entry.commits } : {}),
      updated: true,
    };
  }
  return undefined;
}

function extractUpdateOutcome(
  raw: unknown,
  pluginId: string,
  options?: {
    fallbackEntry?: Record<string, unknown>;
    missingReason?: string;
    errorPrefix?: string;
    defaultUpdated?: boolean;
  },
): { ok: true; entry?: Record<string, unknown>; plugin?: DaemonPluginItem; update?: DaemonPluginUpdateRow } | { ok: false; reason: string } {
  const entry = findPluginUpdateEntry(raw, pluginId);
  if (entry === undefined) {
    if (options?.missingReason !== undefined) return { ok: false, reason: options.missingReason };
    return { ok: true };
  }
  if (entry.outcome === "error") {
    return { ok: false, reason: nonEmptyString(entry.error) ?? `${options?.errorPrefix ?? "update failed"} for ${pluginId}` };
  }
  if (entry.outcome === "local") {
    return { ok: false, reason: `${pluginId} is installed from a local directory — use Reload after editing` };
  }
  const row = extractUpdateRow(entry, pluginId, options);
  const plugin = isDaemonPluginItem(entry.plugin) ? enrichDaemonPluginItem(entry.plugin) : undefined;
  return {
    ok: true,
    entry,
    ...(plugin !== undefined ? { plugin } : {}),
    ...(row !== undefined ? { update: row } : {}),
  };
}

function toManageReply(
  outcome: { ok: true; entry?: Record<string, unknown>; plugin?: DaemonPluginItem; update?: DaemonPluginUpdateRow } | { ok: false; reason: string },
): { ok: true; plugin?: DaemonPluginItem; update?: DaemonPluginUpdateRow } | { ok: false; reason: string } {
  if (!outcome.ok) return outcome;
  const { entry: _entry, ...rest } = outcome;
  return rest;
}

function isUnknownUpdatePreviewRequestError(reason: string): boolean {
  return /(?:unknown|unsupported|unhandled|unrecognized).*(?:message|request|type)|invalid.*type.*plugin\.source\.update\.preview\.request/i.test(
    reason,
  );
}

/**
 * Manages an installed plugin: enable/disable/reload speak `plugin.<action>.request`,
 * remove speaks `plugin.remove.request` (its response carries no plugin — the frame
 * arriving is the success), update speaks the two-phase reviewed protocol
 * (`plugin.source.update.preview.request` → `plugin.source.update.apply.request`)
 * on the 300s plugin-IO timeout and answers with the payload row matching the pluginId.
 */
export async function manageDaemonPlugin(
  home: string,
  pluginId: string,
  action: DaemonPluginAction,
): Promise<{ ok: true; plugin?: DaemonPluginItem; update?: DaemonPluginUpdateRow } | { ok: false; reason: string }> {
  invalidatePluginListCache(home);
  const timeoutMs = action === "update" ? PLUGIN_IO_TIMEOUT_MS : BRIDGE_TIMEOUT_MS;
  if (action === "update") {
    const previewCall = daemonWsRequestPayload<Record<string, unknown>>(
      home,
      { type: "plugin.source.update.preview.request", pluginId },
      "plugin.source.update.preview.response",
      timeoutMs,
    );
    if (previewCall !== null) {
      const previewReply = await previewCall;
      if (!previewReply.ok) {
        if (isUnknownUpdatePreviewRequestError(previewReply.reason)) {
          const legacyCall = daemonWsRequestPayload<Record<string, unknown>>(
            home,
            { type: "plugin.source.update.request", pluginId },
            "plugin.source.update.response",
            timeoutMs,
          );
          if (legacyCall === null) return { ok: false, reason: previewReply.reason };
          const legacyReply = await legacyCall;
          if (!legacyReply.ok) return { ok: false, reason: legacyReply.reason };
          return toManageReply(extractUpdateOutcome(legacyReply.payload, pluginId));
        }
        return { ok: false, reason: previewReply.reason };
      }
      const previewOutcome = extractUpdateOutcome(previewReply.payload, pluginId, {
        missingReason: `the daemon's plugin.source.update.preview.response carried no entry for ${pluginId}`,
        errorPrefix: "update preview failed",
      });
      if (!previewOutcome.ok) return previewOutcome;
      const item = previewOutcome.entry;
      if (item?.outcome === "update" && isRecord(item.proposal)) {
        const applyCall = daemonWsRequestPayload<Record<string, unknown>>(
          home,
          { type: "plugin.source.update.apply.request", proposals: [item.proposal] },
          "plugin.source.update.apply.response",
          timeoutMs,
        );
        if (applyCall === null) {
          return { ok: false, reason: "daemon socket unavailable for plugin.source.update.apply.request" };
        }
        const applyReply = await applyCall;
        if (!applyReply.ok) return { ok: false, reason: applyReply.reason };
        return toManageReply(
          extractUpdateOutcome(applyReply.payload, pluginId, {
            fallbackEntry: item,
            missingReason: `the daemon's plugin.source.update.apply.response carried no entry for ${pluginId}`,
            errorPrefix: "update apply failed",
            defaultUpdated: true,
          }),
        );
      }
      return toManageReply(previewOutcome);
    }
  } else {
    const requestType = `plugin.${action}.request`;
    const responseType = requestType.replace(".request", ".response");
    const wsCall = daemonWsRequestPayload<Record<string, unknown>>(home, { type: requestType, pluginId }, responseType, timeoutMs);
    if (wsCall !== null) {
      const reply = await wsCall;
      if (!reply.ok) return { ok: false, reason: reply.reason };
      if (action === "remove") return { ok: true };
      const plugin = (reply.payload as { plugin?: unknown }).plugin;
      if (!isDaemonPluginItem(plugin)) return { ok: false, reason: `the daemon's ${responseType} carried no plugin` };
      return { ok: true, plugin };
    }
  }
  // `--yes` on update: the bridge is non-interactive, and the flag is the CLI's own skip-confirmation switch.
  const argv = ["--home", home, "plugin", action, pluginId, ...(action === "update" ? ["--yes"] : []), "--json"];
  const cli = pluginCliJson(home, argv, timeoutMs);
  if (!cli.ok) return { ok: false, reason: cli.reason };
  if (action === "update") {
    return toManageReply(extractUpdateOutcome(cli.value, pluginId));
  }
  return { ok: true };
}

function parseSourceStatusRows(raw: unknown): DaemonPluginSourceStatus[] | null {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && raw !== null && Array.isArray((raw as { plugins?: unknown }).plugins)
      ? (raw as { plugins: unknown[] }).plugins
      : null;
  if (list === null) return null;
  const rows: DaemonPluginSourceStatus[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as {
      id?: unknown;
      source?: unknown;
      outcome?: unknown;
      currentCommit?: unknown;
      latestCommit?: unknown;
      commitsBehind?: unknown;
      updateAvailable?: unknown;
      target?: { commit?: unknown; version?: unknown } | null;
    };
    if (typeof entry.id !== "string" || entry.id === "") continue;
    const isDirectoryOnly = entry.source === "directory" && entry.latestCommit === undefined && entry.target === undefined;
    const currentRevision = typeof entry.currentCommit === "string" && entry.currentCommit !== "" ? entry.currentCommit : null;
    const latestRevision =
      typeof entry.latestCommit === "string" && entry.latestCommit !== ""
        ? entry.latestCommit
        : typeof entry.target?.commit === "string" && entry.target.commit !== ""
          ? entry.target.commit
          : typeof entry.target?.version === "string" && entry.target.version !== ""
            ? entry.target.version
            : null;
    const commitsBehind = typeof entry.commitsBehind === "number" ? entry.commitsBehind : null;
    const updateAvailable = isDirectoryOnly
      ? null
      : typeof entry.updateAvailable === "boolean"
        ? entry.updateAvailable
        : entry.outcome === "update"
          ? true
          : entry.outcome === "current" || entry.outcome === "installed-newer"
            ? false
            : null;
    rows.push({
      id: entry.id,
      currentRevision,
      latestRevision,
      commitsBehind,
      updateAvailable,
    });
  }
  return rows;
}

/**
 * The per-plugin fallback for a failed batch status request (v0.0.30, spec
 * Implementation Decision 4): `@getpaseo/server`'s `statusSources` loops the
 * batch `plugin.source.status.request` without per-plugin isolation, so one
 * inaccessible private repo (an expired token on `factory-release-lab`)
 * aborts the whole `Check for updates` call. Re-asking each installed plugin
 * individually keeps every healthy plugin's row: per-plugin failures are
 * dropped, and the check only fails when the plugin list itself is
 * unreachable or no installed plugin could be queried at all.
 */
async function checkDaemonPluginUpdatesPerPlugin(
  home: string,
  batchReason: string,
): Promise<{ ok: true; statuses: DaemonPluginSourceStatus[]; checkedAt: string } | { ok: false; reason: string }> {
  const list = await listDaemonPlugins(home);
  if (!list.ok) {
    return {
      ok: false,
      reason: `the batch plugin update check failed (${batchReason}) and listing installed plugins failed too (${list.reason})`,
    };
  }
  const rows: DaemonPluginSourceStatus[] = [];
  for (const item of list.plugins) {
    const wsCall = daemonWsRequestPayload<{ plugins?: unknown }>(
      home,
      { type: "plugin.source.status.request", pluginId: item.id },
      "plugin.source.status.response",
      PLUGIN_IO_TIMEOUT_MS,
    );
    if (wsCall === null) continue;
    const reply = await wsCall;
    if (!reply.ok) continue; // one inaccessible repo never hides the others
    const parsed = parseSourceStatusRows(reply.payload);
    if (parsed !== null) rows.push(...parsed);
  }
  if (rows.length === 0 && list.plugins.length > 0) {
    return {
      ok: false,
      reason: `the batch plugin update check failed (${batchReason}) and every per-plugin status query failed too`,
    };
  }
  return { ok: true, statuses: rows, checkedAt: new Date().toISOString() };
}

/**
 * Checks remote update availability for all installed plugins on `home` via
 * `plugin.source.status.request` over the daemon WebSocket (falling back to
 * `paseo --home <home> plugin update --all --check --json`), caching the
 * result per `home` for subsequent snapshot reads (v0.0.25, ADR 0012 §4).
 * When the batch request errors, it retries plugin-by-plugin so a single
 * inaccessible repository cannot hide updates for the rest (v0.0.30, spec
 * Implementation Decision 4).
 */
export async function checkDaemonPluginUpdates(
  home: string,
): Promise<{ ok: true; statuses: DaemonPluginSourceStatus[]; checkedAt: string } | { ok: false; reason: string }> {
  const wsCall = daemonWsRequestPayload<{ plugins?: unknown }>(
    home,
    { type: "plugin.source.status.request" },
    "plugin.source.status.response",
    PLUGIN_IO_TIMEOUT_MS,
  );
  let rows: DaemonPluginSourceStatus[] | null = null;
  if (wsCall !== null) {
    const reply = await wsCall;
    if (!reply.ok) {
      // Per-plugin fault isolation: the daemon's batch status loop threw on
      // one installed plugin — re-ask each plugin individually and keep
      // whichever rows answer (v0.0.30, spec Implementation Decision 4).
      const perPlugin = await checkDaemonPluginUpdatesPerPlugin(home, reply.reason);
      if (!perPlugin.ok) return { ok: false, reason: perPlugin.reason };
      rows = perPlugin.statuses;
    } else {
      rows = parseSourceStatusRows(reply.payload);
      if (rows === null) return { ok: false, reason: "the daemon's plugin.source.status.response carried no plugins array" };
    }
  } else {
    const cli = pluginCliJson(home, ["--home", home, "plugin", "update", "--all", "--check", "--json"], PLUGIN_IO_TIMEOUT_MS);
    if (!cli.ok) return { ok: false, reason: cli.reason };
    rows = parseSourceStatusRows(cli.value) ?? [];
  }
  const checkedAt = new Date().toISOString();
  const map = new Map<string, DaemonPluginSourceStatus>();
  for (const row of rows) map.set(row.id, row);
  pluginUpdateCache.set(home, { statuses: map, checkedAt });
  return { ok: true, statuses: rows, checkedAt };
}

// ---- the config reload + worktree cleanup bridge (v0.0.27, ADR 0017 §1/§4) ------------------
//
// The role-provider reconcile rewrites `<home>/config.json` behind the
// daemon's back, and removed Task worktree directories strand workspace and
// project records in Paseo Desktop. Both ride the same session WebSocket the
// plugin lifecycle speaks: `daemon.config.reload.request` makes the daemon
// re-read its config, and `archive_workspace_request` +
// `project.remove.request` are the daemon's delete acts for a workspace and
// a project (there is no literal `workspace.delete.request` in the protocol
// — archiving the workspace record is the daemon's own deletion path, the
// one `handleProjectRemoveRequest` itself walks per workspace).

/**
 * Asks the daemon to reload its config (`daemon.config.reload.request`) after
 * `<home>/config.json` changed — fire-and-forget by design: the reconcile
 * never blocks on the daemon, and a daemon that cannot answer (down, busy,
 * no socket yet) simply picks the config up on its next restart.
 */
export function reloadDaemonConfigViaWs(home: string): void {
  const call = daemonWsRequestPayload(home, { type: "daemon.config.reload.request" }, "daemon.config.reload.response");
  if (call === null) return;
  void call.catch(() => {}); // a failed reload is never the caller's failure
}

/**
 * Fires a lightweight loopback `factory.snapshot` RPC over the daemon WebSocket
 * right after plugin boot/reload so `registerSurfaceRpc` immediately captures
 * `context.paseo` before any Spool request arrives.
 */
export function warmPluginDaemonApiViaWs(home: string): Promise<boolean> {
  const call = daemonWsRequestPayload(
    home,
    { type: "plugin.rpc.invoke.request", pluginId: "paseo-factory", method: "factory.snapshot", input: {} },
    "plugin.rpc.invoke.response",
    5_000,
  );
  if (call === null) return Promise.resolve(false);
  return call.then((reply) => reply.ok, () => false);
}

/** True for a plain object — the narrowing helper the cleanup slices use. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One workspace row from `fetch_workspaces_response` — the structural slice the cleanup reads. */
export interface DaemonWorkspaceEntry {
  id: string;
  projectId?: string | null;
  projectRootPath?: string | null;
  workspaceDirectory?: string | null;
  archivingAt?: string | null;
}

/** One project row from `project.list.response` — the structural slice the cleanup reads. */
export interface DaemonProjectEntry {
  projectId: string;
  projectRootPath?: string | null;
}

function daemonWorkspaceEntries(raw: unknown): DaemonWorkspaceEntry[] | null {
  const entries = isRecord(raw) && Array.isArray((raw as { entries?: unknown }).entries) ? (raw as { entries: unknown[] }).entries : null;
  if (entries === null) return null;
  const out: DaemonWorkspaceEntry[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id === "") continue;
    out.push({
      id: entry.id,
      ...(typeof entry.projectId === "string" ? { projectId: entry.projectId } : {}),
      ...(typeof entry.projectRootPath === "string" ? { projectRootPath: entry.projectRootPath } : {}),
      ...(typeof entry.workspaceDirectory === "string" ? { workspaceDirectory: entry.workspaceDirectory } : {}),
      ...(typeof entry.archivingAt === "string" ? { archivingAt: entry.archivingAt } : {}),
    });
  }
  return out;
}

function daemonProjectEntries(raw: unknown): DaemonProjectEntry[] | null {
  const projects = isRecord(raw) && Array.isArray((raw as { projects?: unknown }).projects) ? (raw as { projects: unknown[] }).projects : null;
  if (projects === null) return null;
  const out: DaemonProjectEntry[] = [];
  for (const entry of projects) {
    if (!isRecord(entry) || typeof entry.projectId !== "string" || entry.projectId === "") continue;
    out.push({ projectId: entry.projectId, ...(typeof entry.projectRootPath === "string" ? { projectRootPath: entry.projectRootPath } : {}) });
  }
  return out;
}

/** True when a recorded root sits under the factory worktrees dir or no longer exists on disk. */
function underWorktreesOrMissing(path: string | null | undefined, worktreesDir: string): boolean {
  if (typeof path !== "string" || path === "") return false;
  return path === worktreesDir || path.startsWith(`${worktreesDir}/`) || !existsSync(path);
}

/**
 * A recorded root's comparison form (v0.0.31, ADR 0017 §5): the physical path
 * when the directory exists (a symlinked `/tmp` never splits two spellings of
 * one worktree), the recorded string otherwise — a missing root compares raw
 * against missing roots, never against a realpath'd live one.
 */
function normalizedRoot(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** True when `root` is `dir` itself or nested under it — raw or normalized compare. */
function rootInsideDir(root: string, dir: string): boolean {
  if (root === dir || root.startsWith(`${dir}/`)) return true;
  const normalized = normalizedRoot(root);
  const normalizedDir = normalizedRoot(dir);
  return normalized === normalizedDir || normalized.startsWith(`${normalizedDir}/`);
}

/** True when two recorded roots name the same directory — raw or normalized compare. */
function rootsEqual(left: string, right: string): boolean {
  return left === right || normalizedRoot(left) === normalizedRoot(right);
}

/** The workspace/project record sweep's input (v0.0.31, ADR 0017 §4–§5). */
export interface CleanupDaemonWorkspacesInput {
  worktreesDir: string;
  /** Specific task worktree path being retired (optional). */
  targetWorktreePath?: string;
  /** Project root path when sweeping orphaned local_checkout workspaces (optional). */
  projectRoot?: string;
  /** Workspace IDs that must never be archived (e.g., active Supervisor/Lead workspace). */
  keepWorkspaceIds?: readonly string[];
  /** Workspace IDs that currently host at least one non-archived agent. */
  activeWorkspaceIds?: readonly string[];
  /** When true (full project delete, v0.0.35), also removes the main project record and all workspaces at projectRoot. */
  removeMainProjectRecord?: boolean;
  /** Alias for removeMainProjectRecord. */
  removeProjectRoot?: boolean;
}

/**
 * Prunes `<home>/projects/projects.json` entries whose root matches `projectRoot`
 * or sits under `worktreesDir` (v0.0.35, ADR 0024).
 */
export function prunePaseoProjectRegistry(
  home: string | undefined,
  options: { projectRoot?: string; worktreesDir?: string },
): number {
  if (typeof home !== "string" || home.trim() === "") return 0;
  const registryPath = join(home, "projects", "projects.json");
  if (!existsSync(registryPath)) return 0;
  try {
    const parsed = JSON.parse(readFileSync(registryPath, "utf8")) as unknown;
    const isArrayRoot = Array.isArray(parsed);
    const entries = isArrayRoot
      ? (parsed as unknown[])
      : isRecord(parsed) && Array.isArray(parsed.projects)
        ? (parsed.projects as unknown[])
        : null;
    if (entries === null) return 0;

    let removed = 0;
    const kept = entries.filter((item) => {
      if (!isRecord(item)) return true;
      const rawPath =
        typeof item.rootPath === "string"
          ? item.rootPath.trim()
          : typeof item.projectRootPath === "string"
            ? item.projectRootPath.trim()
            : typeof item.path === "string"
              ? item.path.trim()
              : "";
      if (rawPath === "") return true;
      const matchesProjectRoot =
        options.projectRoot !== undefined &&
        options.projectRoot !== "" &&
        (rootsEqual(rawPath, options.projectRoot) || rootInsideDir(rawPath, options.projectRoot));
      const matchesWorktrees =
        options.worktreesDir !== undefined &&
        options.worktreesDir !== "" &&
        rootInsideDir(rawPath, options.worktreesDir);
      if (matchesProjectRoot || matchesWorktrees) {
        removed++;
        return false;
      }
      return true;
    });

    if (removed > 0) {
      mkdirSync(dirname(registryPath), { recursive: true });
      const nextPayload = isArrayRoot ? kept : { ...(parsed as Record<string, unknown>), projects: kept };
      const tmp = `${registryPath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(nextPayload, null, 2)}\n`);
      renameSync(tmp, registryPath);
    }
    return removed;
  } catch {
    return 0;
  }
}

/**
 * Sweeps the daemon's broken worktree leftovers (v0.0.27, ADR 0017 §4) and —
 * since v0.0.31 (ADR 0017 §4–§5) — the Project's orphaned `local_checkout`
 * workspaces, all over the daemon WebSocket (`archive_workspace_request` /
 * `project.remove.request`). Three rules, strictly separated:
 *
 * - **Task worktree workspaces** (root under `worktreesDir`) archive ONLY
 *   when their directory no longer exists on disk or the root IS the
 *   explicitly retired `targetWorktreePath` — sibling worktree workspaces
 *   whose directories still exist (parallel Tasks with live Peers) are NEVER
 *   archived, so accepting one task never kills the rest of a wave.
 * - **Top-level Project rows** whose `projectRootPath` sits under
 *   `worktreesDir` or is missing on disk are always removed (a Task worktree
 *   must never be a standalone Project row), plus any workspace row whose
 *   root is gone from disk (the v0.0.27 broken-record law).
 * - **Orphaned `local_checkout` workspaces**: when `projectRoot` AND
 *   `activeWorkspaceIds` are provided, a workspace rooted at `projectRoot`
 *   archives exactly when its id is in neither `keepWorkspaceIds` (the active
 *   Supervisor/Lead workspace) nor `activeWorkspaceIds` (zero non-archived
 *   agents reside there) — an active user chat is never touched.
 *
 * A daemon with no session socket (`<home>/paseo.pid` absent — tests, a dev
 * shell) has nothing to sweep and answers ok with empty lists; every delete
 * is best-effort — one stuck row never fails the sweep.
 */
export async function cleanupDaemonWorkspacesAndProjectsViaWs(
  home: string | undefined,
  input: CleanupDaemonWorkspacesInput,
): Promise<{ ok: true; removedWorkspaceIds: string[]; removedProjectIds: string[] } | { ok: false; reason: string }> {
  const targetHome = home ?? process.env.PASEO_HOME;
  if (targetHome === undefined) {
    return { ok: false, reason: "no daemon home to sweep — pass home or set PASEO_HOME" };
  }
  const removeMain = input.removeMainProjectRecord === true || input.removeProjectRoot === true;
  if (removeMain) {
    prunePaseoProjectRegistry(targetHome, { projectRoot: input.projectRoot, worktreesDir: input.worktreesDir });
  }
  const listWorkspaces = daemonWsRequestPayload<unknown>(
    targetHome,
    { type: "fetch_workspaces_request", includeBackground: true, filter: { includeBackground: true } },
    "fetch_workspaces_response",
  );
  if (listWorkspaces === null) return { ok: true, removedWorkspaceIds: [], removedProjectIds: [] }; // no daemon socket — nothing to sweep
  const listProjects = daemonWsRequestPayload<unknown>(targetHome, { type: "project.list.request" }, "project.list.response");
  const keepIds = input.keepWorkspaceIds === undefined ? null : new Set(input.keepWorkspaceIds);
  const activeIds = input.activeWorkspaceIds === undefined ? null : new Set(input.activeWorkspaceIds);
  const removedWorkspaceIds: string[] = [];
  const removedProjectIds: string[] = [];
  try {
    const workspacesReply = await listWorkspaces;
    if (!workspacesReply.ok) return { ok: false, reason: workspacesReply.reason };
    const workspaces = daemonWorkspaceEntries(workspacesReply.payload) ?? [];
    for (const workspace of workspaces) {
      if (workspace.archivingAt !== null && workspace.archivingAt !== undefined) continue; // already on its way out
      if (!removeMain && keepIds !== null && keepIds.has(workspace.id)) continue; // never archived — the active Supervisor/Lead workspace
      const root = workspace.workspaceDirectory ?? workspace.projectRootPath ?? null;
      if (typeof root !== "string" || root === "") continue;
      const projectDeleted =
        removeMain &&
        (rootInsideDir(root, input.worktreesDir) ||
          (input.projectRoot !== undefined && (rootsEqual(root, input.projectRoot) || rootInsideDir(root, input.projectRoot))));
      const retiredTarget = input.targetWorktreePath !== undefined && rootsEqual(root, input.targetWorktreePath);
      // Rule 1 (ADR 0017 §4): a Task worktree workspace archives only when its
      // directory is gone or it is the explicitly retired target — siblings on
      // disk stay. Rule 2 (the v0.0.27 broken-record law): any root missing
      // from disk is a dead record. Rule 3 (ADR 0017 §5): an orphaned
      // local_checkout at projectRoot archives exactly when no live agent and
      // no keep-set entry holds it.
      const worktreeRetired = rootInsideDir(root, input.worktreesDir) && (!existsSync(root) || retiredTarget);
      const missingRecord = !existsSync(root);
      const orphanedCheckout =
        input.projectRoot !== undefined && activeIds !== null && rootsEqual(root, input.projectRoot) && !activeIds.has(workspace.id);
      if (!projectDeleted && !worktreeRetired && !missingRecord && !orphanedCheckout) continue;
      const archive = daemonWsRequest(targetHome, { type: "archive_workspace_request", workspaceId: workspace.id }, "archive_workspace_response");
      if (archive === null) continue;
      const reply = await archive;
      if (reply.ok) removedWorkspaceIds.push(workspace.id);
    }
  } catch {
    // best-effort — the project sweep below still runs
  }
  try {
    if (listProjects !== null) {
      const projectsReply = await listProjects;
      if (projectsReply.ok) {
        const projects = daemonProjectEntries(projectsReply.payload) ?? [];
        for (const project of projects) {
          const mainProjectDeleted =
            removeMain &&
            input.projectRoot !== undefined &&
            typeof project.projectRootPath === "string" &&
            project.projectRootPath !== "" &&
            (rootsEqual(project.projectRootPath, input.projectRoot) || rootInsideDir(project.projectRootPath, input.projectRoot));
          if (!underWorktreesOrMissing(project.projectRootPath ?? null, input.worktreesDir) && !mainProjectDeleted) continue;
          const remove = daemonWsRequest(targetHome, { type: "project.remove.request", projectId: project.projectId }, "project.remove.response");
          if (remove === null) continue;
          const reply = await remove;
          if (reply.ok) removedProjectIds.push(project.projectId);
        }
      }
    }
  } catch {
    // best-effort — a stuck project row never fails the reset/archive that called
  }
  return { ok: true, removedWorkspaceIds, removedProjectIds };
}

function findPaseoWorkspaceEntryOnDisk(
  home: string | undefined,
  workspaceId: string,
): { archivedAt?: unknown; cwd?: unknown; worktreeRoot?: unknown } | undefined {
  const targetHome = home ?? process.env.PASEO_HOME;
  if (typeof targetHome !== "string" || targetHome.trim() === "" || typeof workspaceId !== "string" || workspaceId.trim() === "") {
    return undefined;
  }
  const workspacesPath = join(targetHome, "projects", "workspaces.json");
  if (!existsSync(workspacesPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(workspacesPath, "utf8")) as { workspaces?: unknown };
    const entries = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.workspaces)
        ? parsed.workspaces
        : [];
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null) continue;
      const item = entry as { workspaceId?: unknown; id?: unknown; archivedAt?: unknown; cwd?: unknown; worktreeRoot?: unknown };
      const id = typeof item.workspaceId === "string" ? item.workspaceId : typeof item.id === "string" ? item.id : null;
      if (id === workspaceId) return item;
    }
  } catch {
    // ignore unreadable or malformed workspaces.json
  }
  return undefined;
}

/**
 * Checks `<home>/projects/workspaces.json` on disk and returns `true` only when
 * `workspaceId` is explicitly recorded with a non-empty `archivedAt` timestamp.
 * Never throws; returns `false` when the registry or entry is absent.
 */
export function isPaseoWorkspaceArchivedOnDisk(home: string | undefined, workspaceId: string): boolean {
  const item = findPaseoWorkspaceEntryOnDisk(home, workspaceId);
  return item !== undefined && typeof item.archivedAt === "string" && item.archivedAt.trim() !== "";
}

/**
 * Reads the recorded `cwd` (or `worktreeRoot` fallback) of `workspaceId` from
 * `<home>/projects/workspaces.json`. Never throws; returns `undefined` when absent.
 */
export function readPaseoWorkspaceCwdOnDisk(home: string | undefined, workspaceId: string): string | undefined {
  const item = findPaseoWorkspaceEntryOnDisk(home, workspaceId);
  if (item === undefined) return undefined;
  if (typeof item.cwd === "string" && item.cwd.trim() !== "") return item.cwd.trim();
  if (typeof item.worktreeRoot === "string" && item.worktreeRoot.trim() !== "") return item.worktreeRoot.trim();
  return undefined;
}

/**
 * Unarchives a previously archived Paseo workspace over the daemon's WebSocket
 * (`workspace.recovery.restore.request` -> `workspace.recovery.restore.response`).
 */
export function restoreDaemonWorkspaceViaWs(home: string | undefined, workspaceId: string): Promise<DaemonReply> {
  const targetHome = home ?? process.env.PASEO_HOME;
  if (typeof targetHome !== "string" || targetHome.trim() === "" || typeof workspaceId !== "string" || workspaceId.trim() === "") {
    return Promise.resolve({ ok: false, reason: "no daemon home or workspaceId to restore" });
  }
  const wsCall = daemonWsRequest(
    targetHome,
    { type: "workspace.recovery.restore.request", workspaceId },
    "workspace.recovery.restore.response",
  );
  if (wsCall === null) return Promise.resolve({ ok: false, reason: "no daemon socket" });
  return wsCall;
}

// ---- Revivable Seat Fetch / Resume / Import over Daemon WebSocket (ADR 0090) -------------------

function normalizePersistenceHandle(raw: unknown): RevivablePersistenceHandle | null {
  if (!isRecord(raw)) return null;
  const provider = nonEmptyString(raw.provider);
  const sessionId = nonEmptyString(raw.sessionId);
  if (provider === undefined || sessionId === undefined) return null;
  const nativeHandle = nonEmptyString(raw.nativeHandle);
  const metadata = isRecord(raw.metadata) ? { ...raw.metadata } : undefined;
  return {
    provider,
    sessionId,
    ...(nativeHandle !== undefined ? { nativeHandle } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function normalizeFetchedAgent(raw: unknown): RevivableFetchedAgent | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  const provider = nonEmptyString(raw.provider);
  if (id === undefined || provider === undefined) return null;
  const model = typeof raw.model === "string" ? raw.model : null;
  const thinkingOptionId =
    typeof raw.thinkingOptionId === "string"
      ? raw.thinkingOptionId
      : raw.thinkingOptionId === null
        ? null
        : typeof raw.effectiveThinkingOptionId === "string"
          ? raw.effectiveThinkingOptionId
          : raw.effectiveThinkingOptionId === null
            ? null
            : undefined;
  const status = typeof raw.status === "string" ? raw.status : "unknown";
  const title = typeof raw.title === "string" ? raw.title : null;
  const cwd = typeof raw.cwd === "string" ? raw.cwd : "";
  const workspaceId =
    typeof raw.workspaceId === "string" ? raw.workspaceId : raw.workspaceId === null ? null : undefined;
  let labels: Record<string, string> | undefined;
  if (isRecord(raw.labels)) {
    labels = {};
    for (const [k, v] of Object.entries(raw.labels)) {
      if (typeof v === "string") labels[k] = v;
    }
  }
  const archivedAt = typeof raw.archivedAt === "string" ? raw.archivedAt : null;
  const persistence = normalizePersistenceHandle(raw.persistence);
  return {
    id,
    provider,
    model,
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    status,
    title,
    cwd,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(labels !== undefined ? { labels } : {}),
    archivedAt,
    persistence,
  };
}

function sanitizeReviveOverrides(overrides: ReviveAgentOverrides | undefined): Record<string, unknown> | undefined {
  if (overrides === undefined) return undefined;
  const out: Record<string, unknown> = {};
  if (nonEmptyString(overrides.provider) !== undefined) out.provider = overrides.provider!.trim();
  if (nonEmptyString(overrides.cwd) !== undefined) out.cwd = overrides.cwd!.trim();
  if (overrides.modeId !== undefined) out.modeId = overrides.modeId;
  if (overrides.model !== undefined) out.model = overrides.model;
  if (overrides.thinkingOptionId !== undefined) out.thinkingOptionId = overrides.thinkingOptionId;
  if (overrides.title !== undefined) out.title = overrides.title;
  if (overrides.mcpServers !== undefined) out.mcpServers = overrides.mcpServers;
  return Object.keys(out).length > 0 ? out : undefined;
}

function toReviveAgentOutcome(
  reply: DaemonPayloadReply<Record<string, unknown>>,
  opName: string,
): ReviveAgentOutcome {
  if (!reply.ok) {
    return { ok: false, error: reply.reason };
  }
  const status = reply.payload.status;
  if (status === "agent_create_failed") {
    const error = nonEmptyString(reply.payload.error) ?? `${opName} failed`;
    const errorCode = nonEmptyString(reply.payload.errorCode);
    return {
      ok: false,
      error,
      ...(errorCode !== undefined ? { errorCode } : {}),
    };
  }
  if (status === "agent_resumed") {
    const agent = normalizeFetchedAgent(reply.payload.agent);
    if (agent === null) {
      return { ok: false, error: `the daemon's agent_resumed status for ${opName} carried no valid agent payload` };
    }
    return { ok: true, agent };
  }
  return { ok: false, error: `unexpected daemon status "${String(status)}" for ${opName}` };
}

/**
 * Fetches a single agent snapshot (including archived agents and `persistence` handles)
 * over the daemon WebSocket (`fetch_agent_request` -> `fetch_agent_response`).
 */
export async function fetchAgentViaWs(
  home: string | undefined,
  agentId: string,
): Promise<RevivableFetchedAgent | null> {
  const targetHome = home ?? process.env.PASEO_HOME;
  if (typeof targetHome !== "string" || targetHome.trim() === "" || typeof agentId !== "string" || agentId.trim() === "") {
    return null;
  }
  const wsCall = daemonWsRequestPayload<{ requestId?: unknown; agent?: unknown; error?: unknown }>(
    targetHome,
    { type: "fetch_agent_request", agentId: agentId.trim() },
    "fetch_agent_response",
  );
  if (wsCall === null) return null;
  const reply = await wsCall;
  if (!reply.ok) return null;
  return normalizeFetchedAgent(reply.payload?.agent);
}

/**
 * Resumes an archived/closed agent session from its `AgentPersistenceHandle` over the
 * daemon WebSocket (`resume_agent_request` -> `status: "agent_resumed" | "agent_create_failed"`).
 */
export async function resumeAgentViaWs(
  home: string | undefined,
  input: { handle: RevivablePersistenceHandle | null; overrides?: ReviveAgentOverrides },
): Promise<ReviveAgentOutcome> {
  const targetHome = home ?? process.env.PASEO_HOME;
  if (typeof targetHome !== "string" || targetHome.trim() === "") {
    return {
      ok: false,
      error: "no daemon home — pass home or set PASEO_HOME to reach the daemon WebSocket",
      errorCode: "no_daemon_home",
    };
  }
  const cleanOverrides = sanitizeReviveOverrides(input.overrides);
  const wsCall = daemonWsStatusPayload<{ status: string; requestId: string } & Record<string, unknown>>(
    targetHome,
    {
      type: "resume_agent_request",
      handle: input.handle,
      ...(cleanOverrides !== undefined ? { overrides: cleanOverrides } : {}),
    },
    ["agent_resumed", "agent_create_failed"],
  );
  if (wsCall === null) {
    return {
      ok: false,
      error: `no daemon socket credentials at ${targetHome} (paseo.pid or local-credential unavailable)`,
      errorCode: "no_daemon_socket",
    };
  }
  return toReviveAgentOutcome(await wsCall, "resume_agent_request");
}

/**
 * Imports a persisted provider session into a live daemon agent over the daemon WebSocket
 * (`import_agent_request` -> `status: "agent_resumed" | "agent_create_failed"`).
 */
export async function importAgentViaWs(
  home: string | undefined,
  input: ImportRevivableAgentInput,
): Promise<ReviveAgentOutcome> {
  const targetHome = home ?? process.env.PASEO_HOME;
  if (typeof targetHome !== "string" || targetHome.trim() === "") {
    return {
      ok: false,
      error: "no daemon home — pass home or set PASEO_HOME to reach the daemon WebSocket",
      errorCode: "no_daemon_home",
    };
  }
  const message: Record<string, unknown> = { type: "import_agent_request" };
  if (nonEmptyString(input.provider) !== undefined) message.provider = input.provider!.trim();
  if (nonEmptyString(input.providerId) !== undefined) message.providerId = input.providerId!.trim();
  if (nonEmptyString(input.sessionId) !== undefined) message.sessionId = input.sessionId!.trim();
  if (nonEmptyString(input.providerHandleId) !== undefined) message.providerHandleId = input.providerHandleId!.trim();
  if (nonEmptyString(input.cwd) !== undefined) message.cwd = input.cwd!.trim();
  if (nonEmptyString(input.workspaceId) !== undefined) message.workspaceId = input.workspaceId!.trim();
  if (input.newWorkspace === true) message.newWorkspace = true;
  if (input.labels !== undefined && Object.keys(input.labels).length > 0) message.labels = input.labels;

  const wsCall = daemonWsStatusPayload<{ status: string; requestId: string } & Record<string, unknown>>(
    targetHome,
    message,
    ["agent_resumed", "agent_create_failed"],
  );
  if (wsCall === null) {
    return {
      ok: false,
      error: `no daemon socket credentials at ${targetHome} (paseo.pid or local-credential unavailable)`,
      errorCode: "no_daemon_socket",
    };
  }
  return toReviveAgentOutcome(await wsCall, "import_agent_request");
}

/** Builds the default WebSocket `ReviveDaemonBridge` bound to `home`. */
export function createWsReviveDaemonBridge(home?: string): ReviveDaemonBridge {
  return {
    fetchAgent: (agentId) => fetchAgentViaWs(home, agentId),
    resumeAgent: (input) => resumeAgentViaWs(home, input),
    importAgent: (input) => importAgentViaWs(home, input),
  };
}

