import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import {
  DAEMON_WS_IDLE_TIMEOUT_MS,
  closeDaemonWsPool,
  createWsReviveDaemonBridge,
  daemonClientIdForHome,
  daemonWsRequestPayload,
  fetchAgentViaWs,
  getDaemonWsPoolSize,
  importAgentViaWs,
  resumeAgentViaWs,
  setDaemonWsIdleTimeoutMs,
} from "../plugin/server/daemon-cli.ts";
import { disposeDir, makeTempDir, repoRoot } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function decodeWsFrames(buffer: Buffer): { texts: string[]; closed: boolean; rest: Buffer } {
  const texts: string[] = [];
  let closed = false;
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset]! & 0x0f;
    const masked = (buffer[offset + 1]! & 0x80) !== 0;
    let length = buffer[offset + 1]! & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLength = masked ? 4 : 0;
    if (cursor + maskLength + length > buffer.length) break;
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
    cursor += maskLength;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (mask !== null) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]!;
    if (opcode === 0x1) texts.push(payload.toString("utf8"));
    if (opcode === 0x8) closed = true;
    offset = cursor + length;
  }
  return { texts, closed, rest: buffer.subarray(offset) };
}

function encodeWsText(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const frame = payload.length < 126 ? Buffer.allocUnsafe(2 + payload.length) : Buffer.allocUnsafe(4 + payload.length);
  frame[0] = 0x81;
  if (payload.length < 126) {
    frame[1] = payload.length;
    payload.copy(frame, 2);
  } else {
    frame[1] = 126;
    frame.writeUInt16BE(payload.length, 2);
    payload.copy(frame, 4);
  }
  return frame;
}

interface PoolTestDaemon {
  home: string;
  port: number;
  connectionsOpened: () => number;
  hellos: Array<Record<string, unknown>>;
  frames: Array<{ type: string; message: Record<string, unknown> }>;
  clientCloseFrames: () => number;
  closeActiveSockets: () => void;
  writePidFile: (pid: number | undefined, portOverride?: number) => void;
}

async function startPoolTestDaemon(
  t: TestContext,
  options: {
    helloDelayMs?: number;
    pid?: number;
    reply: (message: Record<string, unknown>, socket: Duplex, send: (msg: Record<string, unknown>) => void) => void | Promise<void>;
  },
): Promise<PoolTestDaemon> {
  let connections = 0;
  let closeFrames = 0;
  const hellos: Array<Record<string, unknown>> = [];
  const frames: Array<{ type: string; message: Record<string, unknown> }> = [];
  const sockets = new Set<Duplex>();

  const server = createServer();
  server.on("upgrade", (req, socket) => {
    connections += 1;
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    let pending: Buffer = Buffer.alloc(0);
    const send = (msg: Record<string, unknown>) => {
      if (!socket.destroyed) {
        socket.write(encodeWsText(JSON.stringify({ type: "session", message: msg })));
      }
    };
    socket.on("data", (chunk: Buffer) => {
      const decoded = decodeWsFrames(Buffer.concat([pending, chunk]));
      pending = decoded.rest;
      for (const text of decoded.texts) {
        const envelope = JSON.parse(text) as Record<string, unknown>;
        if (envelope.type === "hello") {
          hellos.push(envelope);
          const emitServerInfo = () => {
            send({ type: "status", payload: { status: "server_info" } });
          };
          if (options.helloDelayMs && options.helloDelayMs > 0) {
            setTimeout(emitServerInfo, options.helloDelayMs).unref();
          } else {
            emitServerInfo();
          }
          continue;
        }
        if (envelope.type === "session" && typeof envelope.message === "object" && envelope.message !== null) {
          const message = envelope.message as Record<string, unknown>;
          frames.push({ type: String(message.type), message });
          void options.reply(message, socket, send);
        }
      }
      if (decoded.closed) {
        closeFrames += 1;
        socket.write(Buffer.from([0x88, 0x00]));
        socket.end();
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind a port");

  const home = makeTempDir("paseo-ws-pool-");
  disposeDir(t, home);
  const writePidFile = (pid: number | undefined, portOverride = address.port) => {
    const payload = pid === undefined ? { listen: `127.0.0.1:${portOverride}` } : { pid, listen: `127.0.0.1:${portOverride}` };
    writeFileSync(join(home, "paseo.pid"), `${JSON.stringify(payload)}\n`);
  };
  writePidFile(options.pid ?? 12345);
  writeFileSync(join(home, "local-credential"), "pool-test-token\n");

  t.after(() => {
    closeDaemonWsPool(home);
    setDaemonWsIdleTimeoutMs(DAEMON_WS_IDLE_TIMEOUT_MS);
    for (const socket of sockets) socket.destroy();
    server.close();
  });

  return {
    home,
    port: address.port,
    connectionsOpened: () => connections,
    hellos,
    frames,
    clientCloseFrames: () => closeFrames,
    closeActiveSockets: () => {
      for (const socket of [...sockets]) {
        socket.write(Buffer.from([0x88, 0x00]));
        socket.end();
      }
    },
    writePidFile,
  };
}

test("daemon-cli WS pool: reuses single persistent WS across sequential & concurrent calls with deterministic clientId", async (t) => {
  const daemon = await startPoolTestDaemon(t, {
    helloDelayMs: 25,
    reply: (message, _socket, send) => {
      const delay = typeof message.delayMs === "number" ? message.delayMs : 0;
      const answer = () =>
        send({
          type: "echo_response",
          payload: { requestId: message.requestId, seq: message.seq },
        });
      if (delay > 0) setTimeout(answer, delay).unref();
      else answer();
    },
  });

  // 10 concurrent cold calls share 1 single-flight WS handshake & multiplex by requestId
  const coldCalls = Array.from({ length: 10 }, (_, idx) =>
    daemonWsRequestPayload<{ requestId: string; seq: number }>(
      daemon.home,
      { type: "echo_request", seq: idx, delayMs: (9 - idx) * 3 },
      "echo_response",
    )!,
  );
  const coldReplies = await Promise.all(coldCalls);
  for (let i = 0; i < coldReplies.length; i++) {
    const reply = coldReplies[i]!;
    assert.equal(reply.ok, true);
    if (reply.ok) assert.equal(reply.payload.seq, i);
  }
  assert.equal(daemon.connectionsOpened(), 1, "concurrent cold calls share 1 WS connection");
  assert.equal(daemon.hellos.length, 1, "concurrent cold calls share 1 hello handshake");
  assert.equal(daemon.hellos[0]!.clientId, daemonClientIdForHome(daemon.home));
  assert.match(String(daemon.hellos[0]!.clientId), new RegExp(`^paseo-factory-surface-${process.pid}-[a-f0-9]{8}$`));

  // 5 more sequential calls reuse the exact same open connection
  for (let i = 10; i < 15; i++) {
    const reply = await daemonWsRequestPayload<{ requestId: string; seq: number }>(
      daemon.home,
      { type: "echo_request", seq: i },
      "echo_response",
    )!;
    assert.equal(reply.ok, true);
    if (reply.ok) assert.equal(reply.payload.seq, i);
  }
  assert.equal(daemon.connectionsOpened(), 1, "sequential calls reuse the pooled WS connection");
  assert.equal(daemon.hellos.length, 1);
  assert.equal(daemon.frames.length, 15);
});

test("daemon-cli WS pool: auto-reconnects lazily after server close and after daemon PID change", async (t) => {
  const daemon = await startPoolTestDaemon(t, {
    pid: 1001,
    reply: (message, _socket, send) => {
      send({
        type: "ping_response",
        payload: { requestId: message.requestId, n: message.n },
      });
    },
  });

  const first = await daemonWsRequestPayload<{ n: number }>(daemon.home, { type: "ping_request", n: 1 }, "ping_response")!;
  assert.equal(first.ok, true);
  assert.equal(daemon.connectionsOpened(), 1);

  // Server closes the connection while idle
  daemon.closeActiveSockets();
  await new Promise((r) => setTimeout(r, 30));

  const second = await daemonWsRequestPayload<{ n: number }>(daemon.home, { type: "ping_request", n: 2 }, "ping_response")!;
  assert.equal(second.ok, true);
  if (second.ok) assert.equal(second.payload.n, 2);
  assert.equal(daemon.connectionsOpened(), 2, "lazily reconnects after server-initiated close");

  // Daemon PID changes in paseo.pid -> stale socket is discarded and a fresh connection opens
  daemon.writePidFile(1002);
  const third = await daemonWsRequestPayload<{ n: number }>(daemon.home, { type: "ping_request", n: 3 }, "ping_response")!;
  assert.equal(third.ok, true);
  if (third.ok) assert.equal(third.payload.n, 3);
  assert.equal(daemon.connectionsOpened(), 3, "reconnects when daemon PID changes");
});

test("daemon-cli WS pool: closes idle WS cleanly after idle timeout (default 60_000ms) and reconnects lazily", async (t) => {
  assert.equal(DAEMON_WS_IDLE_TIMEOUT_MS, 60_000);
  const daemon = await startPoolTestDaemon(t, {
    reply: (message, _socket, send) => {
      send({
        type: "ping_response",
        payload: { requestId: message.requestId, ok: true },
      });
    },
  });

  setDaemonWsIdleTimeoutMs(60);
  const r1 = await daemonWsRequestPayload<{ ok: boolean }>(daemon.home, { type: "ping_request" }, "ping_response")!;
  assert.equal(r1.ok, true);
  assert.equal(getDaemonWsPoolSize(), 1);

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(getDaemonWsPoolSize(), 0, "idle pooled socket removed after idle timeout");
  assert.equal(daemon.clientCloseFrames(), 1, "client sent clean WebSocket close frame on idle timeout");

  const r2 = await daemonWsRequestPayload<{ ok: boolean }>(daemon.home, { type: "ping_request" }, "ping_response")!;
  assert.equal(r2.ok, true);
  assert.equal(daemon.connectionsOpened(), 2, "subsequent call lazily re-establishes connection after idle close");
});

test("daemon-cli WS pool: child Node process exits cleanly with zero open-handle hangs", async (t) => {
  const daemon = await startPoolTestDaemon(t, {
    reply: (message, _socket, send) => {
      send({
        type: "ping_response",
        payload: { requestId: message.requestId, pong: true },
      });
    },
  });

  const script = `
    import { daemonWsRequestPayload, closeDaemonWsPool } from "./plugin/server/daemon-cli.ts";
    const home = process.argv[1];
    const reply = await daemonWsRequestPayload(home, { type: "ping_request" }, "ping_response");
    if (!reply || !reply.ok || reply.payload.pong !== true) process.exit(2);
    closeDaemonWsPool(home);
  `;

  const startedAt = Date.now();
  const res = await execFileAsync(process.execPath, ["--input-type=module", "-e", script, daemon.home], {
    cwd: repoRoot,
    timeout: 5_000,
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(res.stderr, "");
  assert.ok(elapsedMs < 4_000, `process exited cleanly without waiting 60s idle timeout (${elapsedMs}ms)`);
});

test("daemon-cli WS revive bridge: fetchAgentViaWs, resumeAgentViaWs, importAgentViaWs, and createWsReviveDaemonBridge", async (t) => {
  let failMode = false;
  const daemon = await startPoolTestDaemon(t, {
    reply: (message, _socket, send) => {
      if (message.type === "fetch_agent_request") {
        if (message.agentId === "missing-agent") {
          send({ type: "fetch_agent_response", payload: { requestId: message.requestId, agent: null } });
          return;
        }
        send({
          type: "fetch_agent_response",
          payload: {
            requestId: message.requestId,
            agent: {
              id: message.agentId,
              provider: "pi/zai/glm-5.3",
              model: "glm-5.3",
              effectiveThinkingOptionId: "high",
              status: "archived",
              title: "Lead",
              cwd: "/tmp/proj-a",
              workspaceId: "ws-1",
              labels: { seat: "lead", project: "proj-a" },
              archivedAt: "2026-12-16T08:00:00.000Z",
              persistence: {
                provider: "pi",
                sessionId: "sess-lead-1",
                nativeHandle: "/tmp/sess-lead-1.jsonl",
              },
            },
          },
        });
        return;
      }

      if (message.type === "resume_agent_request" || message.type === "import_agent_request") {
        // Send an unrelated status first to confirm daemonWsStatusPayload matches by requestId + status
        send({ type: "status", payload: { status: "agent_resumed", requestId: "other-req", agent: { id: "wrong" } } });
        if (failMode) {
          send({
            type: "status",
            payload: {
              status: "agent_create_failed",
              requestId: message.requestId,
              error: `${String(message.type)} failed: session store missing`,
              errorCode: "session_not_found",
            },
          });
          return;
        }
        send({
          type: "status",
          payload: {
            status: "agent_resumed",
            requestId: message.requestId,
            agent: {
              id: message.type === "resume_agent_request" ? "resumed-agent-1" : "imported-agent-1",
              provider: message.type === "resume_agent_request" ? "pi/zai/glm-5.3" : String(message.providerId ?? message.provider ?? "claude"),
              model: "glm-5.3",
              thinkingOptionId: "high",
              status: "idle",
              title: "Lead",
              cwd: "/tmp/proj-a",
              workspaceId: "ws-1",
              labels: message.labels ?? { seat: "lead", project: "proj-a" },
              archivedAt: null,
              persistence: {
                provider: "pi",
                sessionId: "sess-lead-1",
                nativeHandle: "/tmp/sess-lead-1.jsonl",
              },
            },
          },
        });
      }
    },
  });

  // 1. fetchAgentViaWs (found & missing)
  const fetched = await fetchAgentViaWs(daemon.home, "lead-old-1");
  assert.ok(fetched);
  assert.equal(fetched!.id, "lead-old-1");
  assert.equal(fetched!.thinkingOptionId, "high");
  assert.equal(fetched!.archivedAt, "2026-12-16T08:00:00.000Z");
  assert.deepEqual(fetched!.persistence, {
    provider: "pi",
    sessionId: "sess-lead-1",
    nativeHandle: "/tmp/sess-lead-1.jsonl",
  });
  assert.equal(await fetchAgentViaWs(daemon.home, "missing-agent"), null);

  // 2. resumeAgentViaWs (agent_resumed & agent_create_failed)
  const resumed = await resumeAgentViaWs(daemon.home, {
    handle: fetched!.persistence,
    overrides: { cwd: "/tmp/proj-a", model: "glm-5.3", thinkingOptionId: "high", title: "Lead" },
  });
  assert.equal(resumed.ok, true);
  if (resumed.ok) {
    assert.equal(resumed.agent.id, "resumed-agent-1");
    assert.equal(resumed.agent.archivedAt, null);
  }
  const resumeFrame = daemon.frames.find((f) => f.type === "resume_agent_request")!.message;
  assert.deepEqual(resumeFrame.handle, fetched!.persistence);
  assert.deepEqual(resumeFrame.overrides, { cwd: "/tmp/proj-a", model: "glm-5.3", thinkingOptionId: "high", title: "Lead" });

  // 3. importAgentViaWs (agent_resumed & agent_create_failed)
  const imported = await importAgentViaWs(daemon.home, {
    provider: "claude",
    providerId: "claude-code/claude-sonnet-4-6",
    sessionId: "sess-claude-9",
    providerHandleId: "handle-9",
    cwd: "/tmp/proj-a",
    workspaceId: "ws-1",
    newWorkspace: true,
    labels: { seat: "lead", project: "proj-a" },
  });
  assert.equal(imported.ok, true);
  if (imported.ok) {
    assert.equal(imported.agent.id, "imported-agent-1");
    assert.deepEqual(imported.agent.labels, { seat: "lead", project: "proj-a" });
  }
  const importFrame = daemon.frames.find((f) => f.type === "import_agent_request")!.message;
  assert.equal(importFrame.sessionId, "sess-claude-9");
  assert.equal(importFrame.providerHandleId, "handle-9");
  assert.equal(importFrame.newWorkspace, true);
  assert.deepEqual(importFrame.labels, { seat: "lead", project: "proj-a" });

  // Failure path via createWsReviveDaemonBridge
  failMode = true;
  const bridge = createWsReviveDaemonBridge(daemon.home);
  const resumeFail = await bridge.resumeAgent!({ handle: fetched!.persistence });
  assert.deepEqual(resumeFail, {
    ok: false,
    error: "resume_agent_request failed: session store missing",
    errorCode: "session_not_found",
  });
  const importFail = await bridge.importAgent!({ provider: "pi", sessionId: "sess-lead-1", cwd: "/tmp/proj-a" });
  assert.deepEqual(importFail, {
    ok: false,
    error: "import_agent_request failed: session store missing",
    errorCode: "session_not_found",
  });
  assert.equal((await bridge.fetchAgent!("lead-old-1"))?.id, "lead-old-1");

  // Missing daemon socket degrades gracefully
  const emptyHome = makeTempDir("no-daemon-");
  disposeDir(t, emptyHome);
  assert.equal(await fetchAgentViaWs(emptyHome, "x"), null);
  const noSockResume = await resumeAgentViaWs(emptyHome, { handle: null });
  assert.equal(noSockResume.ok, false);
  if (!noSockResume.ok) assert.equal(noSockResume.errorCode, "no_daemon_socket");
  const noSockImport = await importAgentViaWs(emptyHome, { sessionId: "s" });
  assert.equal(noSockImport.ok, false);
  if (!noSockImport.ok) assert.equal(noSockImport.errorCode, "no_daemon_socket");
});
