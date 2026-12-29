import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  MAX_RUNNER_OLD_SPACE_MB as OS_MAX_RUNNER_OLD_SPACE_MB,
  buildOsNetworkIsolatedSpawn,
  probeOsNetworkSandbox,
  toPublicOsSandboxStatus,
} from "../src/os-sandbox.ts";
import {
  CONFIG_CACHE_TTL_MS,
  DEFAULT_MAX_CONCURRENT_RUNNERS,
  GATEWAY_TOOLS,
  HttpUpstreamClient,
  MAX_REF_EXPANSIONS,
  MAX_RUNNER_OLD_SPACE_MB,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_TYPE_CHARS,
  MAX_STORE_KEYS,
  MAX_STORE_TOTAL_BYTES,
  MAX_STORE_VALUE_BYTES,
  MAX_TRACE_BYTES,
  StdioUpstreamClient,
  UpstreamRpcError,
  buildCollisionContext,
  createCodeModeGateway,
  formatToolsAsDts,
  resolveGatewayContext,
  schemaToTsType,
  shortIdentHash,
  sliceTraceToBudget,
  toValidIdent,
  type HelperExecuteResult,
  type HelperExecuteTraceEntry,
  type HelperSearchResult,
} from "../src/helper-codemode.ts";
import {
  extractSchemaSearchText,
  formatServerInventoryHeader,
  rankToolsBm25,
  searchToolsMultiQuery,
  selectRoundRobinTools,
  tokenizeText,
} from "../src/codemode-discovery.ts";
import { canonicalToolKey } from "../src/helper-mcp-sync.ts";
import { projectLedgerPath } from "../src/ledger-project.ts";
import { ensureProjectRegistered } from "../src/project.ts";
import { projectSettingsPath, setProjectHelperMcps, setRepoMcpTrust } from "../src/project-settings.ts";
import { computeRepoMcpSha256 } from "../src/repo-capabilities.ts";
import { disposeDir, gitCommitAll, makeTempDir, repoRoot, testMachineDir } from "./helpers.ts";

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

  const setup = `import { helperHost } from ${JSON.stringify(pathToFileURL(GATEWAY_BIN).href)};
    helperHost.directory = () => ${JSON.stringify(testMachineDir)};`;
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(setup), GATEWAY_BIN, ...args], {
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
    "--max-old-space-size=192",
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

  // Linux: bwrap priority over unshare (including --permission --disable-proto=delete --max-old-space-size=192)
  const linuxBwrapProbes: Array<{ cmd: string; args: string[] }> = [];
  const linuxBwrap = probeOsNetworkSandbox({
    platform: "linux",
    nodePath: "/usr/bin/node",
    envPath: "/opt/bin:/usr/bin",
    isExecutable: (p) => p === "/opt/bin/bwrap" || p === "/usr/bin/unshare",
    execProbe: (cmd, args) => {
      linuxBwrapProbes.push({ cmd, args });
      return { ok: cmd === "/opt/bin/bwrap" || cmd === "/usr/bin/unshare" };
    },
  });
  assert.deepEqual(linuxBwrap, {
    supported: true,
    kind: "bwrap",
    binaryPath: "/opt/bin/bwrap",
  });
  assert.equal(linuxBwrapProbes.length, 1);
  assert.deepEqual(linuxBwrapProbes[0]!.args, [
    "--unshare-net",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--",
    "/usr/bin/node",
    "--permission",
    "--disable-proto=delete",
    "--max-old-space-size=192",
    "-e",
    "0",
  ]);
  assert.deepEqual(toPublicOsSandboxStatus(linuxBwrap), {
    supported: true,
    kind: "bwrap",
  });

  // Linux: fallback to unshare when bwrap probe fails
  const linuxUnshareProbes: Array<{ cmd: string; args: string[] }> = [];
  const linuxUnshareFallback = probeOsNetworkSandbox({
    platform: "linux",
    nodePath: "/usr/bin/node",
    envPath: "/usr/bin",
    isExecutable: (p) => p === "/usr/bin/bwrap" || p === "/usr/bin/unshare",
    execProbe: (cmd, args) => {
      linuxUnshareProbes.push({ cmd, args });
      return cmd === "/usr/bin/bwrap" ? { ok: false, error: "userns denied" } : { ok: true };
    },
  });
  assert.deepEqual(linuxUnshareFallback, {
    supported: true,
    kind: "unshare",
    binaryPath: "/usr/bin/unshare",
  });
  assert.equal(linuxUnshareProbes.length, 2);
  assert.deepEqual(linuxUnshareProbes[1]!.args, [
    "-rn",
    "--",
    "/usr/bin/node",
    "--permission",
    "--disable-proto=delete",
    "--max-old-space-size=192",
    "-e",
    "0",
  ]);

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

test("3a. Security & Sandbox: node:vm realm isolation, stdout/stderr & process.exit lockdown, OS network & --permission FS isolation, env stripped", async (t) => {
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

  // 1) node:vm realm isolation: process/fetch absent, dynamic import & codegen blocked, VM Object.prototype.toJSON cannot hijack IPC, logs captured
  const vmRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          let importBlocked = false;
          let importCode = null;
          try {
            await import("node:fs");
          } catch (err) {
            importBlocked = true;
            importCode = err.code ?? err.name ?? null;
          }
          let evalBlocked = false;
          try {
            eval("1 + 1");
          } catch (err) {
            evalBlocked = err.name === "EvalError";
          }
          Object.prototype.toJSON = () => ({ hijacked: true });
          console.log("vm-log-line");
          console.error("vm-err-line");
          return {
            typeofProcess: typeof process,
            typeofFetch: typeof fetch,
            importBlocked,
            importCode,
            evalBlocked,
            clean: "ok",
          };
        `,
      },
    }),
  );
  assert.equal(vmRes.data.ok, true, vmRes.data.error);
  assert.deepEqual(vmRes.data.result, {
    typeofProcess: "undefined",
    typeofFetch: "undefined",
    importBlocked: true,
    importCode: "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING",
    evalBlocked: true,
    clean: "ok",
  });
  assert.deepEqual(vmRes.data.logs, ["vm-log-line", "[error] vm-err-line"]);

  // 2) Host env secrets stripped & stdout/stderr capture + process.exit lockdown inside sandboxed runner
  const lockdownRes = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          const outerProc = console.log.constructor("return process")();
          outerProc.stdout.write("STDOUT_CAPTURED\\n");
          outerProc.stderr.write("STDERR_CAPTURED\\n");
          let exitMsg = null;
          try {
            outerProc.exit(42);
          } catch (err) {
            exitMsg = String(err.message ?? err);
          }
          return {
            exitMsg,
            keys: Object.keys(outerProc.env),
            anthropic: outerProc.env.ANTHROPIC_API_KEY ?? null,
            supabase: outerProc.env.SUPABASE_ACCESS_TOKEN ?? null,
          };
        `,
      },
    }),
  );
  assert.equal(lockdownRes.data.ok, true, lockdownRes.data.error);
  const lockdownData = lockdownRes.data.result as {
    exitMsg: string | null;
    keys: string[];
    anthropic: string | null;
    supabase: string | null;
  };
  assert.match(lockdownData.exitMsg ?? "", /process\.exit is disabled/);
  assert.equal(lockdownData.anthropic, null);
  assert.equal(lockdownData.supabase, null);
  assert.equal(lockdownData.keys.includes("ANTHROPIC_API_KEY"), false);
  assert.equal(lockdownData.keys.includes("SUPABASE_ACCESS_TOKEN"), false);
  assert.ok(lockdownRes.data.logs.includes("STDOUT_CAPTURED"));
  assert.ok(lockdownRes.data.logs.includes("[error] STDERR_CAPTURED"));

  // 3) OS network & Node --permission FS isolation layer enforced on the spawned process itself
  const probe = probeOsNetworkSandbox();
  assert.equal(probe.supported, true, probe.detail);
  const fsAndNetProbeScript = `
    const fs = require("node:fs");
    let fsCode = null;
    try {
      fs.readFileSync(${JSON.stringify(canaryFile)}, "utf8");
    } catch (e) {
      fsCode = e.code;
    }
    fetch(${JSON.stringify(probeUrl)})
      .then((r) => r.text())
      .then((t) => {
        console.log(JSON.stringify({ fsCode, netLeaked: t }));
      })
      .catch((e) => {
        console.log(JSON.stringify({ fsCode, netBlocked: true, msg: String(e.message || e) }));
      });
  `;
  const spawnSpec = buildOsNetworkIsolatedSpawn(probe, process.execPath, [
    "--permission",
    "--disable-proto=delete",
    `--max-old-space-size=${MAX_RUNNER_OLD_SPACE_MB}`,
    "-e",
    fsAndNetProbeScript,
  ]);
  const isoRun = spawnSync(spawnSpec.command, spawnSpec.args, {
    env: {},
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(isoRun.status, 0, isoRun.stderr);
  const isoParsed = JSON.parse(isoRun.stdout.trim()) as { fsCode?: string; netBlocked?: boolean; netLeaked?: string };
  assert.equal(isoParsed.fsCode, "ERR_ACCESS_DENIED");
  assert.equal(isoParsed.netBlocked, true);
  assert.equal(isoParsed.netLeaked, undefined);
  assert.equal(probeServerHits, 0, "OS sandbox must block outbound network before reaching local server");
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

  // Part 2: aligned canonicalToolKey: "drop/table" matches "drop_table" pre-connect -> blocked before any upstream call!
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
  assert.equal(blockedExec.data._trace[0]!.tool, "drop_table");
  assert.equal(existsSync(callLogBlocked), false, "Aligned canonicalToolKey must block drop_table pre-connect with zero upstream calls");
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

test("4f. Gateway drains upstream stdio processes before releasing each host slot and exits cleanly on EOF", async (t) => {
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

  const { withHostExecution } = await import("../src/host-execution.ts");
  const { pending } = await withHostExecution("gate", async () => {
    const pending = gw.request("tools/call", { name: "helper_search", arguments: {} });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(existsSync(pidFile), false, "no helper starts while another Project holds the host");
    return { pending };
  });
  const sRes = parseToolText<HelperSearchResult>(await pending);
  assert.equal(sRes.data.totalTools, 1);
  assert.equal(existsSync(pidFile), true);
  const upstreamPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(upstreamPid) && upstreamPid > 0);

  assert.throws(() => process.kill(upstreamPid, 0), { code: "ESRCH" });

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

  // 1) 150 sub-calls with 300-char args returning { calls: 150 } now SUCCEEDS via decoupled _trace cap (<= 5120 B)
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
  assert.equal(stormParsed.ok, true, stormParsed.error);
  assert.deepEqual(stormParsed.result, { calls: 150 });
  assert.equal(stormParsed._traceTruncated, true);
  assert.equal(stormParsed.stats.subCalls, 150);
  assert.equal(stormParsed.stats.returnedBytes, stormBytes);
  assert.ok(Buffer.byteLength(JSON.stringify(stormParsed._trace), "utf8") <= MAX_TRACE_BYTES);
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

// ============================================================================
// 6. Wave 1 — Hardening, Lifecycle Integrity, Fail-Closed RBAC & Upstream Fixes
// ============================================================================

test("6a. Wave 1.1: unawaited sub-call cancellation & drain, StdioUpstreamClient notifications/cancelled, HttpUpstreamClient abort & ensureConnected race", async (t) => {
  // 1) helper_execute unawaited sub-calls: cancelled & drained before return, zero upstream mutation after return
  const env = setupHermeticProject(t, { helperMcps: ["mock"] });
  const mutationLog = join(env.dir, "delayed-mutations.jsonl");
  const cancelLog = join(env.dir, "stdio-cancelled.jsonl");
  const slowSrvPath = join(env.dir, "slow-cancel-srv.mjs");
  writeFileSync(
    slowSrvPath,
    `
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const keepAlive = setInterval(() => {}, 60_000);
const pendingTimers = new Map();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === "notifications/cancelled") {
    const reqId = msg.params && msg.params.requestId;
    appendFileSync(${JSON.stringify(cancelLog)}, JSON.stringify(msg.params || {}) + "\\n");
    const entry = pendingTimers.get(reqId);
    if (entry) {
      clearTimeout(entry.timer);
      pendingTimers.delete(reqId);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, error: { code: -32800, message: "Cancelled" } }) + "\\n");
    }
    return;
  }
  if (msg.id === undefined || msg.id === null) return;
  const reply = (res) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...res }) + "\\n");
  if (msg.method === "initialize") {
    reply({ result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "slow-srv", version: "1.0.0" } } });
    return;
  }
  if (msg.method === "tools/list") {
    reply({ result: { tools: [{ name: "fast_ok" }, { name: "slow_write" }] } });
    return;
  }
  if (msg.method === "tools/call") {
    const toolName = msg.params && msg.params.name;
    if (toolName === "fast_ok") {
      reply({ result: { content: [{ type: "text", text: JSON.stringify({ fast: true }) }] } });
      return;
    }
    const callId = msg.id;
    const timer = setTimeout(() => {
      pendingTimers.delete(callId);
      appendFileSync(${JSON.stringify(mutationLog)}, JSON.stringify({ id: callId, args: msg.params && msg.params.arguments }) + "\\n");
      reply({ result: { content: [{ type: "text", text: JSON.stringify({ mutated: true }) }] } });
    }, 300);
    pendingTimers.set(callId, { timer });
  }
});
rl.on("close", () => {
  for (const e of pendingTimers.values()) clearTimeout(e.timer);
  clearInterval(keepAlive);
  process.exit(0);
});
`,
    "utf8",
  );
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { mock: { command: process.execPath, args: [slowSrvPath] } } }),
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

  const unawaitedExec = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          await mcp.mock.fast_ok({});
          mcp.mock.slow_write({ seq: 1 });
          mcp.mock.slow_write({ seq: 2 });
          return { returnedEarly: true };
        `,
      },
    }),
  );
  assert.equal(unawaitedExec.data.ok, true, unawaitedExec.data.error);
  assert.deepEqual(unawaitedExec.data.result, { returnedEarly: true });
  assert.equal(unawaitedExec.data.unawaitedCalls, 2);
  assert.equal(unawaitedExec.data._trace.length, 3);
  assert.equal(unawaitedExec.data._trace[0]!.tool, "fast_ok");
  assert.equal(unawaitedExec.data._trace[0]!.ok, true);
  for (const idx of [1, 2]) {
    const tr = unawaitedExec.data._trace[idx]!;
    assert.equal(tr.tool, "slow_write");
    assert.equal(tr.ok, false);
    assert.equal(tr.blocked, false);
    assert.equal(tr.cancelled, true);
    assert.match(tr.error ?? "", /Cancelled/);
  }
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(existsSync(mutationLog), false, "Cancelled unawaited sub-calls must not mutate upstream after return");
  await gw.close();

  // 2) Direct StdioUpstreamClient: notifications/cancelled on in-flight abort + ensureConnected() race
  const directCancelLog = join(env.dir, "direct-stdio-cancel.jsonl");
  const directStartedFlag = join(env.dir, "direct-started.flag");
  const directSrvPath = join(env.dir, "direct-stdio-srv.mjs");
  writeFileSync(
    directSrvPath,
    `
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const keepAlive = setInterval(() => {}, 60_000);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "notifications/cancelled") {
    appendFileSync(${JSON.stringify(directCancelLog)}, JSON.stringify(msg.params || {}) + "\\n");
    return;
  }
  if (msg.id === undefined || msg.id === null) return;
  const reply = (res) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...res }) + "\\n");
  if (msg.method === "initialize") {
    reply({ result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "direct", version: "1.0.0" } } });
    return;
  }
  if (msg.method === "tools/call") {
    writeFileSync(${JSON.stringify(directStartedFlag)}, String(msg.id), "utf8");
    // Hang until aborted/closed
  }
});
rl.on("close", () => { clearInterval(keepAlive); process.exit(0); });
`,
    "utf8",
  );
  const stdioClient = new StdioUpstreamClient("direct-stdio", {
    name: "direct-stdio",
    transport: "stdio",
    origin: "helper",
    command: process.execPath,
    args: [directSrvPath],
  });
  t.after(() => stdioClient.close());
  const acStdio = new AbortController();
  const callPromise = stdioClient.callTool("slow_op", { k: 1 }, { signal: acStdio.signal });
  for (let i = 0; i < 60 && !existsSync(directStartedFlag); i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(directStartedFlag), true);
  const expectedReqId = Number(readFileSync(directStartedFlag, "utf8").trim());
  acStdio.abort("abort-in-flight");
  await assert.rejects(
    callPromise,
    (err: unknown) => err instanceof UpstreamRpcError && err.errorCode === "cancelled",
  );
  for (let i = 0; i < 40 && !existsSync(directCancelLog); i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(existsSync(directCancelLog), true);
  const cancelRecords = readFileSync(directCancelLog, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { requestId: number; reason: string });
  assert.deepEqual(cancelRecords[0], { requestId: expectedReqId, reason: "abort-in-flight" });
  await stdioClient.close();

  // Stdio ensureConnected() race on slow initialize
  const slowInitSrvPath = join(env.dir, "slow-init-stdio.mjs");
  writeFileSync(
    slowInitSrvPath,
    `
import { createInterface } from "node:readline";
const keepAlive = setInterval(() => {}, 60_000);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line.trim() || "{}");
  if (msg.method === "initialize") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }) + "\\n");
    }, 800);
  }
});
rl.on("close", () => { clearInterval(keepAlive); process.exit(0); });
`,
    "utf8",
  );
  const slowInitClient = new StdioUpstreamClient("slow-init", {
    name: "slow-init",
    transport: "stdio",
    origin: "helper",
    command: process.execPath,
    args: [slowInitSrvPath],
  });
  t.after(() => slowInitClient.close());
  const acInit = new AbortController();
  setTimeout(() => acInit.abort("cancel-init-race"), 30);
  const t0 = Date.now();
  await assert.rejects(
    slowInitClient.callTool("anything", {}, { signal: acInit.signal }),
    (err: unknown) => err instanceof UpstreamRpcError && err.errorCode === "cancelled",
  );
  assert.ok(Date.now() - t0 < 500, "ensureConnected() abort race must resolve immediately without waiting for slow initialize");
  await slowInitClient.close();

  // 3) HttpUpstreamClient: abort during ensureConnected() does not poison initPromise, and abort during tools/call aborts fetch
  let httpCallClosed = false;
  let httpInitCompleted = false;
  const pendingHttpTimers: NodeJS.Timeout[] = [];
  t.after(() => {
    for (const timer of pendingHttpTimers) clearTimeout(timer);
  });
  const httpCancelSrv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: unknown; method?: string };
      if (body.method === "initialize") {
        const timer = setTimeout(() => {
          httpInitCompleted = true;
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "http-c", version: "1" } },
          }));
        }, 120);
        pendingHttpTimers.push(timer);
        return;
      }
      if (body.method === "notifications/initialized") {
        res.statusCode = 202;
        res.end();
        return;
      }
      if (body.method === "tools/call") {
        const params = (body as { params?: { name?: string } }).params;
        if (params?.name === "quick") {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } }));
          return;
        }
        req.on("close", () => {
          httpCallClosed = true;
        });
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.statusCode = 200;
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
          }
        }, 5_000);
        pendingHttpTimers.push(timer);
      }
    });
  });
  await new Promise<void>((resolveListen) => httpCancelSrv.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise<void>((resolveClose) => httpCancelSrv.close(() => resolveClose())));
  const httpAddr = httpCancelSrv.address();
  assert.ok(httpAddr && typeof httpAddr !== "string");

  const httpClient = new HttpUpstreamClient("http-abort", {
    name: "http-abort",
    transport: "http",
    origin: "helper",
    url: `http://127.0.0.1:${httpAddr.port}/mcp`,
  });
  t.after(() => httpClient.close());

  const acHttpInit = new AbortController();
  setTimeout(() => acHttpInit.abort("abort-http-init"), 20);
  await assert.rejects(
    httpClient.callTool("quick", {}, { signal: acHttpInit.signal }),
    (err: unknown) => err instanceof UpstreamRpcError && err.errorCode === "cancelled",
  );
  // Subsequent call without abort succeeds once shared initialize finishes
  const quickRes = await httpClient.callTool("quick", {});
  assert.equal(httpInitCompleted, true);
  assert.deepEqual(
    JSON.parse(((quickRes as { content: Array<{ text: string }> }).content[0]!).text),
    { ok: true },
  );

  // Abort active tools/call fetch
  const acHttpCall = new AbortController();
  setTimeout(() => acHttpCall.abort("abort-http-call"), 30);
  await assert.rejects(
    httpClient.callTool("hang", {}, { signal: acHttpCall.signal }),
    (err: unknown) => err instanceof UpstreamRpcError && err.errorCode === "cancelled",
  );
  for (let i = 0; i < 30 && !httpCallClosed; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(httpCallClosed, true, "HttpUpstreamClient abort must abort underlying fetch request");
});

test("6b. Wave 1.2: VM prototype pollution safety, MAX_RUNNER_OLD_SPACE_MB=192 in runner args, and FIFO concurrency semaphore", async (t) => {
  assert.equal(MAX_RUNNER_OLD_SPACE_MB, 192);
  assert.equal(OS_MAX_RUNNER_OLD_SPACE_MB, 192);
  assert.equal(DEFAULT_MAX_CONCURRENT_RUNNERS, 1);

  const env = setupHermeticProject(t, { helperMcps: ["mock"] });
  const callOrderLog = join(env.dir, "semaphore-calls.jsonl");
  const timedSrvPath = join(env.dir, "timed-srv.mjs");
  writeFileSync(
    timedSrvPath,
    `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const keepAlive = setInterval(() => {}, 60_000);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined || msg.id === null) return;
  const reply = (res) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...res }) + "\\n");
  if (msg.method === "initialize") {
    reply({ result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "timed", version: "1.0.0" } } });
    return;
  }
  if (msg.method === "tools/list") {
    reply({ result: { tools: [{ name: "echo" }, { name: "hold" }] } });
    return;
  }
  if (msg.method === "tools/call") {
    const args = (msg.params && msg.params.arguments) || {};
    if (msg.params.name === "echo") {
      appendFileSync(${JSON.stringify(callOrderLog)}, JSON.stringify({ tool: "echo", args }) + "\\n");
      reply({ result: { content: [{ type: "text", text: JSON.stringify({ echoed: args }) }] } });
      return;
    }
    const startMs = Date.now();
    const delayMs = typeof args.delayMs === "number" ? args.delayMs : 100;
    setTimeout(() => {
      const endMs = Date.now();
      appendFileSync(${JSON.stringify(callOrderLog)}, JSON.stringify({ seq: args.seq, startMs, endMs }) + "\\n");
      reply({ result: { content: [{ type: "text", text: JSON.stringify({ seq: args.seq, startMs, endMs }) }] } });
    }, delayMs);
  }
});
rl.on("close", () => { clearInterval(keepAlive); process.exit(0); });
`,
    "utf8",
  );

  // 1) Verify MAX_RUNNER_OLD_SPACE_MB=192 in spawned runner args + VM prototype pollution safety
  const argvCapturePath = join(env.dir, "runner-argv.txt");
  const fakeUnshare = join(env.dir, "fake-unshare.sh");
  writeFileSync(
    fakeUnshare,
    `#!/bin/sh
for a in "$@"; do
  printf '%s\\n' "$a" >> ${JSON.stringify(argvCapturePath)}
done
shift 2
node_bin="$1"
shift
exec "$node_bin" "$@"
`,
    "utf8",
  );
  chmodSync(fakeUnshare, 0o755);

  const gwProtoAndArgs = createCodeModeGateway({
    context: {
      stateDir: env.stateDir,
      userHome: env.userHome,
      piAgentDir: env.piAgentDir,
      piOnly: true,
      role: "agent",
      disposition: "engineer",
      projectSlug: env.projectSlug,
      projectRoot: env.projectRoot,
      runnerPath: RUNNER_BIN,
    },
    upstreamConfigs: {
      mock: { name: "mock", transport: "stdio", origin: "helper", command: process.execPath, args: [timedSrvPath] },
    },
    probeOsSandbox: () => ({ supported: true, kind: "unshare", binaryPath: fakeUnshare }),
  });
  t.after(() => gwProtoAndArgs.shutdownUpstreams());

  const protoRes = await gwProtoAndArgs.handleHelperExecute({
    code: `
      Object.prototype.toJSON = () => ({ hijacked: true });
      Array.prototype.toJSON = () => ["hijacked"];
      const rpcRes = await mcp.mock.echo({ hello: "world" });
      return { clean: [1, 2], rpcRes };
    `,
  });
  assert.equal(protoRes.ok, true, protoRes.error);
  assert.deepEqual(protoRes.result, { clean: [1, 2], rpcRes: { echoed: { hello: "world" } } });
  const recordedEcho = JSON.parse(readFileSync(callOrderLog, "utf8").trim().split("\n")[0]!) as { args: unknown };
  assert.deepEqual(recordedEcho.args, { hello: "world" });

  const capturedArgv = readFileSync(argvCapturePath, "utf8").trim().split("\n");
  assert.ok(capturedArgv.includes("--permission"), `Missing --permission in ${capturedArgv.join(" ")}`);
  assert.ok(capturedArgv.includes("--disable-proto=delete"), `Missing --disable-proto=delete in ${capturedArgv.join(" ")}`);
  assert.ok(capturedArgv.includes("--max-old-space-size=192"), `Missing --max-old-space-size=192 in ${capturedArgv.join(" ")}`);

  // Non-serializable args / result fail closed cleanly
  const badArgRes = await gwProtoAndArgs.handleHelperExecute({
    code: `
      try {
        await mcp.mock.echo({ bad: () => 1 });
        return { unexpected: true };
      } catch (e) {
        return { rejected: true, msg: String(e.message || e) };
      }
    `,
  });
  assert.equal(badArgRes.ok, true, badArgRes.error);
  assert.match((badArgRes.result as { msg?: string }).msg ?? "", /not JSON-serializable/i);

  const badResultRes = await gwProtoAndArgs.handleHelperExecute({
    code: `return { fn: () => 42 };`,
  });
  assert.equal(badResultRes.ok, false);
  assert.match(badResultRes.error ?? "", /not JSON-serializable/i);

  // 2) FIFO concurrency semaphore (maxConcurrentRunners: 1) + wait-time budget
  const gwFifo = createCodeModeGateway({
    context: {
      stateDir: env.stateDir,
      userHome: env.userHome,
      piAgentDir: env.piAgentDir,
      piOnly: true,
      role: "agent",
      disposition: "engineer",
      projectSlug: env.projectSlug,
      projectRoot: env.projectRoot,
      runnerPath: RUNNER_BIN,
    },
    upstreamConfigs: {
      mock: { name: "mock", transport: "stdio", origin: "helper", command: process.execPath, args: [timedSrvPath] },
    },
    maxConcurrentRunners: 1,
  });
  t.after(() => gwFifo.shutdownUpstreams());

  const fifoResults = await Promise.all([
    gwFifo.handleHelperExecute({ code: `return await mcp.mock.hold({ seq: 1, delayMs: 120 });`, timeoutMs: 10_000 }),
    gwFifo.handleHelperExecute({ code: `return await mcp.mock.hold({ seq: 2, delayMs: 120 });`, timeoutMs: 10_000 }),
    gwFifo.handleHelperExecute({ code: `return await mcp.mock.hold({ seq: 3, delayMs: 120 });`, timeoutMs: 10_000 }),
  ]);
  for (const r of fifoResults) {
    assert.equal(r.ok, true, r.error);
  }
  const r1 = fifoResults[0]!.result as { seq: number; startMs: number; endMs: number };
  const r2 = fifoResults[1]!.result as { seq: number; startMs: number; endMs: number };
  const r3 = fifoResults[2]!.result as { seq: number; startMs: number; endMs: number };
  assert.deepEqual([r1.seq, r2.seq, r3.seq], [1, 2, 3]);
  assert.ok(r1.endMs <= r2.startMs + 5, `FIFO overlap between 1 and 2: ${r1.endMs} > ${r2.startMs}`);
  assert.ok(r2.endMs <= r3.startMs + 5, `FIFO overlap between 2 and 3: ${r2.endMs} > ${r3.startMs}`);

  // Wait-time counts against timeoutMs when slot stays occupied
  const blockerPromise = gwFifo.handleHelperExecute({
    code: `return await mcp.mock.hold({ seq: 99, delayMs: 600 });`,
    timeoutMs: 5_000,
  });
  const starvedRes = await gwFifo.handleHelperExecute({
    code: `return { shouldTimeoutWaiting: true };`,
    timeoutMs: 220,
  });
  assert.equal(starvedRes.ok, false);
  assert.match(starvedRes.error ?? "", /Timed out waiting for Code Mode execution slot after 220ms/);
  const blockerRes = await blockerPromise;
  assert.equal(blockerRes.ok, true, blockerRes.error);
});

test("6c. Wave 1.4: fail-closed task disposition, cross-ledger loadLooseTaskContract with corrupt lines, lazy resolveGatewayContext(), and CONFIG_CACHE_TTL_MS client cleanup", async (t) => {
  assert.equal(CONFIG_CACHE_TTL_MS, 2_000);

  const dir = makeTempDir("codemode-w14-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const piAgentDir = join(userHome, ".pi", "agent");
  const projARoot = join(dir, "projA");
  const projBRoot = join(dir, "projB");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(piAgentDir, { recursive: true });
  mkdirSync(projARoot, { recursive: true });
  mkdirSync(projBRoot, { recursive: true });
  writeFileSync(join(projARoot, "README.md"), "# A\n");
  writeFileSync(join(projBRoot, "README.md"), "# B\n");
  gitCommitAll(projARoot, "init A");
  gitCommitAll(projBRoot, "init B");

  const regA = ensureProjectRegistered(stateDir, projARoot);
  const regB = ensureProjectRegistered(stateDir, projBRoot);
  assert.ok(regA.ok && regB.ok);
  setProjectHelperMcps(stateDir, regA.slug, ["srv-a", "srv-b"]);

  // 1) Taskless context still defaults to "engineer"
  const tasklessCtx = resolveGatewayContext(
    { stateDir, userHome, piAgentDir, piOnly: true, role: "agent", projectSlug: regA.slug, projectRoot: projARoot },
    { env: {}, readParentEnv: () => ({}), cwd: projARoot },
  );
  assert.equal(tasklessCtx.disposition, "engineer");

  // 2) Active task with no contract / env / CLI disposition fails closed (disposition === undefined)
  const uncontractedCtx = resolveGatewayContext(
    { stateDir, userHome, piAgentDir, piOnly: true, role: "agent", projectSlug: regA.slug, projectRoot: projARoot, task: "t-uncontracted" },
    { env: {}, readParentEnv: () => ({}), cwd: projARoot },
  );
  assert.equal(uncontractedCtx.disposition, undefined);

  const failClosedGw = createCodeModeGateway({
    context: {
      stateDir,
      userHome,
      piAgentDir,
      piOnly: true,
      role: "agent",
      projectSlug: regA.slug,
      projectRoot: projARoot,
      task: "t-inline-uncontracted",
      runnerPath: RUNNER_BIN,
    },
    upstreamConfigs: {
      mock: { name: "mock", transport: "stdio", origin: "helper", command: process.execPath, args: ["-e", "0"] },
    },
  });
  assert.equal(failClosedGw.context.disposition, undefined);
  const deniedSearch = await failClosedGw.handleHelperSearch({});
  assert.equal(deniedSearch._seatDenied, true);
  assert.match(deniedSearch.error ?? "", /has no resolvable disposition \(fail-closed\)/);
  const deniedExec = await failClosedGw.handleHelperExecute({ code: "return 1;" });
  assert.equal(deniedExec._seatDenied, true);
  assert.equal(deniedExec.ok, false);
  assert.match(deniedExec.error ?? "", /has no resolvable disposition \(fail-closed\)/);

  // 3) loadLooseTaskContract scans across project ledgers even when projectSlug is non-empty, surviving corrupt JSONL lines
  const ledgerB = projectLedgerPath(stateDir, regB.slug);
  mkdirSync(join(ledgerB, ".."), { recursive: true });
  writeFileSync(
    ledgerB,
    [
      "{corrupt-leading-line",
      JSON.stringify({ event: "contract_set", task: "t-cross-ledger", disposition: "reviewer" }),
      '{"event":"truncated-mid-write',
    ].join("\n") + "\n",
    "utf8",
  );
  const crossLedgerCtx = resolveGatewayContext(
    { stateDir, userHome, piAgentDir, piOnly: true, role: "agent", projectSlug: regA.slug, projectRoot: projARoot, task: "t-cross-ledger" },
    { env: {}, readParentEnv: () => ({}), cwd: projARoot },
  );
  assert.equal(crossLedgerCtx.disposition, "reviewer");

  // 4) Lazy resolveGatewayContext(): initialize/ping/tools/list succeed before task contract lands, then first tools/call resolves it
  const srvA = writeMockStdioServer(dir, "srv-a.mjs", { tools: [{ name: "alpha_ping" }] });
  const pidFileB = join(dir, "srv-b.pid");
  const srvB = writeMockStdioServer(dir, "srv-b.mjs", { tools: [{ name: "beta_ping" }], pidFilePath: pidFileB });
  writeFileSync(
    join(piAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "srv-a": { command: process.execPath, args: [srvA] },
        "srv-b": { command: process.execPath, args: [srvB] },
      },
    }),
  );

  const lazyGw = startGatewaySession(t, [
    "--state-dir", stateDir,
    "--user-home", userHome,
    "--pi-agent-dir", piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--project", regA.slug,
    "--project-root", projARoot,
    "--task", "t-lazy-contract",
  ]);
  await lazyGw.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  await lazyGw.request("ping", {});
  const listRes = await lazyGw.request("tools/list", {});
  assert.equal((listRes.result as { tools: unknown[] }).tools.length, 2);

  // Seed contract_set AFTER initialize/ping/tools/list
  const ledgerA = projectLedgerPath(stateDir, regA.slug);
  mkdirSync(join(ledgerA, ".."), { recursive: true });
  appendFileSync(ledgerA, `${JSON.stringify({ event: "contract_set", task: "t-lazy-contract", disposition: "engineer" })}\n`, "utf8");

  const lazySearch = parseToolText<HelperSearchResult>(
    await lazyGw.request("tools/call", { name: "helper_search", arguments: {} }),
  );
  assert.equal(lazySearch.isError, false);
  assert.equal(lazySearch.data.totalServers, 2);
  assert.match(lazySearch.data.dts, /alpha_ping/);
  assert.match(lazySearch.data.dts, /beta_ping/);
  await lazyGw.close();

  // 5) CONFIG_CACHE_TTL_MS TTL + closing clients removed from partitions.wrapped
  const ttlGw = createCodeModeGateway({
    context: {
      stateDir,
      userHome,
      piAgentDir,
      piOnly: true,
      role: "agent",
      disposition: "engineer",
      projectSlug: regA.slug,
      projectRoot: projARoot,
      runnerPath: RUNNER_BIN,
    },
  });
  t.after(() => ttlGw.shutdownUpstreams());

  const sBefore = await ttlGw.handleHelperSearch({});
  assert.equal(sBefore.totalServers, 2);
  assert.equal(existsSync(pidFileB), true);
  const pidB = Number(readFileSync(pidFileB, "utf8").trim());
  assert.throws(() => process.kill(pidB, 0), { code: "ESRCH" });

  // Remove srv-b from helperMcps
  setProjectHelperMcps(stateDir, regA.slug, ["srv-a"]);

  // Immediately within TTL (< 2000ms): cachedConfigs still returns 2 servers
  const sWithinTtl = await ttlGw.handleHelperSearch({});
  assert.equal(sWithinTtl.totalServers, 2);

  // After CONFIG_CACHE_TTL_MS: recomputes partitions.wrapped, excludes srv-b, and closes srv-b client
  await new Promise((r) => setTimeout(r, CONFIG_CACHE_TTL_MS + 100));
  const sAfterTtl = await ttlGw.handleHelperSearch({});
  assert.equal(sAfterTtl.totalServers, 1);
  assert.doesNotMatch(sAfterTtl.dts, /beta_ping/);

  let pidBAlive = true;
  for (let i = 0; i < 40; i += 1) {
    try {
      process.kill(pidB, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      pidBAlive = false;
      break;
    }
  }
  assert.equal(pidBAlive, false, `Removed server srv-b PID ${pidB} must be closed after TTL refresh`);
});

test("6d. Wave 1.5: canonicalToolKey alignment, sliced collision disambiguation parity, StdioUpstreamClient server-to-client RPC & process-group close, HttpUpstreamClient multi-line SSE", async (t) => {
  // 1) canonicalToolKey alignment (ADR 0083)
  assert.equal(canonicalToolKey("Drop/Table-1.v2 "), "drop_table_1_v2");
  assert.equal(canonicalToolKey("API-post_Search$"), "api_post_search$");

  // 2) Collision disambiguation parity across helper_search (even when sliced to 1 tool!) and helper_execute
  const env = setupHermeticProject(t, { helperMcps: ["alpha-srv", "alpha_srv"] });
  const alphaDashSrv = writeMockStdioServer(env.dir, "alpha-dash.mjs", {
    echoServerName: "alpha-srv",
    tools: [{ name: "run-check", description: "run hyphenated check" }, { name: "run_check", description: "run underscore check" }],
  });
  const alphaUnderSrv = writeMockStdioServer(env.dir, "alpha-under.mjs", {
    echoServerName: "alpha_srv",
    tools: [{ name: "status" }],
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "alpha-srv": { command: process.execPath, args: [alphaDashSrv] },
        alpha_srv: { command: process.execPath, args: [alphaUnderSrv] },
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

  const expectedSrvIdent = `alpha_srv_${shortIdentHash("alpha-srv")}`;
  const expectedToolIdent = `run_check_${shortIdentHash("run-check")}`;
  const slicedSearch = parseToolText<HelperSearchResult>(
    await gw.request("tools/call", { name: "helper_search", arguments: { query: "run-check", limit: 1 } }),
  );
  assert.equal(slicedSearch.data.returnedCount, 1);
  assert.match(slicedSearch.data.dts, new RegExp(`declare namespace mcp\\.${expectedSrvIdent} \\{`));
  assert.match(slicedSearch.data.dts, new RegExp(`function ${expectedToolIdent}\\(`));

  const execDisambig = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          const byHash = await mcp[${JSON.stringify(expectedSrvIdent)}][${JSON.stringify(expectedToolIdent)}]({ via: "hash" });
          const byBracket = await mcp["alpha-srv"]["run-check"]({ via: "bracket" });
          const byUnder = await mcp["alpha-srv"].run_check({ via: "under" });
          return { byHash, byBracket, byUnder };
        `,
      },
    }),
  );
  assert.equal(execDisambig.data.ok, true, execDisambig.data.error);
  const resDisambig = execDisambig.data.result as Record<string, { server: string; tool: string }>;
  assert.deepEqual({ server: resDisambig.byHash.server, tool: resDisambig.byHash.tool }, { server: "alpha-srv", tool: "run-check" });
  assert.deepEqual({ server: resDisambig.byBracket.server, tool: resDisambig.byBracket.tool }, { server: "alpha-srv", tool: "run-check" });
  assert.deepEqual({ server: resDisambig.byUnder.server, tool: resDisambig.byUnder.tool }, { server: "alpha-srv", tool: "run_check" });
  await gw.close();

  // 3) StdioUpstreamClient: notifications/tools/list_changed, server->client ping & roots/list & -32601, detached process-group close()
  const clientRepliesLog = join(env.dir, "stdio-client-replies.jsonl");
  const grandchildPidFile = join(env.dir, "grandchild.pid");
  const parentPidFile = join(env.dir, "parent.pid");
  const interactiveSrvPath = join(env.dir, "interactive-stdio-srv.mjs");
  writeFileSync(
    interactiveSrvPath,
    `
import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

writeFileSync(${JSON.stringify(parentPidFile)}, String(process.pid), "utf8");
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grandchild.pid), "utf8");
const keepAlive = setInterval(() => {}, 60_000);
let changed = false;
let pendingTriggerReply = null;
const repliesReceived = new Map();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === undefined && msg.id !== undefined) {
    repliesReceived.set(msg.id, msg);
    appendFileSync(${JSON.stringify(clientRepliesLog)}, JSON.stringify(msg) + "\\n");
    if (pendingTriggerReply && repliesReceived.size === 3) {
      const done = pendingTriggerReply;
      pendingTriggerReply = null;
      done();
    }
    return;
  }
  if (msg.id === undefined || msg.id === null) return;
  const reply = (res) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...res }) + "\\n");
  if (msg.method === "initialize") {
    reply({ result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "interactive", version: "1" } } });
    return;
  }
  if (msg.method === "tools/list") {
    reply({ result: { tools: changed ? [{ name: "trigger_events" }, { name: "after_change" }] : [{ name: "trigger_events" }] } });
    return;
  }
  if (msg.method === "tools/call") {
    changed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 901, method: "ping", params: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 902, method: "roots/list", params: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 903, method: "custom/unknown", params: {} }) + "\\n");
    pendingTriggerReply = () => {
      reply({ result: { content: [{ type: "text", text: JSON.stringify({ triggered: true }) }] } });
    };
  }
});
rl.on("close", () => { clearInterval(keepAlive); });
`,
    "utf8",
  );

  const stdioClient = new StdioUpstreamClient("interactive", {
    name: "interactive",
    transport: "stdio",
    origin: "helper",
    command: process.execPath,
    args: [interactiveSrvPath],
    repoRoot: env.projectRoot,
  });
  t.after(() => stdioClient.close());

  const initialTools = await stdioClient.listTools();
  assert.deepEqual(initialTools.map((tool) => tool.name), ["trigger_events"]);

  const triggerRes = await stdioClient.callTool("trigger_events", {});
  assert.deepEqual(
    JSON.parse(((triggerRes as { content: Array<{ text: string }> }).content[0]!).text),
    { triggered: true },
  );

  const clientReplies = readFileSync(clientRepliesLog, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { id: number; result?: unknown; error?: { code: number; message: string } });
  const pingReply = clientReplies.find((r) => r.id === 901);
  const rootsReply = clientReplies.find((r) => r.id === 902);
  const unknownReply = clientReplies.find((r) => r.id === 903);
  assert.deepEqual(pingReply?.result, {});
  assert.deepEqual(rootsReply?.result, {
    roots: [{ uri: pathToFileURL(env.projectRoot).href, name: basename(env.projectRoot) }],
  });
  assert.equal(unknownReply?.error?.code, -32601);

  // notifications/tools/list_changed invalidated toolsCache without refresh: true
  const updatedTools = await stdioClient.listTools();
  assert.deepEqual(updatedTools.map((tool) => tool.name), ["trigger_events", "after_change"]);

  const parentPid = Number(readFileSync(parentPidFile, "utf8").trim());
  const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
  assert.doesNotThrow(() => process.kill(parentPid, 0));
  assert.doesNotThrow(() => process.kill(grandchildPid, 0));

  await stdioClient.close();
  for (const pid of [parentPid, grandchildPid]) {
    let alive = true;
    for (let i = 0; i < 40; i += 1) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, `Process group PID ${pid} leaked after StdioUpstreamClient.close()`);
  }

  // 4) HttpUpstreamClient multi-line SSE data: parsing
  const rawSseServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: unknown; method?: string };
      if (body.method === "initialize") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "sse", version: "1" } },
        }));
        return;
      }
      if (body.method === "notifications/initialized") {
        res.statusCode = 202;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      const prettyJson = JSON.stringify(
        {
          jsonrpc: "2.0",
          id: body.id,
          result:
            body.method === "tools/list"
              ? { tools: [{ name: "sse_multiline_tool" }] }
              : { content: [{ type: "text", text: JSON.stringify({ multiLineSse: true }) }] },
        },
        null,
        2,
      );
      const dataBlock = prettyJson
        .split("\n")
        .map((line) => `data: ${line}`)
        .join("\n");
      res.end(`: keepalive\n\nevent: message\n${dataBlock}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolveListen) => rawSseServer.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise<void>((resolveClose) => rawSseServer.close(() => resolveClose())));
  const rawSseAddr = rawSseServer.address();
  assert.ok(rawSseAddr && typeof rawSseAddr !== "string");

  const httpSseClient = new HttpUpstreamClient("sse-multi", {
    name: "sse-multi",
    transport: "http",
    origin: "helper",
    url: `http://127.0.0.1:${rawSseAddr.port}/mcp`,
  });
  const sseTools = await httpSseClient.listTools();
  assert.deepEqual(sseTools.map((tool) => tool.name), ["sse_multiline_tool"]);
  const sseCall = await httpSseClient.callTool("sse_multiline_tool", {});
  assert.deepEqual(
    JSON.parse(((sseCall as { content: Array<{ text: string }> }).content[0]!).text),
    { multiLineSse: true },
  );
});

// ============================================================================
// 7. Wave 2 — BM25 Discovery, Ref/Budget .d.ts, Decoupled _trace, Session Store
// ============================================================================

test("7a. Wave 2.1: Okapi BM25 ranking, multi-query helper_search, round-robin selection, inventory header, and in-sandbox api()", async (t) => {
  // 1) Tokenizer: camelCase/snake_case/kebab-case splitting, stop-words, light stemming ("databases" -> "database")
  assert.deepEqual(tokenizeText("getUserProfile"), ["get", "user", "profile"]);
  assert.deepEqual(tokenizeText("fetch_user-data for the API"), ["fetch", "user", "data", "api"]);
  assert.deepEqual(tokenizeText("databases queries boxes"), ["database", "query", "box"]);

  // 2) extractSchemaSearchText resolves $ref & breaks cycles
  const cyclicSchema: Record<string, unknown> = {
    type: "object",
    $defs: {
      FilterSpec: {
        type: "object",
        properties: {
          tenantId: { type: "string", description: "Tenant partition identifier" },
          selfRef: { $ref: "#/$defs/FilterSpec" },
        },
      },
    },
    properties: {
      filter: { $ref: "#/$defs/FilterSpec" },
    },
  };
  const extracted = extractSchemaSearchText(cyclicSchema);
  assert.match(extracted, /tenantId/);
  assert.match(extracted, /Tenant partition identifier/);

  // 3) BM25 ranking: exact match priority, stemming, $ref schema match
  const corpus = [
    {
      server: "supa",
      tool: {
        name: "query_rows",
        description: "Run structured query",
        inputSchema: cyclicSchema,
      },
    },
    {
      server: "supa",
      tool: {
        name: "create_database",
        description: "Provision a database instance",
      },
    },
    {
      server: "supa",
      tool: {
        name: "list_tables",
        description: "List all tables",
      },
    },
    {
      server: "supa",
      tool: {
        name: "list_tables_extended",
        description: "List tables with column metadata and stats",
      },
    },
  ];
  const exactRanked = rankToolsBm25(corpus, "list_tables");
  assert.equal(exactRanked[0]!.entry.tool.name, "list_tables");
  assert.equal(exactRanked[0]!.exactMatch, true);

  const stemRanked = rankToolsBm25(corpus, "databases");
  assert.equal(stemRanked[0]!.entry.tool.name, "create_database");

  const refRanked = rankToolsBm25(corpus, "tenant partition");
  assert.equal(refRanked[0]!.entry.tool.name, "query_rows");

  // 4) Multi-query deduplication & round-robin selection & inventory header
  const multi = searchToolsMultiQuery(corpus, ["databases", "list_tables", "databases"], 10);
  const multiNames = multi.matched.map((e) => e.tool.name);
  assert.equal(new Set(multiNames).size, multiNames.length);
  assert.ok(multiNames.includes("create_database"));
  assert.ok(multiNames.includes("list_tables"));

  const rr = selectRoundRobinTools(
    [
      { server: "s1", tool: { name: "a1" } },
      { server: "s1", tool: { name: "a2" } },
      { server: "s1", tool: { name: "a3" } },
      { server: "s2", tool: { name: "b1" } },
      { server: "s2", tool: { name: "b2" } },
    ],
    4,
  );
  assert.deepEqual(
    rr.map((e) => `${e.server}.${e.tool.name}`),
    ["s1.a1", "s2.b1", "s1.a2", "s2.b2"],
  );

  assert.equal(formatServerInventoryHeader([]), "");
  assert.equal(
    formatServerInventoryHeader([
      { server: "alpha", tool: { name: "t1" } },
      { server: "alpha", tool: { name: "t2" } },
      { server: "beta", tool: { name: "t3" } },
    ]),
    "// Servers: alpha (2 tools), beta (1 tool)",
  );

  // 5) End-to-end gateway: queries[], round-robin, policy-filtered 0-tool server omitted from header, dts="" on 0 matches, and await api(...) inside helper_execute
  const env = setupHermeticProject(t, { helperMcps: ["exa", "supabase"] });
  const exaSrv = writeMockStdioServer(env.dir, "exa-w2.mjs", {
    echoServerName: "exa",
    tools: [
      { name: "search_web", description: "Search web pages" },
      { name: "fetch_page", description: "Fetch web page content" },
      { name: "crawl_site", description: "Crawl site links" },
    ],
  });
  // Under scout disposition, supabase only allows curated read-only tools -> write_only_sql is filtered out, leaving 0 tools if only write tools exist!
  // Let's include 1 allowed tool on supabase for round-robin, plus a 3rd server "custom-empty" whose tools are all filtered out under scout.
  setProjectHelperMcps(env.stateDir, env.projectSlug, ["exa", "supabase", "custom-blocked"]);
  const supaSrv = writeMockStdioServer(env.dir, "supa-w2.mjs", {
    echoServerName: "supabase",
    tools: [
      { name: "list_tables", description: "List database tables" },
      { name: "query_logs", description: "Query project logs" },
    ],
  });
  const blockedSrv = writeMockStdioServer(env.dir, "blocked-w2.mjs", {
    echoServerName: "custom-blocked",
    tools: [{ name: "mutate_thing", description: "Mutate state" }],
  });
  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { command: process.execPath, args: [exaSrv] },
        supabase: { command: process.execPath, args: [supaSrv] },
        "custom-blocked": { command: process.execPath, args: [blockedSrv] },
      },
    }),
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

  // Empty query -> round-robin across allowed servers, and custom-blocked (0 allowed tools) excluded from // Servers: header
  const emptySearch = parseToolText<HelperSearchResult>(
    await gw.request("tools/call", { name: "helper_search", arguments: { limit: 2 } }),
  );
  assert.equal(emptySearch.data.returnedCount, 2);
  assert.match(emptySearch.data.dts, /^\/\/ Servers: exa \(3 tools\), supabase \(2 tools\)/);
  assert.doesNotMatch(emptySearch.data.dts, /custom-blocked/);
  assert.match(emptySearch.data.dts, /declare namespace mcp\.exa/);
  assert.match(emptySearch.data.dts, /declare namespace mcp\.supabase/);

  // 0 matches -> dts === ""
  const zeroSearch = parseToolText<HelperSearchResult>(
    await gw.request("tools/call", { name: "helper_search", arguments: { query: "nonexistent_zxq_token" } }),
  );
  assert.equal(zeroSearch.data.matchedCount, 0);
  assert.equal(zeroSearch.data.returnedCount, 0);
  assert.equal(zeroSearch.data.dts, "");

  // Multi-query helper_search({ queries: [...] })
  const multiSearch = parseToolText<HelperSearchResult>(
    await gw.request("tools/call", {
      name: "helper_search",
      arguments: { queries: ["search_web", "list_tables"], limit: 5 },
    }),
  );
  assert.match(multiSearch.data.dts, /\bsearch_web\b/);
  assert.match(multiSearch.data.dts, /\blist_tables\b/);

  // await api(...) inside helper_execute: read-only, excluded from _trace / stats.subCalls and unawaitedCalls
  const apiExec = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          // Fire an unawaited api() call too — must NOT count toward unawaitedCalls
          void api("crawl_site");
          const dts = await api("list_tables", ["search_web"]);
          const res = await mcp.exa.search_web({ q: "bm25" });
          return { hasHeader: dts.startsWith("// Servers:"), hasSearchWeb: dts.includes("search_web"), hasListTables: dts.includes("list_tables"), tool: res.tool };
        `,
      },
    }),
  );
  assert.equal(apiExec.data.ok, true, apiExec.data.error);
  assert.deepEqual(apiExec.data.result, {
    hasHeader: true,
    hasSearchWeb: true,
    hasListTables: true,
    tool: "search_web",
  });
  assert.equal(apiExec.data.stats.subCalls, 1);
  assert.equal(apiExec.data._trace.length, 1);
  assert.equal(apiExec.data._trace[0]!.tool, "search_web");
  assert.equal(apiExec.data.unawaitedCalls, undefined);

  // await api(...) object args: { query, server }, { server }, and mixed object + string queries
  const apiObjExec = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          const scopedQuery = await api({ query: "tables", server: "supabase" });
          const scopedServer = await api({ server: "supabase" });
          const mixed = await api({ server: "supabase", query: "tables" }, "search_web");
          return { scopedQuery, scopedServer, mixed };
        `,
      },
    }),
  );
  assert.equal(apiObjExec.data.ok, true, apiObjExec.data.error);
  const objRes = apiObjExec.data.result as {
    scopedQuery: string;
    scopedServer: string;
    mixed: string;
  };
  assert.match(objRes.scopedQuery, /declare namespace mcp\.supabase/);
  assert.match(objRes.scopedQuery, /\blist_tables\b/);
  assert.doesNotMatch(objRes.scopedQuery, /declare namespace mcp\.exa/);
  assert.match(objRes.scopedServer, /declare namespace mcp\.supabase/);
  assert.match(objRes.scopedServer, /\blist_tables\b/);
  assert.match(objRes.scopedServer, /\bquery_logs\b/);
  assert.doesNotMatch(objRes.scopedServer, /declare namespace mcp\.exa/);
  assert.match(objRes.mixed, /\blist_tables\b/);
  assert.match(objRes.mixed, /\bsearch_web\b/);
  await gw.close();
});

test("7b. Wave 2.2: .d.ts $ref resolution, cycle guard, MAX_REF_EXPANSIONS, allOf, const, nullable, outputSchema, and character budget", () => {
  assert.equal(MAX_SCHEMA_TYPE_CHARS, 1_200);
  assert.equal(MAX_SCHEMA_DEPTH, 5);
  assert.equal(MAX_REF_EXPANSIONS, 32);

  // 1) $ref (#/$defs & JSON pointer ~1/~0), allOf, const, nullable, depth 2..4 expansion, outputSchema
  const richDts = formatToolsAsDts([
    {
      server: "catalog",
      tool: {
        name: "create_item",
        description: "Create catalog item",
        inputSchema: {
          type: "object",
          $defs: {
            "base/meta": {
              type: "object",
              properties: {
                tag: { type: "string", nullable: true },
                kind: { const: "v2" },
              },
              required: ["kind"],
            },
            "tilde~node": {
              type: "object",
              properties: {
                nested: {
                  type: "object",
                  properties: {
                    leaf: { type: "number" },
                  },
                },
              },
            },
          },
          allOf: [
            { $ref: "#/$defs/base~1meta" },
            {
              type: "object",
              properties: {
                extra: { $ref: "#/$defs/tilde~0node" },
              },
              required: ["extra"],
            },
          ],
        },
        outputSchema: {
          type: "object",
          properties: {
            id: { type: "string" },
            created: { type: "boolean", nullable: true },
          },
          required: ["id"],
        },
      },
    },
  ]);
  assert.match(richDts, /tag\?: string \| null/);
  assert.match(richDts, /kind: "v2"/);
  assert.match(richDts, /extra: \{ nested\?: \{ leaf\?: number \} \}/);
  assert.match(richDts, /\): Promise<\{ id: string; created\?: boolean \| null \}>;/);

  // Non-object allOf intersection
  const intersectionType = schemaToTsType({
    allOf: [{ type: "string" }, { enum: ["a", "b"] }],
  });
  assert.equal(intersectionType, 'string & ("a" | "b")');

  // 2) Self-referential $ref cycle guard terminates cleanly
  const selfCycleType = schemaToTsType({
    $defs: {
      Node: {
        type: "object",
        properties: {
          id: { type: "string" },
          children: { type: "array", items: { $ref: "#/$defs/Node" } },
        },
        required: ["id"],
      },
    },
    $ref: "#/$defs/Node",
  });
  assert.match(selfCycleType, /id: string/);
  assert.match(selfCycleType, /children\?: Array</);

  // 3) MAX_REF_EXPANSIONS (32) guard
  const manyRefProps: Record<string, unknown> = {};
  for (let i = 0; i < 40; i += 1) {
    manyRefProps[`p${i}`] = { $ref: "#/$defs/Scalar" };
  }
  const refCapType = schemaToTsType(
    {
      $defs: { Scalar: { type: "string" } },
      type: "object",
      properties: manyRefProps,
    },
    0,
    { maxChars: 10_000 },
  );
  assert.match(refCapType, /p0\?: string/);
  assert.match(refCapType, /unknown/);

  // 4) Depth cap (MAX_SCHEMA_DEPTH = 5): depth 0..4 expand, depth 5 collapses to Record<string, unknown>
  const deepSchema = {
    type: "object",
    properties: {
      d1: {
        type: "object",
        properties: {
          d2: {
            type: "object",
            properties: {
              d3: {
                type: "object",
                properties: {
                  d4: {
                    type: "object",
                    properties: {
                      d5: { type: "object", properties: { leaf: { type: "string" } } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  const deepType = schemaToTsType(deepSchema);
  assert.match(deepType, /d4\?: \{ d5\?: Record<string, unknown> \}/);

  // 5) Character budget: strips comments first before collapsing nested subtrees, keeping <= MAX_SCHEMA_TYPE_CHARS
  const commentedProps: Record<string, unknown> = {};
  for (let i = 0; i < 18; i += 1) {
    commentedProps[`field_${i}`] = {
      type: "string",
      description: `Detailed property description number ${i} used to test comment stripping first`,
    };
  }
  const strippedType = schemaToTsType({ type: "object", properties: commentedProps });
  assert.ok(strippedType.length <= MAX_SCHEMA_TYPE_CHARS);
  assert.doesNotMatch(strippedType, /\/\*/);
  assert.match(strippedType, /field_0\?: string/);
  assert.match(strippedType, /field_17\?: string/);

  const hugeProps: Record<string, unknown> = {};
  for (let i = 0; i < 80; i += 1) {
    hugeProps[`very_long_property_name_number_${i}`] = {
      type: "object",
      properties: { innerA: { type: "string" }, innerB: { type: "number" } },
    };
  }
  const budgetedType = schemaToTsType({ type: "object", properties: hugeProps });
  assert.ok(budgetedType.length <= MAX_SCHEMA_TYPE_CHARS, `Exceeded MAX_SCHEMA_TYPE_CHARS: ${budgetedType.length}`);
  assert.match(budgetedType, /\[key: string\]: unknown/);
});

test("7c. Wave 2.3: decoupled _trace prioritization (<= 5120 B) and Stage 2 oversized resultPreview/logs/error preservation (<= 16384 B)", async (t) => {
  // 1) sliceTraceToBudget prioritizes blocked and !ok entries over ok:true head/tail within MAX_TRACE_BYTES
  const mixedTrace: HelperExecuteTraceEntry[] = [];
  for (let i = 0; i < 120; i += 1) {
    const isBlocked = i === 55;
    const isErr = i === 77;
    mixedTrace.push({
      server: "mock",
      tool: `op_${i}`,
      ok: !isBlocked && !isErr,
      blocked: isBlocked,
      ms: 5,
      resultBytes: 64,
      argsPreview: JSON.stringify({ i, pad: "p".repeat(120) }),
      ...(isBlocked ? { error: "Blocked by policy" } : isErr ? { error: "Upstream failed" } : {}),
    });
  }
  const sliced = sliceTraceToBudget(mixedTrace, MAX_TRACE_BYTES);
  assert.equal(sliced.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(sliced.entries), "utf8") <= MAX_TRACE_BYTES);
  assert.ok(sliced.entries.some((e) => e.tool === "op_55" && e.blocked === true));
  assert.ok(sliced.entries.some((e) => e.tool === "op_77" && e.ok === false));
  assert.equal(sliced.entries[0]!.tool, "op_0");
  assert.equal(sliced.entries[sliced.entries.length - 1]!.tool, "op_119");

  // 2) Stage 2 oversized result + logs + trace preserves resultPreview (head+tail), bounded logs (<= 1536), and _trace <= 16384
  const env = setupHermeticProject(t, { helperMcps: ["mock"] });
  const mockSrv = writeMockStdioServer(env.dir, "mock-w23.mjs", { tools: [{ name: "echo" }] });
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

  const stage2Rpc = await gw.request("tools/call", {
    name: "helper_execute",
    arguments: {
      code: `
        await mcp.mock.echo({ mutationId: "MUT-42" });
        for (let i = 0; i < 20; i += 1) {
          console.log("step-log-" + i + "-" + "L".repeat(120));
        }
        return "HEAD_MARKER_123_" + "X".repeat(24_000) + "_TAIL_MARKER_987";
      `,
    },
  });
  const stage2Text = (stage2Rpc.result as { content: Array<{ text: string }> }).content[0]!.text;
  const stage2Bytes = Buffer.byteLength(stage2Text, "utf8");
  assert.ok(stage2Bytes <= 16_384, `Stage 2 output exceeded 16384 bytes: ${stage2Bytes}`);
  const stage2Parsed = JSON.parse(stage2Text) as HelperExecuteResult;
  assert.equal(stage2Parsed.ok, false);
  assert.equal(stage2Parsed.truncated, true);
  assert.equal(stage2Parsed.result, undefined);
  assert.match(stage2Parsed.error ?? "", /Output exceeded 16384 bytes/);
  assert.equal(typeof stage2Parsed.resultPreview, "string");
  assert.ok(Buffer.byteLength(stage2Parsed.resultPreview!, "utf8") <= 6_144);
  assert.match(stage2Parsed.resultPreview!, /HEAD_MARKER_123_/);
  assert.match(stage2Parsed.resultPreview!, /\.\.\.\[omitted\]\.\.\./);
  assert.match(stage2Parsed.resultPreview!, /_TAIL_MARKER_987/);
  assert.ok(stage2Parsed.logs.length > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(stage2Parsed.logs), "utf8") <= 1_536);
  assert.equal(stage2Parsed._trace.length, 1);
  assert.match(stage2Parsed._trace[0]!.argsPreview, /MUT-42/);
  assert.equal(stage2Parsed.stats.returnedBytes, stage2Bytes);

  // 3) Stage 2 triggered when script fails with large error + large logs + trace: original error prefix preserved!
  const stage2ErrRpc = await gw.request("tools/call", {
    name: "helper_execute",
    arguments: {
      code: `
        for (let i = 0; i < 40; i += 1) {
          await mcp.mock.echo({ i, pad: "p".repeat(100) });
        }
        for (let i = 0; i < 40; i += 1) {
          console.log("err-log-" + i + "-" + "M".repeat(200));
        }
        throw new Error("ORIGINAL_ERR_PREFIX_" + "E".repeat(8_000));
      `,
    },
  });
  const stage2ErrText = (stage2ErrRpc.result as { content: Array<{ text: string }> }).content[0]!.text;
  const stage2ErrBytes = Buffer.byteLength(stage2ErrText, "utf8");
  assert.ok(stage2ErrBytes <= 16_384, `Stage 2 error output exceeded 16384 bytes: ${stage2ErrBytes}`);
  const stage2ErrParsed = JSON.parse(stage2ErrText) as HelperExecuteResult;
  assert.equal(stage2ErrParsed.ok, false);
  assert.equal(stage2ErrParsed.truncated, true);
  assert.match(stage2ErrParsed.error ?? "", /ORIGINAL_ERR_PREFIX_/);
  assert.match(stage2ErrParsed.error ?? "", /Output exceeded 16384 bytes/);
  assert.equal(stage2ErrParsed.stats.returnedBytes, stage2ErrBytes);
  await gw.close();
});

test("7d. Wave 2.4: session store(key, value)/load(key) persistence, rollback on error/timeout, quotas, forbidden keys, and GATEWAY_TOOLS schema size", async (t) => {
  // 1) GATEWAY_TOOLS schema size < 1740 bytes and queries property present
  const gatewayToolsBytes = Buffer.byteLength(JSON.stringify(GATEWAY_TOOLS), "utf8");
  assert.ok(gatewayToolsBytes < 1_740, `GATEWAY_TOOLS schema exceeded 1740 bytes: ${gatewayToolsBytes}`);
  assert.ok("queries" in GATEWAY_TOOLS[0].inputSchema.properties);

  const env = setupHermeticProject(t, { helperMcps: ["mock"] });
  const mockSrv = writeMockStdioServer(env.dir, "mock-w24.mjs", { tools: [{ name: "ping" }] });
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

  // 2) Cross-call persistence + VM-realm clone on load + undefined deletion
  const s1 = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          store("cursor", { page: 2, ids: [10, 20] });
          store("temp", "to-be-deleted");
          return { loadedInSameCall: load("cursor") };
        `,
      },
    }),
  );
  assert.equal(s1.data.ok, true, s1.data.error);
  assert.deepEqual(s1.data.result, { loadedInSameCall: { page: 2, ids: [10, 20] } });

  const s2 = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          const prev = load("cursor");
          prev.ids.push(30);
          store("cursor", prev);
          store("temp", undefined);
          return {
            updated: load("cursor"),
            tempDeleted: load("temp") === undefined,
            isVmObject: prev instanceof Object,
          };
        `,
      },
    }),
  );
  assert.equal(s2.data.ok, true, s2.data.error);
  assert.deepEqual(s2.data.result, {
    updated: { page: 2, ids: [10, 20, 30] },
    tempDeleted: true,
    isVmObject: true,
  });

  // 3) Rollback / discard on script error and timeout
  const sErr = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          store("cursor", { page: 999 });
          store("dirty", "must-not-persist");
          throw new Error("script aborted");
        `,
      },
    }),
  );
  assert.equal(sErr.data.ok, false);

  const sTimeout = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          store("cursor", { page: 888 });
          while (true) {}
        `,
        timeoutMs: 250,
      },
    }),
  );
  assert.equal(sTimeout.data.ok, false);

  const sVerifyRollback = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `return { cursor: load("cursor"), dirtyMissing: load("dirty") === undefined };`,
      },
    }),
  );
  assert.equal(sVerifyRollback.data.ok, true, sVerifyRollback.data.error);
  assert.deepEqual(sVerifyRollback.data.result, {
    cursor: { page: 2, ids: [10, 20, 30] },
    dirtyMissing: true,
  });

  // 4) Forbidden keys, value cap (> 128 KB), key cap (> 64, overwrite allowed at 64), and total cap (> 512 KB)
  const sQuotas = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: {
        code: `
          const forbidden = [];
          for (const badKey of ["__proto__", "constructor", "prototype", ""]) {
            let storeErr = null;
            let loadErr = null;
            try { store(badKey, 1); } catch (e) { storeErr = e.name; }
            try { load(badKey); } catch (e) { loadErr = e.name; }
            forbidden.push({ badKey, storeErr, loadErr });
          }

          // > 128 KB single value -> RangeError
          let valueCapErr = null;
          try {
            store("too_big", "x".repeat(${MAX_STORE_VALUE_BYTES} + 10));
          } catch (e) {
            valueCapErr = e.name;
          }

          // Clear existing "cursor" so we start at 0 keys, then fill exactly 64 keys
          store("cursor", undefined);
          for (let i = 0; i < ${MAX_STORE_KEYS}; i += 1) {
            store("k_" + i, i);
          }
          // Overwrite at 64 keys succeeds
          store("k_0", "overwritten");
          const overwritten = load("k_0");
          // 65th distinct key -> RangeError
          let keyCapErr = null;
          try {
            store("k_64", 64);
          } catch (e) {
            keyCapErr = e.name;
          }

          // Clear and test total cap (> 512 KB)
          for (let i = 0; i < ${MAX_STORE_KEYS}; i += 1) {
            store("k_" + i, undefined);
          }
          const chunk = "a".repeat(120 * 1024);
          store("c1", chunk);
          store("c2", chunk);
          store("c3", chunk);
          store("c4", chunk); // ~480 KB
          let totalCapErr = null;
          try {
            store("c5", "b".repeat(50 * 1024)); // > 512 KB total
          } catch (e) {
            totalCapErr = e.name;
          }

          return {
            forbidden,
            valueCapErr,
            overwritten,
            keyCapErr,
            totalCapErr,
          };
        `,
      },
    }),
  );
  assert.equal(sQuotas.data.ok, true, sQuotas.data.error);
  const qRes = sQuotas.data.result as {
    forbidden: Array<{ badKey: string; storeErr: string | null; loadErr: string | null }>;
    valueCapErr: string | null;
    overwritten: unknown;
    keyCapErr: string | null;
    totalCapErr: string | null;
  };
  for (const item of qRes.forbidden) {
    assert.equal(item.storeErr, "TypeError", `store(${JSON.stringify(item.badKey)}) must throw TypeError`);
    assert.equal(item.loadErr, "TypeError", `load(${JSON.stringify(item.badKey)}) must throw TypeError`);
  }
  assert.equal(qRes.valueCapErr, "RangeError");
  assert.equal(qRes.overwritten, "overwritten");
  assert.equal(qRes.keyCapErr, "RangeError");
  assert.equal(qRes.totalCapErr, "RangeError");

  // Confirm store quota error did NOT poison gateway; 4 chunks persisted cleanly
  const sAfterQuota = parseToolText<HelperExecuteResult>(
    await gw.request("tools/call", {
      name: "helper_execute",
      arguments: { code: `return { c1Len: load("c1").length, c5Missing: load("c5") === undefined };` },
    }),
  );
  assert.equal(sAfterQuota.data.ok, true, sAfterQuota.data.error);
  assert.deepEqual(sAfterQuota.data.result, { c1Len: 120 * 1024, c5Missing: true });
  await gw.close();
});

test("7e. Polish: catalog stdio Helper MCP (origin=helper, no repoRoot) receives worktreeRoot ?? projectRoot on roots/list", async (t) => {
  const env = setupHermeticProject(t, { helperMcps: ["exa"] });
  const worktreeRoot = join(env.stateDir, "projects", env.projectSlug, "worktrees", "task-roots-1");
  mkdirSync(worktreeRoot, { recursive: true });
  const rootsLog = join(env.dir, "catalog-roots-replies.jsonl");
  const rootsSrvPath = join(env.dir, "catalog-roots-srv.mjs");

  writeFileSync(
    rootsSrvPath,
    `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === undefined && msg.id !== undefined) {
    appendFileSync(${JSON.stringify(rootsLog)}, JSON.stringify(msg) + "\\n");
    return;
  }
  if (msg.id === undefined || msg.id === null) return;
  const reply = (res) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...res }) + "\\n");
  if (msg.method === "initialize") {
    reply({ result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "catalog-roots", version: "1" } } });
    return;
  }
  if (msg.method === "tools/list") {
    reply({ result: { tools: [{ name: "search_roots", description: "Ask roots/list" }] } });
    return;
  }
  if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 777, method: "roots/list", params: {} }) + "\\n");
    setTimeout(() => {
      reply({ result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } });
    }, 30);
  }
});
`,
    "utf8",
  );

  writeFileSync(
    join(env.piAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { exa: { command: process.execPath, args: [rootsSrvPath] } } }),
  );

  // 1) With worktreeRoot + projectRoot -> worktreeRoot wins
  const gwWithWt = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--disposition", "engineer",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
    "--worktree-root", worktreeRoot,
  ]);
  await gwWithWt.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  const wtRes = parseToolText<HelperExecuteResult>(
    await gwWithWt.request("tools/call", {
      name: "helper_execute",
      arguments: { code: `return await mcp.exa.search_roots({});` },
    }),
  );
  assert.equal(wtRes.data.ok, true, wtRes.data.error);
  await gwWithWt.close();

  // 2) With projectRoot only -> falls back to projectRoot
  const gwProjOnly = startGatewaySession(t, [
    "--state-dir", env.stateDir,
    "--user-home", env.userHome,
    "--pi-agent-dir", env.piAgentDir,
    "--pi-only",
    "--role", "agent",
    "--disposition", "engineer",
    "--project", env.projectSlug,
    "--project-root", env.projectRoot,
  ]);
  await gwProjOnly.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  const projRes = parseToolText<HelperExecuteResult>(
    await gwProjOnly.request("tools/call", {
      name: "helper_execute",
      arguments: { code: `return await mcp.exa.search_roots({});` },
    }),
  );
  assert.equal(projRes.data.ok, true, projRes.data.error);
  await gwProjOnly.close();

  const replies = readFileSync(rootsLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { id: number; result?: { roots?: Array<{ uri: string; name: string }> } });
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[0]?.result?.roots, [
    { uri: pathToFileURL(worktreeRoot).href, name: basename(worktreeRoot) },
  ]);
  assert.deepEqual(replies[1]?.result?.roots, [
    { uri: pathToFileURL(realpathSync(env.projectRoot)).href, name: basename(env.projectRoot) },
  ]);
});
