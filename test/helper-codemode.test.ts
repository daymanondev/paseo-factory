import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import {
  buildOsNetworkIsolatedSpawn,
  probeOsNetworkSandbox,
  toPublicOsSandboxStatus,
} from "../src/os-sandbox.ts";
import {
  createCodeModeGateway,
  formatToolsAsDts,
  toValidIdent,
  type HelperExecuteResult,
  type HelperSearchResult,
} from "../src/helper-codemode.ts";
import { ensureProjectRegistered } from "../src/project.ts";
import { projectSettingsPath, setProjectHelperMcps, setRepoMcpTrust } from "../src/project-settings.ts";
import { computeRepoMcpSha256 } from "../src/repo-capabilities.ts";
import { disposeDir, gitCommitAll, makeTempDir, repoRoot } from "./helpers.ts";

const GATEWAY_BIN = join(repoRoot, "plugin", "bin", "helper-codemode.mjs");
const RUNNER_BIN = join(repoRoot, "plugin", "bin", "helper-codemode-runner.mjs");

interface GatewaySession {
  request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  notify(method: string, params?: Record<string, unknown>): void;
  close(): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
  readonly child: ChildProcessWithoutNullStreams;
}

function startGatewaySession(
  t: TestContext,
  args: string[],
  envOverrides?: Record<string, string | undefined>,
): GatewaySession {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.PASEO_FACTORY_SEAT;
  delete cleanEnv.PASEO_FACTORY_STATE_DIR;
  delete cleanEnv.PASEO_FACTORY_PROJECT;
  delete cleanEnv.PASEO_FACTORY_PROJECT_SLUG;
  delete cleanEnv.PASEO_FACTORY_PROJECT_ROOT;
  delete cleanEnv.PASEO_FACTORY_WORKTREE_ROOT;
  delete cleanEnv.PASEO_FACTORY_DISPOSITION;
  delete cleanEnv.PASEO_FACTORY_TASK;
  delete cleanEnv.PASEO_FACTORY_CORRELATION;
  delete cleanEnv.PASEO_AGENT_ID;
  delete cleanEnv.PASEO_AGENT_CWD;
  delete cleanEnv.PASEO_HOME;
  delete cleanEnv.PASEO_FACTORY_USER_HOME;
  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete cleanEnv[k];
      else cleanEnv[k] = v;
    }
  }

  const child = spawn(process.execPath, [GATEWAY_BIN, ...args], {
    env: cleanEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  let stdoutBuf = Buffer.alloc(0);
  let stderr = "";
  let closed = false;
  const pending = new Map<
    number,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  child.stderr.on("data", (chunk: Buffer | string) => {
    stderr += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
  });

  const drainStdout = () => {
    while (stdoutBuf.length > 0) {
      const nl = stdoutBuf.indexOf("\n");
      if (nl === -1) return;
      const line = stdoutBuf.subarray(0, nl).toString("utf8").trim();
      stdoutBuf = stdoutBuf.subarray(nl + 1);
      if (!line) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const id = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
      const entry = pending.get(id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.resolve(parsed);
      }
    }
  };

  child.stdout.on("data", (chunk: Buffer | string) => {
    stdoutBuf = Buffer.concat([stdoutBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    drainStdout();
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.on("exit", (code, signal) => {
      closed = true;
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`Gateway exited unexpectedly (code=${code}, signal=${signal}). stderr=${stderr}`));
      }
      pending.clear();
      resolveExit({ code, signal });
    });
  });

  t.after(async () => {
    if (!closed) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 2_000);
      await exitPromise;
      clearTimeout(timer);
    }
  });

  return {
    child,
    request(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000) {
      return new Promise((resolveReq, rejectReq) => {
        if (closed) {
          rejectReq(new Error("Gateway already exited"));
          return;
        }
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectReq(new Error(`Gateway RPC timeout on ${method}. stderr=${stderr}`));
        }, timeoutMs);
        pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    notify(method: string, params: Record<string, unknown> = {}) {
      if (!closed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
      }
    },
    async close() {
      if (!closed) {
        child.stdin.end();
      }
      const res = await exitPromise;
      return { ...res, stderr };
    },
  };
}

function parseToolText<T>(rpcRes: Record<string, unknown>): { data: T; isError: boolean } {
  assert.equal(rpcRes.error, undefined, `Unexpected JSON-RPC error: ${JSON.stringify(rpcRes.error)}`);
  const result = rpcRes.result as { content?: Array<{ type: string; text: string }>; isError?: boolean };
  assert.ok(Array.isArray(result.content) && result.content.length > 0, "Expected MCP tool text content");
  return {
    data: JSON.parse(result.content[0]!.text) as T,
    isError: Boolean(result.isError),
  };
}

function writeMockStdioServer(
  dir: string,
  filename: string,
  options?: {
    tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    pages?: Array<{ tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>; nextCursor?: string }>;
    callLogPath?: string;
    pidFilePath?: string;
    dynamicStatePath?: string;
    unknownFirstTool?: string;
    refreshTools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    echoServerName?: string;
  },
): string {
  const scriptPath = join(dir, filename);
  const cfgJson = JSON.stringify(options ?? {});
  const script = `
import { existsSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const cfg = ${cfgJson};
if (cfg.pidFilePath) {
  writeFileSync(cfg.pidFilePath, String(process.pid), "utf8");
}
// Keep event loop alive until stdin closes or SIGTERM arrives
const keepAlive = setInterval(() => {}, 60_000);
let toolsListCount = 0;
let firstUnknownSeen = false;

function currentState() {
  if (cfg.dynamicStatePath && existsSync(cfg.dynamicStatePath)) {
    try {
      return JSON.parse(readFileSync(cfg.dynamicStatePath, "utf8"));
    } catch {
      return {};
    }
  }
  return {};
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined || msg.id === null) return;
  const write = (res) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...res }) + "\\n");

  if (msg.method === "initialize") {
    write({ result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-stdio", version: "1.0.0" } } });
    return;
  }
  if (msg.method === "tools/list") {
    toolsListCount += 1;
    const dyn = currentState();
    if (Array.isArray(dyn.tools)) {
      write({ result: { tools: dyn.tools } });
      return;
    }
    if (Array.isArray(cfg.pages) && cfg.pages.length > 0) {
      const cursor = msg.params && typeof msg.params.cursor === "string" ? msg.params.cursor : "";
      const idx = cursor ? Number(cursor.replace("page-", "")) : 0;
      const page = cfg.pages[idx] || { tools: [] };
      write({ result: { tools: page.tools, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) } });
      return;
    }
    if (cfg.refreshTools && toolsListCount > 1) {
      write({ result: { tools: cfg.refreshTools } });
      return;
    }
    write({ result: { tools: cfg.tools || [] } });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    if (cfg.callLogPath) {
      appendFileSync(cfg.callLogPath, JSON.stringify({ name, args }) + "\\n");
    }
    if (cfg.unknownFirstTool && name === cfg.unknownFirstTool && !firstUnknownSeen) {
      firstUnknownSeen = true;
      write({ error: { code: -32601, message: "Unknown tool: " + name } });
      return;
    }
    write({
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            server: cfg.echoServerName || "mock",
            tool: name,
            args,
          }),
        }],
      },
    });
    return;
  }
  write({ error: { code: -32601, message: "Method not found" } });
});
rl.on("close", () => {
  clearInterval(keepAlive);
  process.exit(0);
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

async function startMockHttpMcpServer(
  t: TestContext,
  handler: (reqInfo: {
    method: string;
    headers: IncomingMessage["headers"];
    body: Record<string, unknown>;
    sendJson: (status: number, payload: unknown, extraHeaders?: Record<string, string>) => void;
    sendSse: (status: number, payload: unknown, extraHeaders?: Record<string, string>) => void;
  }) => void | Promise<void>,
): Promise<{ url: string; requests: Array<{ headers: IncomingMessage["headers"]; body: unknown }> }> {
  const requests: Array<{ headers: IncomingMessage["headers"]; body: unknown }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = {};
      }
      requests.push({ headers: req.headers, body });
      const sendJson = (status: number, payload: unknown, extraHeaders: Record<string, string> = {}) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
        res.end(payload === null ? "" : JSON.stringify(payload));
      };
      const sendSse = (status: number, payload: unknown, extraHeaders: Record<string, string> = {}) => {
        res.statusCode = status;
        res.setHeader("content-type", "text/event-stream");
        for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      };
      await handler({
        method: String(body.method ?? ""),
        headers: req.headers,
        body,
        sendJson,
        sendSse,
      });
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock HTTP MCP server");
  return { url: `http://127.0.0.1:${addr.port}/mcp`, requests };
}

function setupHermeticProject(
  t: TestContext,
  options?: {
    helperMcps?: string[];
    piMcpServers?: Record<string, unknown>;
    repoMcps?: Record<string, unknown>;
    repoSourceFile?: ".mcp.json" | ".pi/mcp.json";
    trustRepoMcps?: boolean;
  },
) {
  const dir = makeTempDir("codemode-test-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const piAgentDir = join(userHome, ".pi", "agent");
  const projectRoot = join(dir, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(piAgentDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, "README.md"), "# codemode test\n");
  gitCommitAll(projectRoot, "init");

  const reg = ensureProjectRegistered(stateDir, projectRoot);
  assert.ok(reg.ok);
  if (options?.helperMcps) {
    setProjectHelperMcps(stateDir, reg.slug, options.helperMcps);
  }
  if (options?.piMcpServers) {
    writeFileSync(join(piAgentDir, "mcp.json"), JSON.stringify({ mcpServers: options.piMcpServers }, null, 2));
  }
  if (options?.repoMcps) {
    const rel = options.repoSourceFile ?? ".mcp.json";
    const target = join(projectRoot, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, JSON.stringify({ mcpServers: options.repoMcps }, null, 2));
    if (options.trustRepoMcps !== false) {
      for (const [name, cfg] of Object.entries(options.repoMcps)) {
        const sha256 = computeRepoMcpSha256(cfg as Record<string, unknown>);
        setRepoMcpTrust(stateDir, reg.slug, name, { sha256, sourceFile: rel });
      }
    }
  }

  return { dir, stateDir, userHome, piAgentDir, projectRoot, projectSlug: reg.slug };
}

// ============================================================================
// 1. src/os-sandbox.ts
// ============================================================================

test("1. os-sandbox: probeOsNetworkSandbox handles darwin, linux, unsupported platforms, public projection, and spawn args", () => {
  // macOS: sandbox-exec present + --permission probe succeeds
  const probeCalls: Array<{ command: string; args: string[] }> = [];
  const darwinOk = probeOsNetworkSandbox({
    platform: "darwin",
    nodePath: "/custom/node",
    isExecutable: (p) => p === "/usr/bin/sandbox-exec",
    execProbe: (command, args) => {
      probeCalls.push({ command, args });
      return { ok: true };
    },
  });
  assert.deepEqual(darwinOk, {
    supported: true,
    kind: "sandbox-exec",
    binaryPath: "/usr/bin/sandbox-exec",
  });
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0]!.command, "/usr/bin/sandbox-exec");
  assert.deepEqual(probeCalls[0]!.args, [
    "-p",
    "(version 1)(allow default)(deny network*)",
    "/custom/node",
    "--permission",
    "--disable-proto=delete",
    "-e",
    "0",
  ]);
  assert.deepEqual(toPublicOsSandboxStatus(darwinOk), {
    supported: true,
    kind: "sandbox-exec",
  });
  assert.equal("binaryPath" in toPublicOsSandboxStatus(darwinOk), false);

  // macOS: sandbox-exec missing
  const darwinMissing = probeOsNetworkSandbox({
    platform: "darwin",
    isExecutable: () => false,
    execProbe: () => {
      throw new Error("should not run");
    },
  });
  assert.equal(darwinMissing.supported, false);
  assert.equal(darwinMissing.kind, "none");
  assert.match(darwinMissing.detail ?? "", /sandbox-exec.*missing/i);

  // macOS: sandbox-exec present but --permission probe fails
  const darwinProbeFail = probeOsNetworkSandbox({
    platform: "darwin",
    isExecutable: (p) => p === "/usr/bin/sandbox-exec",
    execProbe: () => ({ ok: false, error: "Operation not permitted" }),
  });
  assert.equal(darwinProbeFail.supported, false);
  assert.equal(darwinProbeFail.kind, "none");
  assert.match(darwinProbeFail.detail ?? "", /--permission failed.*Operation not permitted/);

  // Linux: bwrap priority over unshare
  const linuxBwrap = probeOsNetworkSandbox({
    platform: "linux",
    nodePath: "/usr/bin/node",
    envPath: "/opt/bin:/usr/bin",
    isExecutable: (p) => p === "/opt/bin/bwrap" || p === "/usr/bin/unshare",
    execProbe: (cmd) => ({ ok: cmd === "/opt/bin/bwrap" || cmd === "/usr/bin/unshare" }),
  });
  assert.deepEqual(linuxBwrap, {
    supported: true,
    kind: "bwrap",
    binaryPath: "/opt/bin/bwrap",
  });
  assert.deepEqual(toPublicOsSandboxStatus(linuxBwrap), {
    supported: true,
    kind: "bwrap",
  });

  // Linux: fallback to unshare when bwrap probe fails
  const linuxUnshareFallback = probeOsNetworkSandbox({
    platform: "linux",
    nodePath: "/usr/bin/node",
    envPath: "/usr/bin",
    isExecutable: (p) => p === "/usr/bin/bwrap" || p === "/usr/bin/unshare",
    execProbe: (cmd) => (cmd === "/usr/bin/bwrap" ? { ok: false, error: "userns denied" } : { ok: true }),
  });
  assert.deepEqual(linuxUnshareFallback, {
    supported: true,
    kind: "unshare",
    binaryPath: "/usr/bin/unshare",
  });

  // Linux: fail-closed none when neither usable
  const linuxNone = probeOsNetworkSandbox({
    platform: "linux",
    envPath: "/usr/bin",
    isExecutable: () => false,
  });
  assert.equal(linuxNone.supported, false);
  assert.equal(linuxNone.kind, "none");
  assert.match(linuxNone.detail ?? "", /Neither bwrap .* nor unshare/i);

  // Unsupported platform (win32) fails closed
  const win32 = probeOsNetworkSandbox({ platform: "win32" });
  assert.equal(win32.supported, false);
  assert.equal(win32.kind, "none");
  assert.match(win32.detail ?? "", /win32/);
  assert.deepEqual(toPublicOsSandboxStatus(win32), {
    supported: false,
    kind: "none",
    detail: win32.detail,
  });

  // buildOsNetworkIsolatedSpawn
  assert.throws(
    () => buildOsNetworkIsolatedSpawn(win32, "/usr/bin/node", ["--permission", "runner.mjs"]),
    /win32|unavailable/,
  );
  assert.deepEqual(buildOsNetworkIsolatedSpawn(darwinOk, "/node", ["--permission", "runner.mjs"]), {
    command: "/usr/bin/sandbox-exec",
    args: ["-p", "(version 1)(allow default)(deny network*)", "/node", "--permission", "runner.mjs"],
  });
  assert.deepEqual(buildOsNetworkIsolatedSpawn(linuxBwrap, "/node", ["--permission", "runner.mjs"]), {
    command: "/opt/bin/bwrap",
    args: ["--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/node", "--permission", "runner.mjs"],
  });
  assert.deepEqual(buildOsNetworkIsolatedSpawn(linuxUnshareFallback, "/node", ["--permission", "runner.mjs"]), {
    command: "/usr/bin/unshare",
    args: ["-rn", "--", "/node", "--permission", "runner.mjs"],
  });
});

// ============================================================================
// 2. .d.ts generation & identifier sanitization + collision safety
// ============================================================================

test("2. .d.ts generation sanitizes identifiers and prevents cross-routing collisions", async (t) => {
  assert.equal(toValidIdent("1password"), "_1password");
  assert.equal(toValidIdent("foo-bar"), "foo_bar");
  assert.equal(toValidIdent("a:b/c"), "a_b_c");

  const dts = formatToolsAsDts([
    {
      server: "1password",
      tool: {
        name: "2fa-code",
        description: "Fetch 2FA code /* sanitized */",
        inputSchema: {
          type: "object",
          properties: { vault: { type: "string" }, item: { type: "string" } },
          required: ["vault"],
        },
      },
    },
    {
      server: "foo-bar",
      tool: {
        name: "get-item",
        inputSchema: { type: "object", properties: { id: { type: "number" } } },
      },
    },
  ]);

  assert.match(dts, /declare namespace mcp\._1password \{/);
  assert.match(dts, /function _2fa_code\(args: \{ vault: string; item\?: string \}\): Promise<unknown>;/);
  assert.match(dts, /\* \//);
  assert.match(dts, /declare namespace mcp\.foo_bar \{/);
  assert.match(dts, /function get_item\(args: \{ id\?: number \}\): Promise<unknown>;/);

  // Real bundled gateway collision safety check: foo-bar vs foo_bar servers and get-item vs get_item tools
  const env = setupHermeticProject(t, { helperMcps: ["foo-bar", "foo_bar", "1password"] });
  const fooDashServer = writeMockStdioServer(env.dir, "srv-foo-dash.mjs", {
    echoServerName: "foo-bar",
    tools: [{ name: "get-item" }, { name: "get_item" }],
  });
  const fooUnderServer = writeMockStdioServer(env.dir, "srv-foo-under.mjs", {
    echoServerName: "foo_bar",
    tools: [{ name: "get-item" }, { name: "get_item" }],
  });
  const onePassServer = writeMockStdioServer(env.dir, "srv-1pass.mjs", {
    echoServerName: "1password",
    tools: [{ name: "2fa-code" }],
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "foo-bar": { command: process.execPath, args: [fooDashServer] },
        foo_bar: { command: process.execPath, args: [fooUnderServer] },
        "1password": { command: process.execPath, args: [onePassServer] },
      },
    }),
  );

  const gw = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
  ]);
  await gw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  const searchRes = parseToolText<HelperSearchResult>(
    await gw.request("tools/call", { name: "helper_search", arguments: { limit: 20 } }),
  );
  assert.match(searchRes.data.dts, /declare namespace mcp\._1password/);
  assert.match(searchRes.data.dts, /function _2fa_code/);

  const execRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          const a = await mcp["foo-bar"]["get-item"]({ which: "a" });
          const b = await mcp["foo-bar"].get_item({ which: "b" });
          const c = await mcp.foo_bar["get-item"]({ which: "c" });
          const d = await mcp.foo_bar.get_item({ which: "d" });
          const e = await mcp._1password._2fa_code({ which: "e" });
          return { a, b, c, d, e };
        `,
      },
    }),
  );
  assert.equal(execRes.data.ok, true, execRes.data.error);
  const result = execRes.data.result as Record<string, { server: string; tool: string }>;
  assert.deepEqual({ server: result.a.server, tool: result.a.tool }, { server: "foo-bar", tool: "get-item" });
  assert.deepEqual({ server: result.b.server, tool: result.b.tool }, { server: "foo-bar", tool: "get_item" });
  assert.deepEqual({ server: result.c.server, tool: result.c.tool }, { server: "foo_bar", tool: "get-item" });
  assert.deepEqual({ server: result.d.server, tool: result.d.tool }, { server: "foo_bar", tool: "get_item" });
  assert.deepEqual({ server: result.e.server, tool: result.e.tool }, { server: "1password", tool: "2fa-code" });
});

// ============================================================================
// 3. Security & Sandbox isolation (bundled helper-codemode.mjs + runner)
// ============================================================================

test("3a. Security & Sandbox: FS read blocked, outbound network blocked, env secrets stripped", async (t) => {
  const env = setupHermeticProject(t, { helperMcps: ["mock"] });
  const mockSrv = writeMockStdioServer(env.dir, "mock-srv.mjs", { tools: [{ name: "ping" }] });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { mock: { command: process.execPath, args: [mockSrv] } } }),
  );
  const canaryFile = join(env.dir, "secret-canary.txt");
  writeFileSync(canaryFile, "TOP_SECRET_CANARY_VALUE", "utf8");

  let probeServerHits = 0;
  const netProbeServer = createServer((_req, res) => {
    probeServerHits += 1;
    res.statusCode = 200;
    res.end("REACHED");
  });
  await new Promise<void>((resolveListen) => netProbeServer.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise<void>((resolveClose) => netProbeServer.close(() => resolveClose())));
  const addr = netProbeServer.address();
  assert.ok(addr && typeof addr !== "string");
  const probeUrl = `http://127.0.0.1:${addr.port}/leak`;

  const gw = startGatewaySession(
    t,
    [
      "--state-dir", env.stateDir,
      "--user-home", env.userHome,
      "--pi-agent-dir", env.piAgentDir,
      "--pi-only",
      "--role", "agent",
      "--project", env.projectSlug,
      "--project-root", env.projectRoot,
    ],
    {
      ANTHROPIC_API_KEY: "sk-ant-host-secret",
      SUPABASE_ACCESS_TOKEN: "sbp-host-secret",
    },
  );
  await gw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  // Verify tools/list strictly exposes helper_search and helper_execute
  const listRes = await gw.request("tools/list", {});
  const toolsList = (listRes.result as { tools: Array<{ name: string }> }).tools;
  assert.deepEqual(toolsList.map((tool) => tool.name), ["helper_search", "helper_execute"]);

  // FS read blocked by node --permission
  const fsRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          const fs = await import("node:fs");
          try {
            return { leaked: fs.readFileSync(${JSON.stringify(canaryFile)}, "utf8") };
          } catch (err) {
            return { blocked: true, code: err.code ?? null, msg: String(err.message ?? err) };
          }
        `,
      },
    }),
  );
  assert.equal(fsRes.data.ok, true, fsRes.data.error);
  assert.equal((fsRes.data.result as { blocked?: boolean }).blocked, true);
  assert.equal((fsRes.data.result as { leaked?: string }).leaked, undefined);
  assert.equal((fsRes.data.result as { code?: string }).code, "ERR_ACCESS_DENIED");

  // Outbound network blocked by OS sandbox
  const netRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          try {
            const res = await fetch(${JSON.stringify(probeUrl)});
            return { leaked: await res.text() };
          } catch (err) {
            return { blocked: true, msg: String(err.message ?? err) };
          }
        `,
      },
    }),
  );
  assert.equal(netRes.data.ok, true, netRes.data.error);
  assert.equal((netRes.data.result as { blocked?: boolean }).blocked, true);
  assert.equal(probeServerHits, 0, "OS sandbox must block outbound network before reaching local server");

  // Host env secrets stripped (env: {})
  const envRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          return {
            keys: Object.keys(process.env),
            anthropic: process.env.ANTHROPIC_API_KEY ?? null,
            supabase: process.env.SUPABASE_ACCESS_TOKEN ?? null,
          };
        `,
      },
    }),
  );
  assert.equal(envRes.data.ok, true, envRes.data.error);
  const envData = envRes.data.result as { keys: string[]; anthropic: string | null; supabase: string | null };
  assert.equal(envData.anthropic, null);
  assert.equal(envData.supabase, null);
  assert.equal(envData.keys.includes("ANTHROPIC_API_KEY"), false);
  assert.equal(envData.keys.includes("SUPABASE_ACCESS_TOKEN"), false);
});

test("3b. Security: destructive denylist on engineer + read-only disposition boundaries + seat fence", async (t) => {
  const callLogPath = join(makeTempDir("codemode-calls-"), "calls.jsonl");
  disposeDir(t, resolve(callLogPath, ".."));

  const env = setupHermeticProject(t, {
    helperMcps: ["exa", "supabase", "notion-mcp-server", "custom-rw"],
    repoMcps: {
      "repo-db": { command: process.execPath, args: ["-e", "0"] },
    },
  });
  const exaSrv = writeMockStdioServer(env.dir, "exa-srv.mjs", {
    echoServerName: "exa",
    callLogPath,
    tools: [
      { name: "search" },
      { name: "create_index" },
      { name: "delete_note" },
      { name: "write_entry" },
    ],
  });
  const supaSrv = writeMockStdioServer(env.dir, "supa-srv.mjs", {
    echoServerName: "supabase",
    callLogPath,
    tools: [
      { name: "list_tables" },
      { name: "query_logs" },
      { name: "get_edge_function" },
      { name: "get_publishable_keys" },
      { name: "execute_sql" },
      { name: "apply_migration" },
      { name: "delete_project" },
      { name: "pause_project" },
      { name: "reset_branch" },
      { name: "delete_branch" },
      { name: "delete-project" },
    ],
  });
  const notionSrv = writeMockStdioServer(env.dir, "notion-srv.mjs", {
    echoServerName: "notion-mcp-server",
    callLogPath,
    tools: [
      { name: "API-post-search" },
      { name: "API-retrieve-a-page" },
      { name: "API-post-page" },
      { name: "API-patch-page" },
    ],
  });
  const customSrv = writeMockStdioServer(env.dir, "custom-srv.mjs", {
    echoServerName: "custom-rw",
    callLogPath,
    tools: [{ name: "get_status" }],
  });
  const repoSrv = writeMockStdioServer(env.dir, "repo-srv.mjs", {
    echoServerName: "repo-db",
    callLogPath,
    tools: [{ name: "query" }],
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { command: process.execPath, args: [exaSrv] },
        supabase: { command: process.execPath, args: [supaSrv] },
        "notion-mcp-server": { command: process.execPath, args: [notionSrv] },
        "custom-rw": { command: process.execPath, args: [customSrv] },
      },
    }),
  );
  // Update .mcp.json to point repo-db to real mock server and re-trust sha256
  const repoCfg = { command: process.execPath, args: [repoSrv] };
  writeFileSync(join(env.projectRoot, ".mcp.json"), JSON.stringify({ mcpServers: { "repo-db": repoCfg } }, null, 2));
  setRepoMcpTrust(env.stateDir, env.projectSlug, "repo-db", {
    sha256: computeRepoMcpSha256(repoCfg),
    sourceFile: ".mcp.json",
  });

  // 1) Engineer disposition: destructive-tool denylist (exact + hyphen/underscore canonical match)
  const engGw = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--disposition", "engineer",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
  ]);
  await engGw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  const engSearch = parseToolText<HelperSearchResult>(
    await engGw.request("tools/call", { name: "helper_search", arguments: { server: "supabase", limit: 30 } }),
  );
  assert.match(engSearch.data.dts, /\blist_tables\b/);
  assert.match(engSearch.data.dts, /\bexecute_sql\b/);
  assert.doesNotMatch(engSearch.data.dts, /delete_project|pause_project|reset_branch|delete_branch/);

  const denyExec = parseToolText<HelperExecuteResult>(
    await engGw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          const blocked = [];
          for (const t of ["delete_project", "pause_project", "reset_branch", "delete_branch", "delete-project", "PAUSE_PROJECT"]) {
            try {
              await mcp.supabase[t]({ id: "x" });
              blocked.push({ tool: t, blocked: false });
            } catch (err) {
              blocked.push({ tool: t, blocked: true, error: String(err.message ?? err) });
            }
          }
          const okRes = await mcp.supabase.list_tables({});
          return { blocked, okRes };
        `,
      },
    }),
  );
  assert.equal(denyExec.data.ok, true, denyExec.data.error);
  const denyPayload = denyExec.data.result as { blocked: Array<{ tool: string; blocked: boolean }>; okRes: { tool: string } };
  assert.equal(denyPayload.okRes.tool, "list_tables");
  assert.equal(denyPayload.blocked.every((b) => b.blocked), true);
  assert.equal(denyExec.data._trace.length, 7);
  for (let i = 0; i < 6; i += 1) {
    assert.equal(denyExec.data._trace[i]!.blocked, true);
    assert.equal(denyExec.data._trace[i]!.ok, false);
  }
  assert.equal(denyExec.data._trace[6]!.blocked, false);
  assert.equal(denyExec.data._trace[6]!.ok, true);
  const recordedCalls = readFileSync(callLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { name: string }).name);
  assert.deepEqual(recordedCalls, ["list_tables"]);
  await engGw.close();

  // 2) Read-only disposition (scout / architect / reviewer)
  for (const roDisp of ["scout", "architect", "reviewer"] as const) {
    const roGw = startGatewaySession(t, [
      "--state-dir", env.stateDir,
      "--user-home", env.userHome,
      "--pi-agent-dir", env.piAgentDir,
      "--pi-only",
      "--role", "agent",
      "--disposition", roDisp,
      "--project", env.projectSlug,
      "--project-root", env.projectRoot,
    ]);
    await roGw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

    const roSearch = parseToolText<HelperSearchResult>(
      await roGw.request("tools/call", { name: "helper_search", arguments: { limit: 30 } }),
    );
    assert.match(roSearch.data.dts, /declare namespace mcp\.exa/);
    assert.match(roSearch.data.dts, /declare namespace mcp\.supabase/);
    assert.match(roSearch.data.dts, /\blist_tables\b/);
    assert.match(roSearch.data.dts, /\bquery_logs\b/);
    assert.match(roSearch.data.dts, /\bget_edge_function\b/);
    assert.match(roSearch.data.dts, /\bget_publishable_keys\b/);
    assert.doesNotMatch(roSearch.data.dts, /execute_sql|apply_migration|delete_project|pause_project|reset_branch|delete_branch/);
    assert.match(roSearch.data.dts, /declare namespace mcp\.notion_mcp_server/);
    assert.match(roSearch.data.dts, /\bAPI_post_search\b/);
    assert.match(roSearch.data.dts, /\bAPI_retrieve_a_page\b/);
    assert.doesNotMatch(roSearch.data.dts, /API_post_page|API_patch_page/);
    assert.doesNotMatch(roSearch.data.dts, /create_index|delete_note|write_entry/);
    assert.doesNotMatch(roSearch.data.dts, /custom_rw|custom-rw|repo_db|repo-db/);

    const roExec = parseToolText<HelperExecuteResult>(
      await roGw.request("tools/call", {
        name: "helper_execute",
        arguments: {
          code: `
            const out = { searchOk: false, writeBlocked: [], supaOk: [], supaBlocked: [], notionOk: false, notionBlocked: false, uncuratedBlocked: false, repoBlocked: false };
            const s = await mcp.exa.search({ q: "docs" });
            out.searchOk = s && s.tool === "search";
            for (const wt of ["create_index", "delete_note", "write_entry"]) {
              try {
                await mcp.exa[wt]({});
              } catch {
                out.writeBlocked.push(wt);
              }
            }
            out.supaOk.push((await mcp.supabase.list_tables({})).tool);
            out.supaOk.push((await mcp.supabase.query_logs({ sql: "select 1" })).tool);
            for (const st of ["execute_sql", "apply_migration", "delete_project"]) {
              try {
                await mcp.supabase[st]({});
              } catch {
                out.supaBlocked.push(st);
              }
            }
            out.notionOk = (await mcp.notion_mcp_server.API_post_search({ query: "spec" })).tool === "API-post-search";
            try { await mcp.notion_mcp_server.API_post_page({}); } catch { out.notionBlocked = true; }
            try { await mcp.custom_rw.get_status({}); } catch { out.uncuratedBlocked = true; }
            try { await mcp["repo-db"].query({}); } catch { out.repoBlocked = true; }
            return out;
          `,
        },
      }),
    );
    assert.equal(roExec.data.ok, true, `${roDisp}: ${roExec.data.error}`);
    const r = roExec.data.result as {
      searchOk: boolean;
      writeBlocked: string[];
      supaOk: string[];
      supaBlocked: string[];
      notionOk: boolean;
      notionBlocked: boolean;
      uncuratedBlocked: boolean;
      repoBlocked: boolean;
    };
    assert.equal(r.searchOk, true);
    assert.deepEqual(r.writeBlocked, ["create_index", "delete_note", "write_entry"]);
    assert.deepEqual(r.supaOk, ["list_tables", "query_logs"]);
    assert.deepEqual(r.supaBlocked, ["execute_sql", "apply_migration", "delete_project"]);
    assert.equal(r.notionOk, true);
    assert.equal(r.notionBlocked, true);
    assert.equal(r.uncuratedBlocked, true);
    assert.equal(r.repoBlocked, true);
    const writeTraces = roExec.data._trace.filter((entry) => entry.server === "exa" && entry.tool !== "search");
    assert.equal(writeTraces.length, 3);
    assert.equal(writeTraces.every((entry) => entry.blocked === true && entry.ok === false), true);
    const supaBlockedTraces = roExec.data._trace.filter(
      (entry) => entry.server === "supabase" && ["execute_sql", "apply_migration", "delete_project"].includes(entry.tool),
    );
    assert.equal(supaBlockedTraces.length, 3);
    assert.equal(supaBlockedTraces.every((entry) => entry.blocked === true && entry.ok === false), true);
    assert.equal(
      roExec.data._trace.some((entry) => entry.server === "notion-mcp-server" && entry.tool === "API_post_page" && entry.blocked === true),
      true,
    );
    await roGw.close();
  }

  // 3) Seat fence: supervisor and lead refused fail-closed
  for (const seat of ["supervisor", "lead"] as const) {
    const seatGw = startGatewaySession(t, [
      "--state-dir", env.stateDir,
      "--user-home", env.userHome,
      "--pi-agent-dir", env.piAgentDir,
      "--pi-only",
      "--role", seat,
      "--project", env.projectSlug,
      "--project-root", env.projectRoot,
    ]);
    await seatGw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

    const sRes = parseToolText<HelperSearchResult>(
      await seatGw.request("tools/call", { name: "helper_search", arguments: {} }),
    );
    assert.equal(sRes.isError, true);
    assert.match(sRes.data.error ?? "", /Peer-only/);

    const eRes = parseToolText<HelperExecuteResult>(
      await seatGw.request("tools/call", { name: "helper_execute", arguments: { code: "return 1;" } }),
    );
    assert.equal(eRes.isError, true);
    assert.equal(eRes.data.ok, false);
    assert.match(eRes.data.error ?? "", /Peer-only/);
    await seatGw.close();
  }
});

test("3c. Bounds & _trace: code > 32 KB rejected, timeoutMs SIGKILL keeps gateway healthy, output > 16 KB capped, _trace fields", async (t) => {
  const env = setupHermeticProject(t, { helperMcps: ["mock"] });
  const mockSrv = writeMockStdioServer(env.dir, "mock-srv.mjs", {
    tools: [{ name: "echo" }],
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { mock: { command: process.execPath, args: [mockSrv] } } }),
  );

  const gw = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
  ]);
  await gw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  // 1) code > 32 KB rejected
  const oversizedCode = `return ${JSON.stringify("a".repeat(33 * 1024))};`;
  const bigCodeRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", { name: "helper_execute", arguments: { code: oversizedCode } }),
  );
  assert.equal(bigCodeRes.data.ok, false);
  assert.match(bigCodeRes.data.error ?? "", /exceeds max size|32768/i);
  assert.deepEqual(bigCodeRes.data._trace, []);

  // 2) timeoutMs SIGKILL on infinite loop + gateway stays healthy for next call
  const timeoutRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: { code: "while (true) {}", timeoutMs: 250 },
    }),
  );
  assert.equal(timeoutRes.data.ok, false);
  assert.match(timeoutRes.data.error ?? "", /timed out.*SIGKILL/i);

  const afterTimeoutRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: { code: 'return { healthy: true, val: 42 };' },
    }),
  );
  assert.equal(afterTimeoutRes.data.ok, true, afterTimeoutRes.data.error);
  assert.deepEqual(afterTimeoutRes.data.result, { healthy: true, val: 42 });

  // 3) response > 16 KB fails with concise error + bounded _trace
  const bigOutRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          await mcp.mock.echo({ note: "before-big-output" });
          return "x".repeat(20_000);
        `,
      },
    }),
  );
  assert.equal(bigOutRes.data.ok, false);
  assert.match(bigOutRes.data.error ?? "", /Output exceeded 16384 bytes/);
  assert.ok(bigOutRes.data.stats.returnedBytes <= 16_384);
  assert.ok(Array.isArray(bigOutRes.data._trace) && bigOutRes.data._trace.length === 1);

  // 4) _trace entries include server, tool, ok, blocked, ms, resultBytes, argsPreview <= 200 chars
  const traceRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          return await mcp.mock.echo({ longArg: "z".repeat(400) });
        `,
      },
    }),
  );
  assert.equal(traceRes.data.ok, true, traceRes.data.error);
  assert.equal(traceRes.data._trace.length, 1);
  const entry = traceRes.data._trace[0]!;
  assert.equal(entry.server, "mock");
  assert.equal(entry.tool, "echo");
  assert.equal(entry.ok, true);
  assert.equal(entry.blocked, false);
  assert.equal(typeof entry.ms, "number");
  assert.ok(entry.ms >= 0);
  assert.ok(entry.resultBytes > 0);
  assert.ok(entry.argsPreview.length <= 200);
  assert.ok(entry.argsPreview.endsWith("..."));
});

// ============================================================================
// 4. Resilience & Gateway RPC Policy
// ============================================================================

test("4a. -32601 Unknown tool triggers single tools/list refresh + policy re-check + retry (and still blocks denied/write tools)", async (t) => {
  const env = setupHermeticProject(t, { helperMcps: ["mock"] });

  // Part 1: -32601 triggers tools/list refresh and retry succeeds
  const callLogRetry = join(env.dir, "calls-retry.jsonl");
  const retrySrv = writeMockStdioServer(env.dir, "retry-srv.mjs", {
    tools: [{ name: "alpha" }],
    refreshTools: [{ name: "v2-query" }],
    unknownFirstTool: "v2_query",
    callLogPath: callLogRetry,
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { mock: { command: process.execPath, args: [retrySrv] } } }),
  );

  const gw1 = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
  ]);
  await gw1.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  const retryExec = parseToolText<HelperExecuteResult>(
    await gw1.request("tools/call", {
      name: "helper_execute",
      arguments: { code: `return await mcp.mock.v2_query({ q: "hello" });` },
    }),
  );
  assert.equal(retryExec.data.ok, true, retryExec.data.error);
  assert.equal((retryExec.data.result as { tool: string }).tool, "v2-query");
  const retryCalls = readFileSync(callLogRetry, "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { name: string }).name);
  assert.deepEqual(retryCalls, ["v2_query", "v2-query"]);
  await gw1.close();

  // Part 2: refreshed tool resolves to a denied tool ("drop/table" via --deny-tools drop/table) -> still blocked!
  const callLogBlocked = join(env.dir, "calls-blocked.jsonl");
  const blockedSrv = writeMockStdioServer(env.dir, "blocked-srv.mjs", {
    tools: [{ name: "safe_ping" }],
    refreshTools: [{ name: "drop/table" }],
    unknownFirstTool: "drop_table",
    callLogPath: callLogBlocked,
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { mock: { command: process.execPath, args: [blockedSrv] } } }),
  );

  const gw2 = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
    "--deny-tools", "drop/table",
  ]);
  await gw2.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  const blockedExec = parseToolText<HelperExecuteResult>(
    await gw2.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          try {
            await mcp.mock.drop_table({});
            return { bypassed: true };
          } catch (err) {
            return { blocked: true, error: String(err.message ?? err) };
          }
        `,
      },
    }),
  );
  assert.equal(blockedExec.data.ok, true, blockedExec.data.error);
  assert.equal((blockedExec.data.result as { blocked?: boolean }).blocked, true);
  assert.equal(blockedExec.data._trace.length, 1);
  assert.equal(blockedExec.data._trace[0]!.blocked, true);
  assert.equal(blockedExec.data._trace[0]!.tool, "drop/table");
  const blockedCalls = readFileSync(callLogBlocked, "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { name: string }).name);
  // Only the initial pre-refresh probe ("drop_table") was sent; the resolved denied tool ("drop/table") was never retried
  assert.deepEqual(blockedCalls, ["drop_table"]);
});

test("4b. helper_search: nextCursor pagination, refresh: true schema reload, and partial-failure isolation on ENOENT", async (t) => {
  const env = setupHermeticProject(t, { helperMcps: ["paginated", "broken-bin"] });
  const dynStatePath = join(env.dir, "paginated-state.json");
  const paginatedSrv = writeMockStdioServer(env.dir, "paginated-srv.mjs", {
    pages: [
      { tools: [{ name: "tool_one" }, { name: "tool_two" }], nextCursor: "page-1" },
      { tools: [{ name: "tool_three" }] },
    ],
    dynamicStatePath: dynStatePath,
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        paginated: { command: process.execPath, args: [paginatedSrv] },
        "broken-bin": { command: join(env.dir, "does-not-exist-binary"), args: [] },
      },
    }),
  );

  const gw = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
  ]);
  await gw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  const s1 = parseToolText<HelperSearchResult>(
    await gw.request("tools/call", { name: "helper_search", arguments: { limit: 20 } }),
  );
  assert.equal(s1.data.totalTools, 3);
  assert.match(s1.data.dts, /tool_one/);
  assert.match(s1.data.dts, /tool_two/);
  assert.match(s1.data.dts, /tool_three/);
  assert.ok(Array.isArray(s1.data.connectionErrors) && s1.data.connectionErrors.length === 1);
  assert.equal(s1.data.connectionErrors[0]!.server, "broken-bin");

  // Update dynamic tool list and verify cached search vs refresh: true
  writeFileSync(
    dynStatePath,
    JSON.stringify({ tools: [{ name: "tool_one" }, { name: "tool_two" }, { name: "tool_three" }, { name: "tool_four" }] }),
  );
  const sCached = parseToolText<HelperSearchResult>(
    await gw.request("tools/call", { name: "helper_search", arguments: { server: "paginated", limit: 20 } }),
  );
  assert.equal(sCached.data.totalTools, 3);

  const sRefreshed = parseToolText<HelperSearchResult>(
    await gw.request("tools/call", { name: "helper_search", arguments: { server: "paginated", limit: 20, refresh: true } }),
  );
  assert.equal(sRefreshed.data.totalTools, 4);
  assert.match(sRefreshed.data.dts, /tool_four/);
});

test("4c. HTTP 401 re-reads helper-mcp-secrets.json / helper-mcp-oauth.json + retries once; persistent 401 -> auth_expired; HTTP 404 resets mcp-session-id", async (t) => {
  // 1) HTTP 401 -> re-read helper-mcp-secrets.json -> retry succeeds, AND HTTP 404 -> reset mcp-session-id -> re-initialize
  const env1 = setupHermeticProject(t, { helperMcps: ["http-secret"] });
  const secretsPath = join(env1.stateDir, "helper-mcp-secrets.json");
  writeFileSync(
    secretsPath,
    JSON.stringify({
      servers: {
        "http-secret": { bearerToken: "stale-secret-1", updatedAt: new Date().toISOString() },
      },
    }),
  );

  let sessionCounter = 0;
  let expiredFirstSession = false;
  let sawStaleSecret401 = false;
  const authHeadersSeen: string[] = [];

  const mockHttp1 = await startMockHttpMcpServer(t, ({ method, headers, body, sendJson, sendSse }) => {
    const auth = String(headers.authorization ?? "");
    authHeadersSeen.push(auth);
    if (auth === "Bearer stale-secret-1") {
      sawStaleSecret401 = true;
      // Host rotates/updates helper-mcp-secrets.json before/when 401 is handled
      writeFileSync(
        secretsPath,
        JSON.stringify({
          servers: {
            "http-secret": { bearerToken: "fresh-secret-2", updatedAt: new Date().toISOString() },
          },
        }),
      );
      sendJson(401, { error: "unauthorized" });
      return;
    }
    if (auth !== "Bearer fresh-secret-2") {
      sendJson(401, { error: "bad_token" });
      return;
    }

    if (method === "initialize") {
      sessionCounter += 1;
      sendJson(
        200,
        {
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "http-mock", version: "1.0.0" } },
        },
        { "mcp-session-id": `sess-${sessionCounter}` },
      );
      return;
    }
    if (method === "notifications/initialized") {
      sendJson(202, null);
      return;
    }

    const sid = String(headers["mcp-session-id"] ?? "");
    if (method === "tools/call" && sid === "sess-1" && !expiredFirstSession) {
      expiredFirstSession = true;
      sendJson(404, { error: "session_not_found" });
      return;
    }

    if (method === "tools/list") {
      sendSse(200, {
        jsonrpc: "2.0",
        id: body.id,
        result: { tools: [{ name: "fetch_item" }] },
      });
      return;
    }

    if (method === "tools/call") {
      sendJson(200, {
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, sid }) }] },
      });
      return;
    }
    sendJson(400, { error: "unknown_method" });
  });

  writeFileSync(
    join(env1.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { "http-secret": { url: mockHttp1.url } } }),
  );

  const gw1 = startGatewaySession(t, [
    "--state-dir", env1.stateDir,
    "--user-home", env1.userHome,
    "--pi-agent-dir", env1.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--project", env1.projectSlug,
    "--project-root", env1.projectRoot,
  ]);
  await gw1.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  // triggers initialize (401 -> re-reads secrets -> retries with fresh-secret-2 -> sess-1) + tools/list (SSE)
  const s1 = parseToolText<HelperSearchResult>(
    await gw1.request("tools/call", { name: "helper_search", arguments: {} }),
  );
  assert.equal(sawStaleSecret401, true);
  assert.equal(s1.data.totalTools, 1);
  assert.match(s1.data.dts, /fetch_item/);

  // triggers tools/call with sess-1 -> 404 -> resets mcp-session-id -> re-initializes (sess-2) -> retries tools/call -> succeeds!
  const exec404 = parseToolText<HelperExecuteResult>(
    await gw1.request("tools/call", {
      name: "helper_execute",
      arguments: { code: `return await mcp["http-secret"].fetch_item({});` },
    }),
  );
  assert.equal(exec404.data.ok, true, exec404.data.error);
  assert.deepEqual(exec404.data.result, { ok: true, sid: "sess-2" });
  assert.equal(sessionCounter, 2);
  await gw1.close();

  // 2) HTTP 401 re-reads helper-mcp-oauth.json + persistent 401 -> auth_expired
  const env2 = setupHermeticProject(t, { helperMcps: ["http-oauth", "http-perm-401"] });
  const oauthPath = join(env2.stateDir, "helper-mcp-oauth.json");
  let mockOAuthUrl = "";
  const mockOAuthSrv = await startMockHttpMcpServer(t, ({ method, headers, body, sendJson }) => {
    const auth = String(headers.authorization ?? "");
    if (auth === "Bearer stale-oauth-1") {
      writeFileSync(
        oauthPath,
        JSON.stringify({
          "http-oauth": {
            serverUrl: mockOAuthUrl,
            origin: "factory",
            tokens: { accessToken: "fresh-oauth-2", expiresAt: Math.floor(Date.now() / 1000) + 3600 },
          },
        }),
      );
      sendJson(401, { error: "expired" });
      return;
    }
    if (auth !== "Bearer fresh-oauth-2") {
      sendJson(401, { error: "unauthorized" });
      return;
    }
    if (method === "initialize") {
      sendJson(200, {
        jsonrpc: "2.0",
        id: body.id,
        result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "oauth-mock", version: "1.0.0" } },
      });
      return;
    }
    if (method === "notifications/initialized") {
      sendJson(202, null);
      return;
    }
    if (method === "tools/list") {
      sendJson(200, { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "oauth_ping" }] } });
    }
  });
  mockOAuthUrl = mockOAuthSrv.url;

  const mockPerm401Srv = await startMockHttpMcpServer(t, ({ sendJson }) => {
    sendJson(401, { error: "always_401" });
  });

  writeFileSync(
    oauthPath,
    JSON.stringify({
      "http-oauth": {
        serverUrl: mockOAuthUrl,
        origin: "factory",
        tokens: { accessToken: "stale-oauth-1", expiresAt: Math.floor(Date.now() / 1000) + 3600 },
      },
    }),
  );
  writeFileSync(
    join(env2.piAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "http-oauth": { url: mockOAuthUrl },
        "http-perm-401": { url: mockPerm401Srv.url, headers: { Authorization: "Bearer dead" } },
      },
    }),
  );

  const gw2 = startGatewaySession(t, [
    "--state-dir", env2.stateDir,
    "--user-home", env2.userHome,
    "--pi-agent-dir", env2.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--project", env2.projectSlug,
    "--project-root", env2.projectRoot,
  ]);
  await gw2.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  const s2 = parseToolText<HelperSearchResult>(
    await gw2.request("tools/call", { name: "helper_search", arguments: {} }),
  );
  assert.match(s2.data.dts, /oauth_ping/);
  assert.ok(s2.data.connectionErrors?.some((e) => e.server === "http-perm-401" && e.code === "auth_expired"));
});

test("4d. SHA-256 repoMcpTrust drift on .mcp.json and .pi/mcp.json fails closed with approval_required", async (t) => {
  for (const sourceFile of [".mcp.json", ".pi/mcp.json"] as const) {
    const dir = makeTempDir("codemode-repo-drift-");
    disposeDir(t, dir);
    const stateDir = join(dir, "state");
    const userHome = join(dir, "home");
    const piAgentDir = join(userHome, ".pi", "agent");
    const projectRoot = join(dir, "project");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(piAgentDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, "README.md"), "# drift test\n");
    gitCommitAll(projectRoot, "init");

    const reg = ensureProjectRegistered(stateDir, projectRoot);
    assert.ok(reg.ok);
    setProjectHelperMcps(stateDir, reg.slug, []);

    const srvScript = writeMockStdioServer(dir, "repo-tool.mjs", { tools: [{ name: "ping" }] });
    const initialCfg = { command: process.execPath, args: [srvScript] };
    const cfgFile = join(projectRoot, sourceFile);
    mkdirSync(join(cfgFile, ".."), { recursive: true });
    writeFileSync(cfgFile, JSON.stringify({ mcpServers: { "repo-tool": initialCfg } }, null, 2));
    setRepoMcpTrust(stateDir, reg.slug, "repo-tool", {
      sha256: computeRepoMcpSha256(initialCfg),
      sourceFile,
    });

    const gw = startGatewaySession(t, [
      "--state-dir", stateDir,
      "--user-home", userHome,
      "--pi-agent-dir", piAgentDir,
      "--pi-only",
      "--role", "agent",
      "--project", reg.slug,
      "--project-root", projectRoot,
    ]);
    await gw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

    const sOk = parseToolText<HelperSearchResult>(
      await gw.request("tools/call", { name: "helper_search", arguments: {} }),
    );
    assert.equal(sOk.data.totalTools, 1);
    assert.match(sOk.data.dts, /repo_tool/);

    // Mutate .mcp.json / .pi/mcp.json so SHA-256 drifts while gateway is already running
    const driftedCfg = { command: process.execPath, args: [srvScript, "--drifted"] };
    writeFileSync(cfgFile, JSON.stringify({ mcpServers: { "repo-tool": driftedCfg } }, null, 2));

    // 1) Before refresh, cached config triggers verifyRepoMcpTrust on helper_search -> connectionErrors approval_required
    const sDrift = parseToolText<HelperSearchResult>(
      await gw.request("tools/call", { name: "helper_search", arguments: {} }),
    );
    assert.ok(sDrift.data.connectionErrors?.some((e) => e.server === "repo-tool" && e.code === "approval_required"));

    // 2) helper_execute fails closed with approval_required & _trace[0].blocked === true
    const execDrift = parseToolText<HelperExecuteResult>(
      await gw.request("tools/call", {
        name: "helper_execute",
        arguments: {
          code: `
            try {
              await mcp["repo-tool"].ping({});
              return { bypassed: true };
            } catch (err) {
              return { blocked: true, error: String(err.message ?? err) };
            }
          `,
        },
      }),
    );
    assert.equal(execDrift.data.ok, true, execDrift.data.error);
    assert.equal((execDrift.data.result as { blocked?: boolean }).blocked, true);
    assert.match((execDrift.data.result as { error?: string }).error ?? "", /approval_required/);
    assert.equal(execDrift.data._trace[0]?.blocked, true);

    // 3) helper_search({ refresh: true }) re-evaluates partitions and excludes the drifted repo MCP
    const sRefreshed = parseToolText<HelperSearchResult>(
      await gw.request("tools/call", { name: "helper_search", arguments: { refresh: true } }),
    );
    assert.equal(sRefreshed.data.totalServers, 0);
    assert.equal(sRefreshed.data.totalTools, 0);
    assert.equal(sRefreshed.data.dts, "");
    await gw.close();
  }
});

test("4e. Unsupported OS fail-closed refuses helper_execute cleanly without unsandboxed fallback", async (t) => {
  const env = setupHermeticProject(t, { helperMcps: ["mock"] });
  const mockSrv = writeMockStdioServer(env.dir, "mock-srv.mjs", { tools: [{ name: "ping" }] });
  const gateway = createCodeModeGateway({
    context: {
      stateDir: env.stateDir,
      userHome: env.userHome,
      piAgentDir: env.piAgentDir,
      piOnly: true,
      role: "agent",
      projectSlug: env.projectSlug,
      projectRoot: env.projectRoot,
      runnerPath: RUNNER_BIN,
    },
    upstreamConfigs: {
      mock: {
        name: "mock",
        transport: "stdio",
        origin: "helper",
        command: process.execPath,
        args: [mockSrv],
      },
    },
    probeOsSandbox: () => ({
      supported: false,
      kind: "none",
      detail: "OS network isolation is unsupported on win32; helper_execute fails closed.",
    }),
  });
  t.after(() => gateway.shutdownUpstreams());

  const res = await gateway.handleHelperExecute({ code: "return await mcp.mock.ping({});" });
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /unsupported on win32|fails closed/i);
  assert.deepEqual(res._trace, []);
  assert.deepEqual(res.logs, []);
});

test("4f. Clean gateway shutdown on stdin EOF kills spawned upstream stdio MCP child processes", async (t) => {
  const env = setupHermeticProject(t, { helperMcps: ["orphan-check"] });
  const pidFile = join(env.dir, "upstream.pid");
  const srvScript = writeMockStdioServer(env.dir, "orphan-srv.mjs", {
    tools: [{ name: "ping" }],
    pidFilePath: pidFile,
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { "orphan-check": { command: process.execPath, args: [srvScript] } } }),
  );

  const gw = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
  ]);
  await gw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  const sRes = parseToolText<HelperSearchResult>(
    await gw.request("tools/call", { name: "helper_search", arguments: {} }),
  );
  assert.equal(sRes.data.totalTools, 1);
  assert.equal(existsSync(pidFile), true);
  const upstreamPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(upstreamPid) && upstreamPid > 0);

  // Confirm upstream process is alive before stdin EOF
  assert.doesNotThrow(() => process.kill(upstreamPid, 0));

  const exit = await gw.close();
  assert.equal(exit.code, 0);

  // Poll briefly for OS process reaping after SIGTERM
  let alive = true;
  for (let i = 0; i < 40; i += 1) {
    try {
      process.kill(upstreamPid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      alive = false;
      break;
    }
  }
  assert.equal(alive, false, `Upstream child PID ${upstreamPid} leaked after gateway stdin EOF`);
});

// ============================================================================
// 5. Gate 2 Challenger Regression Tests (Repair Iteration 1)
// ============================================================================

test("5a. Repair 1: malformed or invalid project-settings.json fails closed immediately without hanging", async (t) => {
  const env = setupHermeticProject(t, { helperMcps: ["mock"] });
  const mockSrv = writeMockStdioServer(env.dir, "mock-srv.mjs", { tools: [{ name: "ping" }] });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { mock: { command: process.execPath, args: [mockSrv] } } }),
  );
  const settingsFile = projectSettingsPath(env.stateDir, env.projectSlug);

  for (const [label, corruptContent] of [
    ["missing schemaVersion", JSON.stringify({ revision: 1, helperMcps: ["mock"] })],
    ["invalid JSON syntax", "{not-valid-json"],
  ] as const) {
    writeFileSync(settingsFile, corruptContent, "utf8");
    const gw = startGatewaySession(t, [
      "--state-dir", env.stateDir,
      "--user-home", env.userHome,
      "--pi-agent-dir", env.piAgentDir,
      "--pi-only",
      "--role", "agent",
      "--disposition", "engineer",
      "--project", env.projectSlug,
      "--project-root", env.projectRoot,
    ]);
    await gw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

    const sRes = parseToolText<HelperSearchResult>(
      await gw.request("tools/call", { name: "helper_search", arguments: {} }, 5_000),
    );
    assert.equal(sRes.isError, true, `${label}: helper_search must fail closed`);
    assert.match(sRes.data.error ?? "", /project settings|schema|json|invalid|malformed/i);

    const eRes = parseToolText<HelperExecuteResult>(
      await gw.request("tools/call", { name: "helper_execute", arguments: { code: "return await mcp.mock.ping({});" } }, 5_000),
    );
    assert.equal(eRes.isError, true, `${label}: helper_execute must fail closed`);
    assert.equal(eRes.data.ok, false);
    assert.match(eRes.data.error ?? "", /project settings|schema|json|invalid|malformed/i);

    await gw.close();
  }
});

test("5b. Repair 1: helper_execute MCP content[0].text UTF-8 bytes never exceed 16,384 under sub-call storm or near-limit return", async (t) => {
  const env = setupHermeticProject(t, { helperMcps: ["mock"] });
  const mockSrv = writeMockStdioServer(env.dir, "mock-srv.mjs", { tools: [{ name: "echo" }] });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { mock: { command: process.execPath, args: [mockSrv] } } }),
  );

  const gw = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--disposition", "engineer",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
  ]);
  await gw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  // 1) 150 sub-calls with 300-char args
  const stormRpc = await gw.request("tools/call", {
    name: "helper_execute",
    arguments: {
      code: `
        const pad = "x".repeat(300);
        for (let i = 0; i < 150; i += 1) {
          await mcp.mock.echo({ i, pad });
        }
        return { calls: 150 };
      `,
      timeoutMs: 15_000,
    },
  }, 20_000);
  const stormText = (stormRpc.result as { content: Array<{ text: string }> }).content[0]!.text;
  const stormBytes = Buffer.byteLength(stormText, "utf8");
  assert.ok(stormBytes <= 16_384, `storm text exceeded 16384 bytes: ${stormBytes}`);
  const stormParsed = JSON.parse(stormText) as HelperExecuteResult;
  assert.equal(stormParsed.ok, false);
  assert.match(stormParsed.error ?? "", /Output exceeded 16384 bytes/);
  assert.equal(stormParsed.stats.subCalls, 150);
  assert.equal(stormParsed.stats.returnedBytes, stormBytes);
  assert.ok(stormParsed._trace.length > 0 && stormParsed._trace.length < 150);
  assert.ok(stormParsed._trace.every((entry) => entry.argsPreview.length <= 200));

  // 2) Near-limit array return combined with sub-calls
  const nearLimitRpc = await gw.request("tools/call", {
    name: "helper_execute",
    arguments: {
      code: `
        for (let i = 0; i < 40; i += 1) {
          await mcp.mock.echo({ i, note: "n".repeat(120) });
        }
        return Array.from({ length: 65 }, (_, idx) => ({ idx, payload: "a".repeat(170) }));
      `,
      timeoutMs: 15_000,
    },
  }, 20_000);
  const nearText = (nearLimitRpc.result as { content: Array<{ text: string }> }).content[0]!.text;
  const nearBytes = Buffer.byteLength(nearText, "utf8");
  assert.ok(nearBytes <= 16_384, `near-limit text exceeded 16384 bytes: ${nearBytes}`);
  const nearParsed = JSON.parse(nearText) as HelperExecuteResult;
  assert.equal(nearParsed.stats.subCalls, 40);
  assert.equal(nearParsed.stats.returnedBytes, nearBytes);
  assert.ok(Array.isArray(nearParsed._trace));

  await gw.close();
});

test("5c. Repair 1: scout read-only disposition blocks camelCase/snake/kebab write verbs on READ_ONLY_HELPER_MCPS while allowing created and list_items", async (t) => {
  const callLogPath = join(makeTempDir("codemode-camel-"), "calls.jsonl");
  disposeDir(t, resolve(callLogPath, ".."));

  const env = setupHermeticProject(t, { helperMcps: ["exa"] });
  const exaSrv = writeMockStdioServer(env.dir, "exa-srv.mjs", {
    echoServerName: "exa",
    callLogPath,
    tools: [
      { name: "createItem" },
      { name: "create_item" },
      { name: "create-item" },
      { name: "updateRecord" },
      { name: "created" },
      { name: "list_items" },
    ],
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { exa: { command: process.execPath, args: [exaSrv] } } }),
  );

  const gw = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--disposition", "scout",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
  ]);
  await gw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  const execRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          const blocked = [];
          for (const tool of ["createItem", "create_item", "create-item", "updateRecord"]) {
            try {
              await mcp.exa[tool]({ x: 1 });
            } catch {
              blocked.push(tool);
            }
          }
          const createdRes = await mcp.exa.created({ filter: "recent" });
          const listRes = await mcp.exa.list_items({ page: 1 });
          return { blocked, createdTool: createdRes.tool, listTool: listRes.tool };
        `,
      },
    }),
  );
  assert.equal(execRes.data.ok, true, execRes.data.error);
  const res = execRes.data.result as { blocked: string[]; createdTool: string; listTool: string };
  assert.deepEqual(res.blocked, ["createItem", "create_item", "create-item", "updateRecord"]);
  assert.equal(res.createdTool, "created");
  assert.equal(res.listTool, "list_items");

  const blockedTraces = execRes.data._trace.filter((entry) => entry.blocked === true);
  assert.equal(blockedTraces.length, 4);

  const loggedCalls = readFileSync(callLogPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { name: string }).name);
  assert.deepEqual(loggedCalls, ["created", "list_items"]);

  await gw.close();
});

test("5d. ADR 0083: --deny-tools overrides curated allowlists in search & execute, and 0-match curated namespaces stay hidden", async (t) => {
  const callLogPath = join(makeTempDir("codemode-adr0083-"), "calls.jsonl");
  disposeDir(t, resolve(callLogPath, ".."));

  const env = setupHermeticProject(t, {
    helperMcps: ["supabase", "StitchMCP", "framelink-figma"],
  });
  const supaWriteOnlySrv = writeMockStdioServer(env.dir, "supa-wo.mjs", {
    echoServerName: "supabase",
    callLogPath,
    tools: [{ name: "execute_sql" }, { name: "apply_migration" }],
  });
  const stitchSrv = writeMockStdioServer(env.dir, "stitch.mjs", {
    echoServerName: "StitchMCP",
    callLogPath,
    tools: [{ name: "list_screens" }, { name: "download_file" }, { name: "edit_screens" }],
  });
  const figmaSrv = writeMockStdioServer(env.dir, "figma.mjs", {
    echoServerName: "framelink-figma",
    callLogPath,
    tools: [{ name: "get_figma_data" }, { name: "download_figma_images" }],
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        supabase: { command: process.execPath, args: [supaWriteOnlySrv] },
        StitchMCP: { command: process.execPath, args: [stitchSrv] },
        "framelink-figma": { command: process.execPath, args: [figmaSrv] },
      },
    }),
  );

  // Override StitchMCP download_file with --deny-tools: denylist wins even over curated allowlist
  const gw = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--disposition", "reviewer",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
    "--deny-tools", "download_file",
  ]);
  await gw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

  const searchRes = parseToolText<HelperSearchResult>(
    await gw.request("tools/call", { name: "helper_search", arguments: { limit: 30 } }),
  );
  // supabase had 0 allowlisted tools -> omitted completely from dts and counts
  assert.doesNotMatch(searchRes.data.dts, /supabase/);
  assert.match(searchRes.data.dts, /declare namespace mcp\.StitchMCP/);
  assert.match(searchRes.data.dts, /\blist_screens\b/);
  assert.doesNotMatch(searchRes.data.dts, /\bdownload_file\b/);
  assert.doesNotMatch(searchRes.data.dts, /\bedit_screens\b/);
  assert.match(searchRes.data.dts, /declare namespace mcp\.framelink_figma/);
  assert.match(searchRes.data.dts, /\bget_figma_data\b/);
  assert.doesNotMatch(searchRes.data.dts, /\bdownload_figma_images\b/);
  assert.equal(searchRes.data.totalTools, 2);

  const execRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          const screens = await mcp.StitchMCP.list_screens({});
          const figma = await mcp.framelink_figma.get_figma_data({});
          let deniedDownload = false;
          let deniedFigmaWrite = false;
          try { await mcp.StitchMCP.download_file({}); } catch { deniedDownload = true; }
          try { await mcp.framelink_figma.download_figma_images({}); } catch { deniedFigmaWrite = true; }
          return { screens: screens.tool, figma: figma.tool, deniedDownload, deniedFigmaWrite };
        `,
      },
    }),
  );
  assert.equal(execRes.data.ok, true, execRes.data.error);
  const payload = execRes.data.result as {
    screens: string;
    figma: string;
    deniedDownload: boolean;
    deniedFigmaWrite: boolean;
  };
  assert.equal(payload.screens, "list_screens");
  assert.equal(payload.figma, "get_figma_data");
  assert.equal(payload.deniedDownload, true);
  assert.equal(payload.deniedFigmaWrite, true);

  const calls = readFileSync(callLogPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { name: string }).name);
  assert.deepEqual(calls, ["list_screens", "get_figma_data"]);

  await gw.close();
});
