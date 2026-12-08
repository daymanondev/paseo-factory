#!/usr/bin/env node
/**
 * Ephemeral Code Mode runner executed under OS network isolation +
 * `node --permission --disable-proto=delete` with stripped environment (ADR 0082).
 * Reserves stdout strictly for line-delimited JSON IPC frames; captures
 * `console.*` into bounded `logs[]`.
 */
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { format } from "node:util";
import vm from "node:vm";

export const MAX_RUNNER_LOGS = 50;
export const MAX_RUNNER_LOG_BYTES = 8192;
export const MAX_STORE_KEYS = 64;
export const MAX_STORE_VALUE_BYTES = 128 * 1024;
export const MAX_STORE_TOTAL_BYTES = 512 * 1024;

const FORBIDDEN_STORE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidStoreKey(key: unknown): key is string {
  return typeof key === "string" && key !== "" && !FORBIDDEN_STORE_KEYS.has(key);
}

function storeEntryBytes(key: string, serializedJson: string): number {
  return Buffer.byteLength(key, "utf8") + Buffer.byteLength(serializedJson, "utf8");
}

export interface RunnerRunMessage {
  type: "run";
  code: string;
  servers: string[];
  storeSnapshot?: Record<string, string>;
}

export interface RunnerRpcResultMessage {
  type: "rpc_result";
  id: number;
  ok: boolean;
  value?: unknown;
  error?: string;
}

export interface RunnerRpcCallMessage {
  type: "rpc_call";
  id: number;
  server: string;
  tool: string;
  args: unknown;
}

export interface RunnerRpcDiscoverMessage {
  type: "rpc_discover";
  id: number;
  queries: string[];
  server?: string;
  limit?: number;
}

export interface RunnerDoneMessage {
  type: "done";
  ok: boolean;
  result?: unknown;
  error?: string;
  logs: string[];
  unawaitedCalls?: number;
  storeWrites?: Record<string, string | null>;
}

export interface SandboxConsole {
  log: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
}

function formatSandboxError(err: unknown): string {
  try {
    if (err && typeof err === "object") {
      if ("stack" in err) {
        const stack = (err as { stack: unknown }).stack;
        if (typeof stack === "string") return stack;
      }
      if ("message" in err) {
        const msg = (err as { message: unknown }).message;
        if (typeof msg === "string") return msg;
      }
    }
    return String(err);
  } catch {
    return "Sandbox execution threw a non-stringifiable error";
  }
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let cut = maxBytes;
  while (cut > 0 && (buf[cut]! & 0b1100_0000) === 0b1000_0000) {
    cut -= 1;
  }
  return buf.subarray(0, cut).toString("utf8");
}

export function createSandboxConsole(
  logs: string[],
  maxLogs = MAX_RUNNER_LOGS,
  maxLogBytes = MAX_RUNNER_LOG_BYTES,
): SandboxConsole {
  let logBytes = 0;

  function recordLog(level: "log" | "info" | "warn" | "error" | "debug", args: unknown[]): void {
    if (logs.length >= maxLogs || logBytes >= maxLogBytes) return;
    const text = format(...args);
    const entry = level === "log" ? text : `[${level}] ${text}`;
    const remaining = Math.max(0, maxLogBytes - logBytes);
    const clipped = truncateUtf8ToBytes(entry, remaining);
    logBytes += Buffer.byteLength(clipped, "utf8");
    logs.push(clipped);
  }

  return {
    log: (...args: unknown[]) => recordLog("log", args),
    info: (...args: unknown[]) => recordLog("info", args),
    warn: (...args: unknown[]) => recordLog("warn", args),
    error: (...args: unknown[]) => recordLog("error", args),
    debug: (...args: unknown[]) => recordLog("debug", args),
  };
}

export function createMcpProxy(
  serverNames: readonly string[],
  invokeRpc: (server: string, tool: string, args: unknown) => Promise<unknown>,
): Record<string, Record<string, (args?: unknown) => Promise<unknown>>> {
  const known = new Set(serverNames);
  return new Proxy(
    {} as Record<string, Record<string, (args?: unknown) => Promise<unknown>>>,
    {
      get(_target, serverProp) {
        if (typeof serverProp !== "string") return undefined;
        if (!known.has(serverProp)) {
          throw new Error(
            `Unknown or unpermitted MCP server "${serverProp}". Available: ${serverNames.join(", ") || "(none)"}`,
          );
        }
        return new Proxy(
          {} as Record<string, (args?: unknown) => Promise<unknown>>,
          {
            get(_t, toolProp) {
              if (typeof toolProp !== "string") return undefined;
              return (args: unknown = {}) => invokeRpc(serverProp, toolProp, args);
            },
          },
        );
      },
    },
  );
}

export function serializeDoneFrame(payload: RunnerDoneMessage): string {
  try {
    return JSON.stringify(payload);
  } catch (serializeErr) {
    return JSON.stringify({
      type: "done",
      ok: false,
      error: `Result is not JSON-serializable: ${
        serializeErr instanceof Error ? serializeErr.message : String(serializeErr)
      }`,
      logs: payload.logs,
      ...(typeof payload.unawaitedCalls === "number" && payload.unawaitedCalls > 0
        ? { unawaitedCalls: payload.unawaitedCalls }
        : {}),
    });
  }
}

export function runCodeModeRunner(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  onDone?: (code: number) => void,
): void {
  const origExit = process.exit;
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  const rawWrite = output.write.bind(output);
  const handleDone = onDone ?? ((code: number) => origExit(code));

  const logs: string[] = [];
  const sandboxConsole = createSandboxConsole(logs);
  let nextCallId = 1;
  const pendingCalls = new Map<
    number,
    { kind: "call" | "discover"; resolve: (v: unknown) => void; reject: (err: Error) => void }
  >();
  let started = false;
  let finished = false;

  function countPendingCalls(kind: "call" | "discover"): number {
    let count = 0;
    for (const entry of pendingCalls.values()) {
      if (entry.kind === kind) count += 1;
    }
    return count;
  }

  function sendFrame(msg: RunnerRpcCallMessage | RunnerRpcDiscoverMessage | RunnerDoneMessage): void {
    const serialized =
      msg.type === "done" ? serializeDoneFrame(msg) : JSON.stringify(msg);
    rawWrite(`${serialized}\n`);
  }

  function sendFrameAndFlush(
    msg: RunnerRpcCallMessage | RunnerRpcDiscoverMessage | RunnerDoneMessage,
  ): Promise<void> {
    const serialized =
      msg.type === "done" ? serializeDoneFrame(msg) : JSON.stringify(msg);
    const line = `${serialized}\n`;
    return new Promise<void>((resolveFlush) => {
      let settledFlush = false;
      const doneFlush = () => {
        if (settledFlush) return;
        settledFlush = true;
        resolveFlush();
      };
      try {
        const accepted = (
          rawWrite as (chunk: string, cb?: (err?: Error | null) => void) => boolean
        )(line, doneFlush);
        if (
          accepted &&
          typeof (output as { once?: unknown }).once !== "function" &&
          rawWrite.length < 2
        ) {
          doneFlush();
        }
      } catch {
        doneFlush();
      }
    });
  }

  function normalizeDiscoverRequest(items: unknown[]): {
    queries: string[];
    server?: string;
    limit?: number;
  } {
    const distinctServers = new Set<string>();
    const unscopedQueries: string[] = [];
    const scopedEntries: Array<{ server: string; queries: string[] }> = [];
    let limit: number | undefined;

    const visit = (item: unknown): void => {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed) unscopedQueries.push(trimmed);
        return;
      }
      if (Array.isArray(item)) {
        for (const el of item) visit(el);
        return;
      }
      if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const rawServer =
          typeof obj.server === "string"
            ? obj.server.trim()
            : typeof obj.namespace === "string"
              ? obj.namespace.trim()
              : "";
        const objQueries: string[] = [];
        if (typeof obj.query === "string") {
          const trimmed = obj.query.trim();
          if (trimmed) objQueries.push(trimmed);
        }
        if (Array.isArray(obj.queries)) {
          for (const q of obj.queries) {
            if (typeof q === "string") {
              const trimmed = q.trim();
              if (trimmed) objQueries.push(trimmed);
            }
          }
        }
        if (typeof obj.limit === "number" && Number.isFinite(obj.limit)) {
          limit = Math.max(1, Math.min(Math.floor(obj.limit), 30));
        }
        if (rawServer) {
          distinctServers.add(rawServer);
          scopedEntries.push({ server: rawServer, queries: objQueries });
        } else {
          unscopedQueries.push(...objQueries);
        }
      }
    };

    for (const item of items) visit(item);

    if (distinctServers.size === 1 && unscopedQueries.length === 0) {
      const onlyServer = [...distinctServers][0]!;
      return {
        queries: scopedEntries.flatMap((e) => e.queries),
        server: onlyServer,
        ...(limit !== undefined ? { limit } : {}),
      };
    }

    const queries = [...unscopedQueries];
    for (const entry of scopedEntries) {
      if (entry.queries.length === 0) {
        queries.push(entry.server);
      } else {
        for (const q of entry.queries) {
          queries.push(`${entry.server} ${q}`);
        }
      }
    }
    return {
      queries,
      ...(limit !== undefined ? { limit } : {}),
    };
  }

  function invokeDiscover(...items: unknown[]): Promise<string> {
    const req = normalizeDiscoverRequest(items);
    const id = nextCallId++;
    return new Promise<string>((resolveDiscover, rejectDiscover) => {
      pendingCalls.set(id, {
        kind: "discover",
        resolve: (val) => resolveDiscover(typeof val === "string" ? val : String(val ?? "")),
        reject: rejectDiscover,
      });
      sendFrame({
        type: "rpc_discover",
        id,
        queries: req.queries,
        ...(req.server ? { server: req.server } : {}),
        ...(req.limit !== undefined ? { limit: req.limit } : {}),
      });
    });
  }

  function invokeRpc(server: string, tool: string, args: unknown): Promise<unknown> {
    let clonedArgs: unknown;
    try {
      clonedArgs = structuredClone(args ?? {});
    } catch (cloneErr) {
      return Promise.reject(
        new Error(
          `Arguments are not JSON-serializable: ${
            cloneErr instanceof Error ? cloneErr.message : String(cloneErr)
          }`,
        ),
      );
    }
    let serializedCall: string;
    const id = nextCallId++;
    try {
      serializedCall = JSON.stringify({ type: "rpc_call", id, server, tool, args: clonedArgs });
    } catch (serializeErr) {
      return Promise.reject(
        new Error(
          `Arguments are not JSON-serializable: ${
            serializeErr instanceof Error ? serializeErr.message : String(serializeErr)
          }`,
        ),
      );
    }
    return new Promise((resolveCall, rejectCall) => {
      pendingCalls.set(id, { kind: "call", resolve: resolveCall, reject: rejectCall });
      rawWrite(`${serializedCall}\n`);
    });
  }

  const makeStreamRedirect = (
    logFn: (...args: unknown[]) => void,
  ): typeof process.stdout.write =>
    ((
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ): boolean => {
      const encoding = typeof encodingOrCb === "string" ? encodingOrCb : "utf8";
      const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
      const raw = Buffer.isBuffer(chunk)
        ? chunk.toString(encoding)
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk).toString(encoding)
          : String(chunk);
      const stripped = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
      logFn(stripped);
      if (typeof callback === "function") callback(null);
      return true;
    }) as typeof process.stdout.write;

  const rl = createInterface({ input, crlfDelay: Infinity });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: RunnerRunMessage | RunnerRpcResultMessage;
    try {
      msg = JSON.parse(trimmed) as RunnerRunMessage | RunnerRpcResultMessage;
    } catch {
      return;
    }

    if (msg.type === "rpc_result") {
      const pending = pendingCalls.get(msg.id);
      if (!pending) return;
      pendingCalls.delete(msg.id);
      if (msg.ok) pending.resolve(msg.value);
      else pending.reject(new Error(msg.error || "Upstream MCP RPC failed"));
      return;
    }

    if (msg.type === "run" && !started) {
      started = true;
      const lockStdio = output === process.stdout;
      if (lockStdio) {
        process.stdout.write = makeStreamRedirect(sandboxConsole.log);
        process.stderr.write = makeStreamRedirect(sandboxConsole.error);
        process.exit = (() => {
          throw new Error("process.exit is disabled inside Code Mode sandbox");
        }) as never;
      }
      try {
        const servers = Array.isArray(msg.servers) ? msg.servers.filter((s): s is string => typeof s === "string") : [];
        const mcp = createMcpProxy(servers, invokeRpc);

        const workingStore = new Map<string, string>();
        let totalStoreBytes = 0;
        if (msg.storeSnapshot && typeof msg.storeSnapshot === "object" && !Array.isArray(msg.storeSnapshot)) {
          for (const [k, v] of Object.entries(msg.storeSnapshot)) {
            if (isValidStoreKey(k) && typeof v === "string") {
              workingStore.set(k, v);
              totalStoreBytes += storeEntryBytes(k, v);
            }
          }
        }
        const storeWrites = new Map<string, string | null>();
        let vmJsonParse: (s: string) => unknown = JSON.parse;

        const load = (key: unknown): unknown => {
          if (!isValidStoreKey(key)) {
            throw new TypeError("Invalid session store key: must be a non-empty string and not a forbidden property name.");
          }
          const raw = workingStore.get(key);
          if (raw === undefined) return undefined;
          return vmJsonParse(raw);
        };

        const store = (key: unknown, value: unknown): void => {
          if (!isValidStoreKey(key)) {
            throw new TypeError("Invalid session store key: must be a non-empty string and not a forbidden property name.");
          }
          if (value === undefined) {
            const prev = workingStore.get(key);
            if (prev !== undefined) {
              totalStoreBytes -= storeEntryBytes(key, prev);
              workingStore.delete(key);
            }
            storeWrites.set(key, null);
            return;
          }
          let serialized: string | undefined;
          try {
            const cloned = structuredClone(value);
            serialized = JSON.stringify(cloned);
          } catch (err) {
            throw new TypeError(
              `Store value for "${key}" is not JSON-serializable: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          if (typeof serialized !== "string") {
            throw new TypeError(`Store value for "${key}" is not JSON-serializable.`);
          }
          const valBytes = Buffer.byteLength(serialized, "utf8");
          if (valBytes > MAX_STORE_VALUE_BYTES) {
            throw new RangeError(
              `Store value for "${key}" exceeds ${MAX_STORE_VALUE_BYTES} bytes (${valBytes} bytes).`,
            );
          }
          if (!workingStore.has(key) && workingStore.size >= MAX_STORE_KEYS) {
            throw new RangeError(`Session store key limit exceeded (max ${MAX_STORE_KEYS}).`);
          }
          const prev = workingStore.get(key);
          const prevBytes = prev !== undefined ? storeEntryBytes(key, prev) : 0;
          const nextBytes = storeEntryBytes(key, serialized);
          const nextTotal = totalStoreBytes - prevBytes + nextBytes;
          if (nextTotal > MAX_STORE_TOTAL_BYTES) {
            throw new RangeError(`Session store total size limit exceeded (max ${MAX_STORE_TOTAL_BYTES} bytes).`);
          }
          workingStore.set(key, serialized);
          totalStoreBytes = nextTotal;
          storeWrites.set(key, serialized);
        };

        const vmSandbox = {
          mcp,
          api: invokeDiscover,
          store,
          load,
          console: sandboxConsole,
          Buffer,
          URL,
          URLSearchParams,
          TextEncoder,
          TextDecoder,
          structuredClone,
          crypto: globalThis.crypto,
        };
        const vmCtx = vm.createContext(vmSandbox, {
          codeGeneration: { strings: false, wasm: false },
        });
        vmJsonParse = vm.runInContext("JSON.parse", vmCtx) as (s: string) => unknown;
        const result = await Promise.resolve(
          vm.runInContext(`(async function() {\n${msg.code}\n})()`, vmCtx),
        );
        const unawaitedCalls = countPendingCalls("call");
        pendingCalls.clear();

        let clonedResult: unknown;
        try {
          clonedResult = result === undefined ? null : structuredClone(result);
        } catch (cloneErr) {
          finished = true;
          await sendFrameAndFlush({
            type: "done",
            ok: false,
            error: `Result is not JSON-serializable: ${
              cloneErr instanceof Error ? cloneErr.message : String(cloneErr)
            }`,
            logs,
            ...(unawaitedCalls > 0 ? { unawaitedCalls } : {}),
          });
          return;
        }

        finished = true;
        await sendFrameAndFlush({
          type: "done",
          ok: true,
          result: clonedResult,
          logs,
          ...(unawaitedCalls > 0 ? { unawaitedCalls } : {}),
          ...(storeWrites.size > 0 ? { storeWrites: Object.fromEntries(storeWrites) } : {}),
        });
      } catch (err) {
        const unawaitedCalls = countPendingCalls("call");
        pendingCalls.clear();
        finished = true;
        await sendFrameAndFlush({
          type: "done",
          ok: false,
          error: formatSandboxError(err),
          logs,
          ...(unawaitedCalls > 0 ? { unawaitedCalls } : {}),
        });
      } finally {
        if (lockStdio) {
          process.exit = origExit;
          process.stdout.write = origStdoutWrite;
          process.stderr.write = origStderrWrite;
        }
        rl.close();
        handleDone(0);
      }
    }
  });

  rl.on("close", () => {
    for (const [, pending] of pendingCalls) {
      pending.reject(new Error("Host IPC closed before rpc_result arrived"));
    }
    pendingCalls.clear();
    if (!finished && !started) {
      handleDone(0);
    }
  });
}

function isMainModule(): boolean {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCodeModeRunner();
}
