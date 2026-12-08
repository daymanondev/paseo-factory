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

export const MAX_RUNNER_LOGS = 50;
export const MAX_RUNNER_LOG_BYTES = 8192;

export interface RunnerRunMessage {
  type: "run";
  code: string;
  servers: string[];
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

export interface RunnerDoneMessage {
  type: "done";
  ok: boolean;
  result?: unknown;
  error?: string;
  logs: string[];
}

export interface SandboxConsole {
  log: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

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
    });
  }
}

export function runCodeModeRunner(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  onDone: (code: number) => void = (code) => process.exit(code),
): void {
  const logs: string[] = [];
  const sandboxConsole = createSandboxConsole(logs);
  let nextCallId = 1;
  const pendingCalls = new Map<number, { resolve: (v: unknown) => void; reject: (err: Error) => void }>();
  let started = false;
  let finished = false;

  function sendFrame(msg: RunnerRpcCallMessage | RunnerDoneMessage): void {
    const serialized =
      msg.type === "done" ? serializeDoneFrame(msg) : JSON.stringify(msg);
    output.write(`${serialized}\n`);
  }

  function invokeRpc(server: string, tool: string, args: unknown): Promise<unknown> {
    return new Promise((resolveCall, rejectCall) => {
      const id = nextCallId++;
      pendingCalls.set(id, { resolve: resolveCall, reject: rejectCall });
      sendFrame({ type: "rpc_call", id, server, tool, args });
    });
  }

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
      try {
        const servers = Array.isArray(msg.servers) ? msg.servers.filter((s): s is string => typeof s === "string") : [];
        const mcp = createMcpProxy(servers, invokeRpc);
        const fn = new AsyncFunction("mcp", "console", msg.code);
        const result = await fn(mcp, sandboxConsole);
        finished = true;
        sendFrame({
          type: "done",
          ok: true,
          result: result === undefined ? null : result,
          logs,
        });
        rl.close();
        onDone(0);
      } catch (err) {
        finished = true;
        sendFrame({
          type: "done",
          ok: false,
          error: err && typeof err === "object" && "stack" in err ? String((err as { stack: unknown }).stack) : String(err),
          logs,
        });
        rl.close();
        onDone(0);
      }
    }
  });

  rl.on("close", () => {
    for (const [, pending] of pendingCalls) {
      pending.reject(new Error("Host IPC closed before rpc_result arrived"));
    }
    pendingCalls.clear();
    if (!finished && !started) {
      onDone(0);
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
