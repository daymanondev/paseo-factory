import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import contribute from "../plugin/index.server.ts";
import { createChoke } from "../plugin/server/choke.ts";
import { CorrelationRegistry } from "../plugin/server/core/correlations.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { validateHistoryCausality } from "../plugin/server/core/history-import.ts";
import { readLeadMailbox } from "../plugin/server/core/mailbox.ts";
import { readProductRegistration, writeProductRegistration } from "../plugin/server/core/products.ts";
import { ensureProjectRegistered, projectStateDir, readProjectRegistration, resolveProject, writeProjectRegistration } from "../plugin/server/core/project.ts";
import { projectTask } from "../plugin/server/core/task-state.ts";
import { readProjectUsage } from "../plugin/server/core/usage-status.ts";
import { createGateQueue } from "../plugin/server/gate-queue.ts";
import { readRevivablePeer } from "../plugin/server/core/revivable-seats.ts";
import { createLeadMailRuntime, type LeadTurnEndedInput } from "../plugin/server/lead-mailbox.ts";
import { readPeerWatchdogState, type WatchdogTimings } from "../plugin/server/peer-watchdog.ts";
import { createProductService } from "../plugin/server/product-service.ts";
import { createFactoryRegistry, factoryRegistryFor } from "../plugin/server/projects.ts";
import { injectSessionEnv } from "../plugin/server/roles.ts";
import { resolveSupervisorBinding } from "../plugin/server/seat-binding.ts";
import { createGateQueueSettler, handleSpoolRequest, startSpool, type SpoolRequest } from "../plugin/server/spool.ts";
import { createStateHub } from "../plugin/server/state-hub.ts";
import { createSurfaceHandlers, type SurfaceAgentSnapshot, type SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { createUsageRuntime } from "../plugin/server/usage-rollup.ts";
import { foldTasks } from "../plugin/server/view.ts";
import { disposeDir, gitCommitAll, gitCommitChanges, makeTempDir } from "./helpers.ts";

const BRIDGE_BIN = resolve(import.meta.dirname, "../plugin/bin/bridge.mjs");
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
    const payload = buffer.subarray(cursor, cursor + length);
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

function writeJsonl(path: string, lines: unknown[]): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
}

function appendJsonl(path: string, line: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(line)}\n`, { flag: "a" });
}

function piUsageLine(input: number, cacheRead: number, output: number, cost = 0): unknown {
  return {
    type: "message",
    message: {
      role: "assistant",
      provider: "zai",
      model: "glm-5.3",
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite: 0,
        reasoning: 0,
        ...(cost > 0 ? { cost: { total: cost } } : {}),
      },
    },
  };
}

async function until(fn: () => void | Promise<void>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await fn();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function runMcpSession(options: {
  script: string;
  args: string[];
  cwd: string;
  requests: Array<Record<string, unknown>>;
}): Promise<Array<Record<string, unknown>>> {
  const child = spawn(process.execPath, [options.script, ...options.args], {
    cwd: options.cwd,
    env: Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("PASEO_FACTORY_")),
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const expectedResponses = options.requests.filter((r) => r.id !== undefined).length;
  const responses: Array<Record<string, unknown>> = [];
  let stdoutBuf = Buffer.alloc(0);
  let stderrStr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrStr += chunk.toString("utf8");
  });
  return await new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`MCP session timed out (${responses.length}/${expectedResponses}). stderr=${stderrStr}`));
    }, 15_000);
    const parse = () => {
      while (stdoutBuf.length > 0) {
        const nl = stdoutBuf.indexOf("\n");
        if (nl === -1) break;
        const line = stdoutBuf.subarray(0, nl).toString("utf8").trim();
        stdoutBuf = stdoutBuf.subarray(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.id !== undefined) responses.push(parsed);
        if (responses.length >= expectedResponses) {
          clearTimeout(timer);
          child.stdin.end();
          child.kill("SIGTERM");
          resolvePromise(responses);
          return;
        }
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
      parse();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", () => {
      if (responses.length >= expectedResponses) return;
      clearTimeout(timer);
      rejectPromise(new Error(`MCP bridge closed early (${responses.length}/${expectedResponses}). stderr=${stderrStr}`));
    });
    for (const req of options.requests) child.stdin.write(`${JSON.stringify(req)}\n`);
  });
}

interface WireHostOptions {
  nowRef?: { current: number };
  watchdogTimings?: Partial<WatchdogTimings>;
  onCancelRequested?: (agentId: string) => void;
}

/**
 * Real simulated Paseo daemon host + real WS server + real plugin wiring.
 * Zero stubbing of `ensureLead`, `daemon.workspaces`, or Peer turns.
 */
async function createWireDaemonHost(t: TestContext, options: WireHostOptions = {}) {
  const dir = realpathSync.native(makeTempDir("wire-core-loop-"));
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const sessionsDir = join(dir, "sessions");
  mkdirSync(userHome, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  const nowMs = () => options.nowRef?.current ?? Date.now();
  const nowIso = () => new Date(nowMs()).toISOString();

  let seq = 0;
  const agents = new Map<string, SurfaceAgentSnapshot>();
  const workspaces = new Map<string, { id: string; directory: string; projectId: string | null; archivedAt: string | null }>();
  const timelines = new Map<string, Array<{ seqEnd: number; type?: string; text?: string }>>();
  const sent: Array<{ agentId: string; text: string }> = [];
  const createdAgents: Array<{ id: string; workspaceId: string | null; cwd: string; labels: Record<string, string>; prompt?: string }> = [];
  const permissionReplies: Array<{ agentId: string; requestId: string; response: unknown }> = [];
  const cancelRequests: string[] = [];
  const rpcHandlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown> | unknown>();
  const openBeforeListeners: Array<(payload: { request: Record<string, unknown> }, context: { paseo: SurfaceDaemonApi }) => Promise<unknown> | unknown> = [];
  const turnAfterListeners: Array<(event: { agent: { id: string; cwd?: string }; outcome: LeadTurnEndedInput["outcome"]; turnId?: string | null }, context: { paseo: SurfaceDaemonApi }) => Promise<void> | void> = [];
  const archiveAfterListeners: Array<(event: { agent: { id: string; cwd?: string } }, context: { paseo: SurfaceDaemonApi }) => Promise<void> | void> = [];

  const createAgentInHost = (
    input: { config: { provider: string }; cwd?: string; title?: string; labels?: Record<string, string>; prompt?: string },
    workspaceId: string | null,
  ): { id: string } => {
    seq += 1;
    const id = `wire-agent-${seq}`;
    const wsCwd = workspaceId !== null ? workspaces.get(workspaceId)?.directory : undefined;
    const cwd = input.cwd ?? wsCwd ?? dir;
    const sessionPath = join(sessionsDir, `${id}.jsonl`);
    writeJsonl(sessionPath, []);
    const createdAt = nowIso();
    const snapshot: SurfaceAgentSnapshot = {
      id,
      provider: input.config.provider,
      title: input.title ?? id,
      status: input.prompt ? "running" : "idle",
      model: input.config.provider.split("/").slice(1).join("/") || "glm-5.3",
      labels: { ...(input.labels ?? {}) },
      archivedAt: null,
      requiresAttention: false,
      attentionReason: null,
      createdAt,
      updatedAt: createdAt,
      cwd,
      ...(workspaceId !== null ? { workspaceId } : {}),
      lastUserMessageAt: input.prompt ? createdAt : null,
      persistence: { nativeHandle: sessionPath },
      lastUsage: null,
    };
    agents.set(id, snapshot);
    timelines.set(id, [{ seqEnd: 0 }]);
    createdAgents.push({ id, workspaceId, cwd, labels: snapshot.labels ?? {}, ...(input.prompt !== undefined ? { prompt: input.prompt } : {}) });
    if (typeof input.prompt === "string" && input.prompt !== "") {
      sent.push({ agentId: id, text: input.prompt });
    }
    return { id };
  };

  const openWorkspace = (cwd: string): { id: string; projectId: string } => {
    const norm = realpathSync(cwd);
    for (const ws of workspaces.values()) {
      if (ws.archivedAt === null && ws.directory === norm) {
        return { id: ws.id, projectId: ws.projectId ?? `prj-${ws.id}` };
      }
    }
    const id = `ws-${createHash("sha1").update(norm).digest("hex").slice(0, 8)}`;
    const projectId = `prj-${id}`;
    workspaces.set(id, { id, directory: norm, projectId, archivedAt: null });
    return { id, projectId };
  };

  const daemon: SurfaceDaemonApi & {
    agents: SurfaceDaemonApi["agents"] & {
      ref(id: string): ReturnType<SurfaceDaemonApi["agents"]["ref"]> & {
        respondToPermission(opts: { requestId: string; response: unknown }): Promise<void>;
      };
    };
  } = {
    agents: {
      list: async (opts) => {
        const wanted = opts?.filter?.labels ?? {};
        const includeArchived = opts?.filter?.includeArchived === true;
        return {
          entries: [...agents.values()]
            .filter((a) => includeArchived || a.archivedAt === null)
            .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels?.[k] === v))
            .map((agent) => ({ agent: { ...agent } })),
        };
      },
      create: async (input) => createAgentInHost(input, null),
      ref: (id: string) => ({
        send: async (text: string): Promise<void> => {
          sent.push({ agentId: id, text });
          const agent = agents.get(id);
          if (agent) {
            agent.lastUserMessageAt = nowIso();
            agent.updatedAt = nowIso();
          }
        },
        archive: async () => {
          const archivedAt = nowIso();
          const agent = agents.get(id);
          if (agent) {
            agent.archivedAt = archivedAt;
            agent.updatedAt = archivedAt;
          }
          return { archivedAt };
        },
        update: async (patch) => {
          const agent = agents.get(id);
          if (agent) {
            if (patch.labels) agent.labels = { ...agent.labels, ...patch.labels };
            if (patch.title !== undefined) agent.title = patch.title;
            agent.updatedAt = nowIso();
          }
        },
        timeline: {
          refetch: async () => ({ entries: timelines.get(id) ?? [] }),
        },
        respondToPermission: async (opts) => {
          permissionReplies.push({ agentId: id, requestId: opts.requestId, response: opts.response });
        },
      }),
    },
    workspaces: {
      open: async ({ cwd }) => openWorkspace(cwd),
      create: async ({ source }) => openWorkspace(source.path),
      archive: async (id) => {
        const ws = workspaces.get(id);
        if (ws) ws.archivedAt = nowIso();
        return { ok: true };
      },
      ref: (workspaceId) => ({
        agents: {
          create: async (input) => createAgentInHost(input, workspaceId),
        },
      }),
    },
    providers: {
      listAvailable: async () => ({
        providers: [
          { provider: "pi", available: true },
          { provider: "claude-code", available: true },
        ],
      }),
      listModels: async () => ({
        models: [{ id: "zcode/glm-5.3", label: "GLM 5.3" }],
      }),
    },
  };

  const emitOpenBefore = async (agentId: string, opts: { purpose?: string; reason?: string; env?: Record<string, string> } = {}) => {
    const agent = agents.get(agentId);
    assert.ok(agent, `agent ${agentId} missing in host`);
    const request: Record<string, unknown> = {
      agentId,
      workspaceId: agent.workspaceId ?? undefined,
      provider: agent.provider,
      cwd: agent.cwd,
      reason: opts.reason ?? "resume",
      purpose: opts.purpose ?? "interactive",
      title: agent.title,
      background: false,
      labels: agent.labels ?? {},
      metadata: {},
      tools: [],
      env: opts.env ?? {},
    };
    let latest: unknown = request;
    for (const listener of openBeforeListeners) {
      const out = await listener({ request: latest as Record<string, unknown> }, { paseo: daemon });
      if (out !== undefined) latest = out;
    }
    return latest;
  };

  const emitTurnAfter = async (
    agentId: string,
    outcome: LeadTurnEndedInput["outcome"],
    turnId: string | null = `turn-${randomUUID().slice(0, 6)}`,
  ) => {
    const agent = agents.get(agentId);
    if (agent) {
      agent.status = outcome.kind === "failed" ? "error" : "idle";
      agent.updatedAt = nowIso();
    }
    for (const listener of turnAfterListeners) {
      await listener({ agent: { id: agentId, cwd: agent?.cwd }, outcome, turnId }, { paseo: daemon });
    }
  };

  const emitArchiveAfter = async (agentId: string) => {
    const agent = agents.get(agentId);
    if (agent && agent.archivedAt === null) {
      agent.archivedAt = nowIso();
      agent.updatedAt = nowIso();
    }
    for (const listener of archiveAfterListeners) {
      await listener({ agent: { id: agentId, cwd: agent?.cwd } }, { paseo: daemon });
    }
  };

  const runPeerTurn = async (
    agentId: string,
    body: (ctx: {
      agent: SurfaceAgentSnapshot;
      addUsage: (input: number, cacheRead: number, output: number, cost?: number) => void;
      advanceTimeline: (seqEnd: number) => void;
    }) => Promise<LeadTurnEndedInput["outcome"] | void>,
  ) => {
    const agent = agents.get(agentId);
    assert.ok(agent, `runPeerTurn: agent ${agentId} not found`);
    agent.status = "running";
    agent.updatedAt = nowIso();
    await emitOpenBefore(agentId, { purpose: "interactive", reason: "turn" });
    const sessionPath = (agent.persistence as { nativeHandle?: string } | undefined)?.nativeHandle;
    const outcome =
      (await body({
        agent,
        addUsage: (input, cacheRead, output, cost = 0) => {
          if (sessionPath) appendJsonl(sessionPath, piUsageLine(input, cacheRead, output, cost));
        },
        advanceTimeline: (seqEnd) => {
          timelines.set(agentId, [{ seqEnd }]);
        },
      })) ?? { kind: "completed" };
    await emitTurnAfter(agentId, outcome);
  };

  // Real WS daemon server on loopback supporting hello, cancel_agent_request, plugin.rpc.invoke.request
  const sockets = new Set<Duplex>();
  const wsServer = createServer();
  wsServer.on("upgrade", (req, socket) => {
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const decoded = decodeWsFrames(Buffer.concat([pending, chunk]));
      pending = decoded.rest;
      for (const text of decoded.texts) {
        const envelope = JSON.parse(text) as Record<string, unknown>;
        if (envelope.type === "hello") {
          socket.write(encodeWsText(JSON.stringify({ type: "session", message: { type: "status", payload: { status: "server_info" } } })));
          continue;
        }
        if (envelope.type !== "session" || typeof envelope.message !== "object" || envelope.message === null) continue;
        const msg = envelope.message as Record<string, unknown>;
        const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
        void (async () => {
          let reply: Record<string, unknown>;
          if (msg.type === "cancel_agent_request" && typeof msg.agentId === "string") {
            const agentId = msg.agentId;
            cancelRequests.push(agentId);
            options.onCancelRequested?.(agentId);
            reply = { type: "cancel_agent_response", payload: { requestId, error: null } };
            if (!socket.destroyed) socket.write(encodeWsText(JSON.stringify({ type: "session", message: reply })));
            setImmediate(() => {
              void emitTurnAfter(agentId, { kind: "canceled" });
            });
            return;
          } else if (msg.type === "plugin.list.request") {
            reply = { type: "plugin.list.response", payload: { requestId, plugins: [] } };
          } else if (msg.type === "config.reload.request") {
            reply = { type: "config.reload.response", payload: { requestId, ok: true } };
          } else if (msg.type === "plugin.rpc.invoke.request" && typeof msg.method === "string") {
            const handler = rpcHandlers.get(msg.method);
            const result = handler ? await handler(msg.input ?? {}, { paseo: daemon }) : { ok: false, error: `missing rpc ${msg.method}` };
            reply = { type: "plugin.rpc.invoke.response", payload: { requestId, result } };
          } else {
            reply = { type: "rpc_error", payload: { requestId, error: `unsupported ${String(msg.type)}` } };
          }
          if (!socket.destroyed) socket.write(encodeWsText(JSON.stringify({ type: "session", message: reply })));
        })();
      }
      if (decoded.closed) {
        socket.write(Buffer.from([0x88, 0x00]));
        socket.end();
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });
  await new Promise<void>((r) => wsServer.listen(0, "127.0.0.1", r));
  const addr = wsServer.address();
  if (!addr || typeof addr === "string") throw new Error("wsServer failed");
  writeFileSync(join(home, "paseo.pid"), `${JSON.stringify({ listen: `127.0.0.1:${addr.port}` })}\n`);
  writeFileSync(join(home, "local-credential"), "wire-test-cred\n");
  t.after(() => {
    for (const s of sockets) s.destroy();
    wsServer.close();
  });

  const makeRepo = (name: string): { root: string; slug: string } => {
    const root = join(dir, name);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "README.md"), `# ${name}\n`);
    gitCommitAll(root, `init ${name}`);
    const resolved = ensureProjectRegistered(stateDir, root);
    assert.ok(resolved.ok);
    return { root: resolved.root, slug: resolved.slug };
  };

  const wirePluginStack = (overrideTimings?: Partial<WatchdogTimings>) => {
    const stateHub = createStateHub({ stateDir });
    const registry = factoryRegistryFor(stateDir, {
      onLedgerMutate: ({ projectSlug, method }) => {
        stateHub.emit(`ledger.${method}`, projectSlug === undefined ? undefined : { projectSlug });
      },
    });
    const factory = registry.root;
    const usage = createUsageRuntime({ factory, stateDir, paseoHome: home, userHome, daemon: () => daemon as never });
    const choke = createChoke({ factory, homeDir: userHome });
    let leadMail!: ReturnType<typeof createLeadMailRuntime>;
    let surface!: ReturnType<typeof createSurfaceHandlers>;

    const productService = createProductService({
      stateDir,
      home,
      daemon: () => daemon as never,
      stopAgent: async (id, h) => {
        const { stopAgentViaCli } = await import("../plugin/server/daemon-cli.ts");
        return stopAgentViaCli(id, h ?? home);
      },
      markPluginArchive: (id) => leadMail.markPluginArchive(id),
      clearPluginArchive: (id) => leadMail.clearPluginArchive(id),
      isSeatStarted: (a) => leadMail.isSeatStarted(a),
      pumpProductSupervisor: (slug) => leadMail.pumpProductSupervisor(slug),
      pumpProjectLead: (slug) => leadMail.pumpProjectLead(slug),
      onStateChange: ({ handler, productSlug, projectSlug }) => {
        stateHub.emit(handler, { ...(productSlug ? { productSlug } : {}), ...(projectSlug ? { projectSlug } : {}) });
      },
    });

    const gateQueue = createGateQueue({
      stateDir,
      factory,
      registry,
      onStateChange: () => stateHub.emit("gate.queue"),
      onSettled: createGateQueueSettler({
        rootFactory: factory,
        registry,
        usageMeter: (m) => usage.meterTaskBoundary(m),
        peerMail: (input) => leadMail.notifyPeer(input),
        daemon: () => daemon as never,
      }),
    });

    surface = createSurfaceHandlers({
      factory,
      registry,
      stateDir,
      home,
      userHome,
      daemon: daemon as never,
      usage,
      productService,
      gateQueue: () => gateQueue,
      handoff: (input) => leadMail.handoff(input),
      handoffPending: (slug) => leadMail.hasPendingHandoff(slug),
      onLeadRetired: (i) => leadMail.settleLeadRotation(i.slug),
      onSeatKickoffSent: (i) => leadMail.markKickoffSent(i.agentId),
      isSeatStarted: (a) => leadMail.isSeatStarted(a),
      markPluginArchive: (i) => leadMail.markPluginArchive(i.agentId),
      clearPluginArchive: (i) => leadMail.clearPluginArchive(i.agentId),
      resetProjectMailbox: (s) => leadMail.resetProjectMailbox(s),
      rotateProjectMailbox: (s) => leadMail.rotateProjectMailbox(s),
      rotateProductSupervisorMailbox: (p) => leadMail.rotateProductSupervisorMailbox(p),
      leadDispatch: (req, opts) => leadMail.dispatchLead(req, opts),
      supervisorReport: (req) => leadMail.reportSupervisor(req),
      enqueueLeadMail: (s, m) => leadMail.enqueueLeadMail(s, m),
      pumpProjectLead: (s) => leadMail.pumpProjectLead(s),
      peerWatchdog: () => leadMail.watchdog,
      onStateChange: ({ handler, projectSlug, projectRoot }) => {
        stateHub.emit(handler, { ...(projectSlug ? { projectSlug } : {}), ...(projectRoot ? { projectRoot } : {}) });
      },
    });

    leadMail = createLeadMailRuntime({
      factory,
      registry,
      stateDir,
      home,
      daemon: () => daemon as never,
      usage,
      usagePaths: { userHome, stateDir },
      ensureLead: (input) => surface.leadEnsure(input),
      retireLead: (input) => surface.leadRotate(input),
      settleReleasedSupervisor: (input) => surface.settleReleasedSupervisor(input),
      productService,
      isGateActive: (slug, task) => {
        const snap = gateQueue.snapshot();
        return (
          snap.running.some((item) => item.task === task && item.projectSlug === slug) ||
          snap.queued.some((item) => item.task === task && item.projectSlug === slug)
        );
      },
      watchdogTimings: {
        ...(options.nowRef !== undefined ? { now: () => options.nowRef!.current } : {}),
        ...(overrideTimings ?? options.watchdogTimings ?? {}),
      },
      onStateChange: ({ projectSlug, kind }) => stateHub.emit(`mailbox.${kind}`, { projectSlug }),
    });

    const spool = startSpool(stateDir, factory, {
      registry,
      gateQueue,
      pollMs: 20,
      daemon: () => daemon as never,
      home,
      userHome,
      leadDispatch: (req) => leadMail.dispatchLead(req),
      supervisorDispatch: (req) => leadMail.dispatchSupervisor(req),
      supervisorReport: (req) => leadMail.reportSupervisor(req),
      peerMail: (input) => leadMail.notifyPeer(input),
      usageMeter: (input) => usage.meterTaskBoundary(input),
      recordUsage: async (input) => {
        if (input.task !== undefined) await usage.meterAgentBoundary({ task: input.task, agent: input.agent, slug: input.slug });
        else await usage.flushAgent(input.agent, { slug: input.slug });
      },
      ask: choke.spoolAskHandler,
      onStateChange: ({ handler, projectSlug, projectRoot }) => {
        stateHub.emit(handler, { ...(projectSlug ? { projectSlug } : {}), ...(projectRoot ? { projectRoot } : {}) });
      },
    });

    const onOpen = (payload: { request: Record<string, unknown> }) => {
      const req = payload.request as unknown as Parameters<typeof injectSessionEnv>[0];
      leadMail.onPeerSessionOpen({
        agentId: req.agentId,
        cwd: req.cwd,
        ...(typeof req.purpose === "string" ? { purpose: req.purpose } : {}),
        ...(typeof req.reason === "string" ? { reason: req.reason } : {}),
      });
      return injectSessionEnv(req, stateDir, userHome);
    };
    const onTurn = async (event: { agent: { id: string; cwd?: string }; outcome: LeadTurnEndedInput["outcome"]; turnId?: string | null }) => {
      await usage.recordTurnEnd(event.agent.id);
      await leadMail.onLeadTurnEnded({ agentId: event.agent.id, outcome: event.outcome, turnId: event.turnId ?? null, timeline: [] });
    };
    const onArch = async (event: { agent: { id: string } }) => {
      await leadMail.onAgentArchived({ agentId: event.agent.id });
    };
    openBeforeListeners.push(onOpen);
    turnAfterListeners.push(onTurn);
    archiveAfterListeners.push(onArch);

    const stopAll = () => {
      const oi = openBeforeListeners.indexOf(onOpen);
      if (oi !== -1) openBeforeListeners.splice(oi, 1);
      const ti = turnAfterListeners.indexOf(onTurn);
      if (ti !== -1) turnAfterListeners.splice(ti, 1);
      const ai = archiveAfterListeners.indexOf(onArch);
      if (ai !== -1) archiveAfterListeners.splice(ai, 1);
      spool.stop();
      gateQueue.stop();
      leadMail.stop();
      usage.stop();
      surface.stop();
      stateHub.stop();
      registry.stop();
    };
    t.after(stopAll);

    return { stateHub, registry, factory, usage, choke, gateQueue, surface, leadMail, spool, stopAll };
  };

  return {
    dir,
    userHome,
    home,
    stateDir,
    agents,
    timelines,
    sent,
    createdAgents,
    permissionReplies,
    cancelRequests,
    rpcHandlers,
    openBeforeListeners,
    turnAfterListeners,
    archiveAfterListeners,
    daemon,
    makeRepo,
    wirePluginStack,
    emitOpenBefore,
    emitTurnAfter,
    emitArchiveAfter,
    runPeerTurn,
  };
}

test("Scenario 1 (R1): MCP lead_dispatch_agent bypasses driver.mjs despite endpoint.sock; PeerWatchdog Rule A stall/crash recovery/reload + Rules D & E", async (t) => {
  const nowRef = { current: Date.now() };
  let capturedStoppingBeforeWsCancel: boolean | undefined;
  const host = await createWireDaemonHost(t, {
    nowRef,
    watchdogTimings: {
      stallSilenceMs: 15 * 60_000,
      postNudgeSilenceMs: 2 * 60_000,
      denialGraceMs: 30_000,
      denialReStallMs: 10 * 60_000,
    },
    onCancelRequested: (agentId) => {
      // Verify watchdogStopping is persisted BEFORE stopAgent hits the daemon WS
      const agent = host.agents.get(agentId);
      const task = agent?.labels?.task;
      const slug = agent?.labels?.project;
      if (task && slug) {
        capturedStoppingBeforeWsCancel = readPeerWatchdogState(host.stateDir, slug, task)?.watchdogStopping;
      }
    },
  });

  const { root, slug } = host.makeRepo("wire-r1-stall");
  const rt = host.wirePluginStack();

  // Real Lead ensured via surface.leadEnsure (NO stub)
  const leadRes = await rt.surface.leadEnsure({ projectRoot: root });
  assert.equal(leadRes.ok, true);
  assert.ok(leadRes.ok);
  const leadId = leadRes.agentId;

  const projectFactory = rt.registry.factoryForProject(slug);
  const c1 = projectFactory.setContract({ task: "T-WIRE-1", workspace: root, gate: "true", artifact: "README.md" });

  // Place dummy endpoint.sock + sentinel factory.mjs beside bridge.mjs -> MCP lead_dispatch_agent must dispatch via Spool and never invoke driver.mjs
  const binDir = join(host.dir, "mcp-bin");
  mkdirSync(binDir, { recursive: true });
  copyFileSync(BRIDGE_BIN, join(binDir, "bridge.mjs"));
  copyFileSync(resolve(import.meta.dirname, "../plugin/bin/ledger-project.mjs"), join(binDir, "ledger-project.mjs"));
  copyFileSync(resolve(import.meta.dirname, "../plugin/bin/project.mjs"), join(binDir, "project.mjs"));
  copyFileSync(resolve(import.meta.dirname, "../plugin/bin/worktree-policy.mjs"), join(binDir, "worktree-policy.mjs"));
  writeFileSync(join(host.home, "endpoint.sock"), "stale-driver-sock");
  const driverSentinel = join(host.home, "driver-invoked");
  writeFileSync(join(binDir, "factory.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(driverSentinel)}, "spawned");\n`);

  const leadCor = new CorrelationRegistry(host.stateDir).issue({
    role: "lead",
    projectSlug: slug,
    projectRoot: root,
    agentId: leadId,
  });
  const mcpResponses = await runMcpSession({
    script: join(binDir, "bridge.mjs"),
    cwd: root,
    args: ["--home", host.home, "--state-dir", host.stateDir, "--correlation", leadCor.correlationId],
    requests: [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "lead_dispatch_agent", arguments: { tasks: ["T-WIRE-1"], provider: "pi/zcode/glm-5.3" } },
      },
    ],
  });
  const mcpResult = mcpResponses[0]?.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.notEqual(mcpResult?.isError, true, mcpResult?.content?.[0]?.text);
  assert.equal(existsSync(driverSentinel), false, "MCP lead_dispatch_agent never spawns driver.mjs even with endpoint.sock present");

  const peer = [...host.agents.values()].find((a) => a.labels?.seat === "agent" && a.labels?.task === "T-WIRE-1");
  assert.ok(peer, "Spool dispatched real Peer agent into host");
  peer!.status = "running";
  const peerSession = (peer!.persistence as { nativeHandle: string }).nativeHandle;
  writeJsonl(peerSession, [piUsageLine(1_000, 4_000, 200, 0.15)]);
  host.timelines.set(peer!.id, [{ seqEnd: 5 }]);

  // Initial sweep seeds lastTimelineSeq=5
  await rt.leadMail.sweepPeers();
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-WIRE-1")?.lastTimelineSeq, 5);

  // Exclusion 1: Gate queue active -> advancing 15m must NOT stop Peer
  nowRef.current += 15 * 60_000;
  rt.gateQueue.pause();
  const enqGate = rt.gateQueue.enqueue({ projectSlug: slug, task: "T-WIRE-1", attempt: 1, sha: c1.base!, cmd: "true", cwd: root, timeoutMs: 5_000, agent: peer!.id });
  await rt.leadMail.sweepPeers();
  assert.equal(host.cancelRequests.length, 0, "Rule A excluded while Task is in Gate queue");
  await rt.gateQueue.cancelItem(enqGate.item.id, { suppressSettled: true });
  rt.gateQueue.resume();

  // Exclusion 2: Unanswered peer_asked -> must NOT stop Peer
  const askEvt = projectFactory.recordPeerAsk({ task: "T-WIRE-1", kind: "clarify", summary: "Need rule", source: "agent_ask", agent: peer!.id });
  await rt.leadMail.sweepPeers();
  assert.equal(host.cancelRequests.length, 0, "Rule A excluded while unanswered peer_asked exists");
  projectFactory.requestSpawn({ task: "T-WIRE-1", provider: "pi/zcode/glm-5.3", arity: 1, worktree: peer!.cwd });
  void askEvt;

  // Exclusion 3: peerHandoff extracting -> must NOT stop Peer
  writeFileSync(join(projectStateDir(host.stateDir, slug), "peer-handoff-T-WIRE-1.json"), JSON.stringify({ phase: "extracting", outgoingId: peer!.id, requestedAt: nowRef.current }));
  await rt.leadMail.sweepPeers();
  assert.equal(host.cancelRequests.length, 0, "Rule A excluded while peerHandoff is extracting");
  writeFileSync(join(projectStateDir(host.stateDir, slug), "peer-handoff-T-WIRE-1.json"), JSON.stringify({ phase: "idle" }));

  // Clear exclusions -> 1st stall persists watchdogStopping=true BEFORE WS stop, cancels turn (not Pause(user)), sends 1 nudge
  await rt.leadMail.sweepPeers();
  assert.equal(capturedStoppingBeforeWsCancel, true, "watchdogStopping persisted true before stopAgent WS call");
  assert.deepEqual(host.cancelRequests, [peer!.id]);
  await until(() => {
    const wd = readPeerWatchdogState(host.stateDir, slug, "T-WIRE-1");
    assert.equal(wd?.watchdogStopping, false, "canceled turn.after cleared watchdogStopping");
  });
  const wdAfterNudge = readPeerWatchdogState(host.stateDir, slug, "T-WIRE-1");
  assert.equal(wdAfterNudge?.pausedByOwner, false, "watchdog stop must NOT misclassify as pausedByOwner");
  assert.equal(wdAfterNudge?.nudgeCount, 1);
  assert.equal(host.sent.filter((m) => m.agentId === peer!.id && /Do NOT blindly re-run/.test(m.text)).length, 1);

  // Simulate plugin reload from disk: stop old stack, boot fresh runtime over same stateDir
  peer!.status = "running";
  rt.stopAll();
  const rtReloaded = host.wirePluginStack();
  nowRef.current += 2 * 60_000 + 1_000;
  await rtReloaded.leadMail.sweepPeers();

  assert.equal(host.cancelRequests.length, 2, "reloaded PeerWatchdog escalated on >2m post-nudge silence");
  const nh1 = rtReloaded.registry.factoryForProject(slug).ledger.eventsFor("T-WIRE-1").find((e) => e.event === "needs_human");
  assert.ok(nh1 && nh1.event === "needs_human");
  assert.equal(nh1.reason, "stalled-life-signal");
  assert.deepEqual(nh1.evidence, { contract: c1.seq });
  assert.equal(readProjectUsage(host.stateDir, slug)?.sessions[peer!.id]?.totalTokens, 5_200, "Meter flushed on escalation");
  assert.equal(rtReloaded.registry.factoryForProject(slug).ledger.eventsFor("T-WIRE-1").some((e) => e.event === "meter_written"), true, "escalation emits meter_written");
  assert.ok(host.sent.some((m) => m.agentId === leadId && m.text.includes("T-WIRE-1") && m.text.includes("stalled-life-signal")), "Lead notified via mailbox");

  // Sub-check: post-nudge timeline progress clears 2m deadline, then 2nd 15m stall escalates
  const c2 = rtReloaded.registry.factoryForProject(slug).setContract({ task: "T-WIRE-2", workspace: root, gate: "true", artifact: "README.md" });
  const peer2Handle = await host.daemon.agents.create({ config: { provider: "pi/zcode/glm-5.3" }, cwd: root, title: "Peer 2", labels: { seat: "agent", project: slug, task: "T-WIRE-2" } });
  const peer2 = host.agents.get(peer2Handle.id)!;
  peer2.status = "running";
  rtReloaded.registry.factoryForProject(slug).requestSpawn({ task: "T-WIRE-2", provider: "pi/zcode/glm-5.3", arity: 1, worktree: root });
  host.timelines.set(peer2.id, [{ seqEnd: 10 }]);
  await rtReloaded.leadMail.sweepPeers();
  nowRef.current += 15 * 60_000;
  await rtReloaded.leadMail.sweepPeers();
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-WIRE-2")?.nudgeCount, 1);

  peer2.status = "running";
  nowRef.current += 60_000;
  host.timelines.set(peer2.id, [{ seqEnd: 11 }]);
  await rtReloaded.leadMail.sweepPeers();
  nowRef.current += 2 * 60_000;
  await rtReloaded.leadMail.sweepPeers();
  assert.equal(rtReloaded.registry.factoryForProject(slug).ledger.eventsFor("T-WIRE-2").some((e) => e.event === "needs_human"), false);
  nowRef.current += 13 * 60_000;
  await rtReloaded.leadMail.sweepPeers();
  const nh2 = rtReloaded.registry.factoryForProject(slug).ledger.eventsFor("T-WIRE-2").find((e) => e.event === "needs_human");
  assert.ok(nh2 && nh2.event === "needs_human" && nh2.reason === "stalled-life-signal");
  assert.deepEqual(nh2.evidence, { contract: c2.seq });

  // Rules D & E: outcome === "failed" alerts Lead mailbox; outside onAgentArchived flushes Meter and parks Peer as Closed · Revivable without archived/vanished escalation
  const pf = rtReloaded.registry.factoryForProject(slug);
  pf.setContract({ task: "T-FAIL", workspace: root, gate: "true", artifact: "README.md" });
  const failHandle = await host.daemon.agents.create({ config: { provider: "pi/zcode/glm-5.3" }, cwd: root, title: "Peer Fail", labels: { seat: "agent", project: slug, task: "T-FAIL" } });
  const failPeer = host.agents.get(failHandle.id)!;
  pf.requestSpawn({ task: "T-FAIL", provider: "pi/zcode/glm-5.3", arity: 1, worktree: root });
  const failSession = (failPeer.persistence as { nativeHandle: string }).nativeHandle;
  writeJsonl(failSession, [piUsageLine(300, 700, 50, 0.03)]);
  // Ensure Lead is idle (ack both T-WIRE-1 and T-WIRE-2 escalations) before Peer fails
  await host.emitTurnAfter(leadId, { kind: "completed" });
  await host.emitTurnAfter(leadId, { kind: "completed" });
  await host.emitTurnAfter(failPeer.id, { kind: "failed", error: { message: "wire EPIPE crash" } });
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-FAIL")?.pausedByOwner, false);
  assert.equal(readProjectUsage(host.stateDir, slug)?.sessions[failPeer.id]?.totalTokens, 1_050);
  assert.ok(host.sent.some((m) => m.agentId === leadId && m.text.includes("turn failed on Task T-FAIL") && m.text.includes("wire EPIPE crash")));

  await host.emitTurnAfter(leadId, { kind: "completed" });
  appendJsonl(failSession, piUsageLine(100, 200, 10, 0.01));
  await host.emitArchiveAfter(failPeer.id);
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-FAIL")?.pausedByOwner, false);
  assert.equal(readProjectUsage(host.stateDir, slug)?.sessions[failPeer.id]?.totalTokens, 1_360);
  assert.equal(host.sent.some((m) => m.agentId === leadId && m.text.includes(`Peer ${failPeer.id}`) && m.text.includes("archived/vanished")), false);
  const revivable = readRevivablePeer(host.stateDir, slug, "T-FAIL");
  assert.ok(revivable);
  assert.equal(revivable.agentId, failPeer.id);
  assert.ok(existsSync(join(projectStateDir(host.stateDir, slug), "peer-handoff-T-FAIL.md")));
  const snap = await rtReloaded.surface.snapshot({ projectRoot: root });
  assert.equal(snap.ok, true);
  if (snap.ok) {
    const peerRow = snap.view.panel.seats?.peers.find((p) => p.task === "T-FAIL");
    assert.ok(peerRow);
    assert.equal(peerRow.statusLabel, "Closed · Revivable");
    assert.equal(peerRow.revivable, true);
  }
});

test("Scenario 2 (R1): Denial-stall sends 1 repoke_dispatched citing exact permit_denied rule/reason after denialGraceMs and escalates after denialReStallMs", async (t) => {
  const nowRef = { current: Date.now() };
  const host = await createWireDaemonHost(t, {
    nowRef,
    watchdogTimings: { denialGraceMs: 30_000, denialReStallMs: 10 * 60_000 },
  });
  const { root, slug } = host.makeRepo("wire-r1-denial");
  const rt = host.wirePluginStack();
  const leadRes = await rt.surface.leadEnsure({ projectRoot: root });
  assert.ok(leadRes.ok);
  const pf = rt.registry.factoryForProject(slug);
  pf.setContract({ task: "T-DENY", workspace: root, gate: "true", artifact: "README.md" });

  // Dispatch Peer via Spool
  const spawnReply = await handleSpoolRequest(
    rt.factory,
    { id: "s-deny", kind: "spawn", task: "T-DENY", provider: "pi/zcode/glm-5.3", arity: 1, prompt: "Implement T-DENY" },
    { daemon: host.daemon },
    rt.registry,
  );
  assert.equal(spawnReply.ok, true);
  const peer = [...host.agents.values()].find((a) => a.labels?.seat === "agent" && a.labels?.task === "T-DENY")!;
  const peerSession = (peer.persistence as { nativeHandle: string }).nativeHandle;
  writeJsonl(peerSession, [piUsageLine(500, 1_500, 100, 0.04)]);

  // Real choke.onPermissionAsked records permit_denied and responds deny
  await rt.choke.onPermissionAsked(
    {
      agent: { id: peer.id, cwd: peer.cwd ?? root, provider: peer.provider, labels: peer.labels },
      request: { id: "perm-1", provider: "pi", name: "Bash", kind: "tool", detail: { type: "shell", command: "rm -rf /" } },
    },
    host.daemon as never,
  );
  assert.equal(host.permissionReplies.length, 1);
  await host.emitTurnAfter(peer.id, { kind: "completed" });
  const deniedEvt = pf.ledger.eventsFor("T-DENY").find((e) => e.event === "permit_denied");
  assert.ok(deniedEvt && deniedEvt.event === "permit_denied");

  // Before denialGraceMs: no repoke
  await rt.leadMail.sweepPeers();
  assert.equal(pf.ledger.eventsFor("T-DENY").filter((e) => e.event === "repoke_dispatched").length, 0);

  // Past denialGraceMs: 1 repoke_dispatched citing exact rule and reason
  nowRef.current += 35_000;
  await rt.leadMail.sweepPeers();
  const repokes = pf.ledger.eventsFor("T-DENY").filter((e) => e.event === "repoke_dispatched");
  assert.equal(repokes.length, 1);
  const nudge = host.sent.find((m) => m.agentId === peer.id && m.text.includes("Re-poke from Lead"));
  assert.ok(nudge);
  assert.ok(nudge!.text.includes(deniedEvt.rule));
  assert.ok(nudge!.text.includes(deniedEvt.reason));

  // Past denialReStallMs without Claim: flushes Meter, records needs_human, notifies Lead mailbox
  nowRef.current += 10 * 60_000 + 1_000;
  await rt.leadMail.sweepPeers();
  const nh = pf.ledger.eventsFor("T-DENY").find((e) => e.event === "needs_human");
  assert.ok(nh && nh.event === "needs_human" && nh.reason === "silent-after-repoke");
  assert.equal(readProjectUsage(host.stateDir, slug)?.sessions[peer.id]?.totalTokens, 2_100);
  assert.ok(host.sent.some((m) => m.agentId === leadRes.agentId && m.text.includes("T-DENY")));
});

test("Scenario 3 (R1): Pause (user) -> chat resume, factory.peer.resume, and factory.peer.hand_back preserving worktree dirty edits and live Peer", async (t) => {
  const nowRef = { current: Date.now() };
  const host = await createWireDaemonHost(t, {
    nowRef,
    watchdogTimings: { stallSilenceMs: 60_000, denialGraceMs: 10_000 },
  });
  const { root, slug } = host.makeRepo("wire-r1-pause");
  const rt = host.wirePluginStack();

  const leadRes = await rt.surface.leadEnsure({ projectRoot: root });
  assert.ok(leadRes.ok);
  const pf = rt.registry.factoryForProject(slug);
  pf.setContract({ task: "T-PAUSE", workspace: root, gate: "true", artifact: "README.md" });

  const spawnReply = await handleSpoolRequest(
    rt.factory,
    { id: "s-pause", kind: "spawn", task: "T-PAUSE", provider: "pi/zcode/glm-5.3", arity: 1, prompt: "Start T-PAUSE" },
    { daemon: host.daemon },
    rt.registry,
  );
  assert.equal(spawnReply.ok, true);
  const peer = [...host.agents.values()].find((a) => a.labels?.seat === "agent" && a.labels?.task === "T-PAUSE")!;
  const peerCreatedAt = peer.createdAt!;
  const peerSession = (peer.persistence as { nativeHandle: string }).nativeHandle;
  const worktree = peer.cwd!;

  // Peer runs a real turn that writes a commit + dirty uncommitted edit, then Owner cancels (Pause by user)
  await host.runPeerTurn(peer.id, async ({ addUsage }) => {
    addUsage(800, 2_000, 120, 0.08);
    writeFileSync(join(worktree, "peer-work.txt"), "committed work\n");
    gitCommitChanges(worktree, "peer work commit");
    writeFileSync(join(worktree, "dirty-owner.txt"), "do not discard me\n");
    return { kind: "canceled" };
  });

  const wdPaused = readPeerWatchdogState(host.stateDir, slug, "T-PAUSE");
  assert.equal(wdPaused?.pausedByOwner, true);
  assert.equal(host.sent.filter((m) => m.agentId === peer.id).length, 1, "only initial spawn prompt; NO auto-nudge on Pause(user)");
  assert.equal(pf.ledger.eventsFor("T-PAUSE").some((e) => e.event === "needs_human"), false);
  const usagePaused = readProjectUsage(host.stateDir, slug)?.sessions[peer.id];
  assert.equal(usagePaused?.totalTokens, 2_920, "Meter flushed immediately on Pause(user)");
  assert.equal(usagePaused?.startedAt, peerCreatedAt, "startedAt preserved from agent.createdAt");

  // Reload PeerWatchdog/stack from disk and verify pausedByOwner survives + snapshot projects Paused by Owner
  rt.stopAll();
  const rt2 = host.wirePluginStack();
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-PAUSE")?.pausedByOwner, true);
  const snap = await rt2.surface.snapshot({ projectRoot: root });
  assert.equal(snap.ok, true);
  if (snap.ok) {
    const row = snap.view.panel.seats?.peers.find((p) => p.task === "T-PAUSE");
    assert.ok(row);
    assert.equal(row!.pausedByOwner, true);
    assert.equal(row!.statusLabel, "paused by owner");
    assert.equal(row!.canResume, true);
    assert.equal(row!.canHandBackToLead, true);
  }

  // History open does NOT clear pausedByOwner; direct interactive Paseo chat open DOES clear it
  await host.emitOpenBefore(peer.id, { purpose: "history", reason: "open" });
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-PAUSE")?.pausedByOwner, true);
  await host.emitOpenBefore(peer.id, { purpose: "interactive", reason: "resume" });
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-PAUSE")?.pausedByOwner, false);

  // Pause again -> completed turn also clears pausedByOwner
  await host.emitTurnAfter(peer.id, { kind: "canceled" });
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-PAUSE")?.pausedByOwner, true);
  await host.emitTurnAfter(peer.id, { kind: "completed" });
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-PAUSE")?.pausedByOwner, false);

  // Pause again -> factory.peer.resume RPC clears paused state and resumes live Peer
  await host.emitTurnAfter(peer.id, { kind: "canceled" });
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-PAUSE")?.pausedByOwner, true);
  const resumeRes = await rt2.surface.peerResume({ projectRoot: root, task: "T-PAUSE", message: "Resume from panel" });
  assert.equal(resumeRes.ok, true);
  assert.equal(readPeerWatchdogState(host.stateDir, slug, "T-PAUSE")?.pausedByOwner, false);
  assert.ok(host.sent.some((m) => m.agentId === peer.id && m.text === "Resume from panel"));

  // factory.peer.hand_back preserves dirty edits + live Peer, sets handedBackAt, suppresses nudges, posts git status + commit count
  const handBackRes = await rt2.surface.peerHandBack({ projectRoot: root, task: "T-PAUSE", note: "Owner handover note" });
  assert.equal(handBackRes.ok, true, handBackRes.ok ? "" : handBackRes.error);
  if (handBackRes.ok) {
    assert.equal(handBackRes.commitsAhead, 1);
    assert.ok(handBackRes.dirtyFiles.some((f) => f.includes("dirty-owner.txt")));
  }
  assert.equal(readFileSync(join(worktree, "dirty-owner.txt"), "utf8"), "do not discard me\n", "dirty uncommitted edit preserved");
  assert.equal(host.agents.get(peer.id)?.archivedAt, null, "live Peer kept alive");
  const wdHanded = readPeerWatchdogState(host.stateDir, slug, "T-PAUSE");
  assert.equal(wdHanded?.pausedByOwner, false);
  assert.ok(wdHanded?.handedBackAt);
  assert.ok(
    host.sent.some(
      (m) =>
        m.agentId === leadRes.agentId &&
        m.text.includes("dirty-owner.txt") &&
        /Commits ahead.*: 1/.test(m.text) &&
        m.text.includes("Owner handover note"),
    ),
  );
  // Advance past stall/denial thresholds -> handedBackAt suppresses watchdog nudges
  const sendsBeforeSweep = host.sent.filter((m) => m.agentId === peer.id).length;
  nowRef.current += 2 * 60_000;
  await rt2.leadMail.sweepPeers();
  assert.equal(host.sent.filter((m) => m.agentId === peer.id).length, sendsBeforeSweep, "handedBackAt suppresses watchdog nudges");
});

test("Scenario 4 (R2): Monotonic Attempt across re-contract, epoch-scoped MAX_ATTEMPTS, historical T-27b1 compatibility, additive Meter deltas, startedAt, and lead_verify/accept exclusion", async (t) => {
  const host = await createWireDaemonHost(t);
  const { root, slug } = host.makeRepo("wire-r2-mono");
  const rt = host.wirePluginStack();
  const leadRes = await rt.surface.leadEnsure({ projectRoot: root });
  assert.ok(leadRes.ok);
  const lead = host.agents.get(leadRes.agentId)!;
  const leadSession = (lead.persistence as { nativeHandle: string }).nativeHandle;
  writeJsonl(leadSession, [piUsageLine(5_000, 20_000, 1_000, 0.99)]);

  const pf = rt.registry.factoryForProject(slug);
  // Epoch 1 (gate: false) -> Attempts 1 and 2 RED through real Spool + GateQueue
  pf.setContract({ task: "T-MONO", workspace: root, gate: "false", artifact: "README.md" });
  const spawn1 = await handleSpoolRequest(
    rt.factory,
    { id: "sp-m1", kind: "spawn", task: "T-MONO", provider: "pi/zcode/glm-5.3", arity: 1, prompt: "Work T-MONO" },
    { daemon: host.daemon },
    rt.registry,
  );
  assert.equal(spawn1.ok, true);
  const peer = [...host.agents.values()].find((a) => a.labels?.seat === "agent" && a.labels?.task === "T-MONO")!;
  peer.createdAt = "2026-12-01T08:00:00.000Z";
  const peerSession = (peer.persistence as { nativeHandle: string }).nativeHandle;
  const wt = peer.cwd!;

  const submitClaim = async (id: string, note: string, usage?: [number, number, number, number]) => {
    writeFileSync(join(wt, "README.md"), `# ${note}\n`);
    const sha = gitCommitChanges(wt, note);
    if (usage) appendJsonl(peerSession, piUsageLine(usage[0], usage[1], usage[2], usage[3]));
    const reply = await handleSpoolRequest(
      rt.factory,
      {
        id,
        kind: "claim",
        task: "T-MONO",
        sha,
        agent: peer.id,
        handoff: { outcome: "complete", scope: note, verification: "ran gate", unknowns: "none" },
      },
      {
        gateQueue: rt.gateQueue,
        daemon: host.daemon,
        usageMeter: (m) => rt.usage.meterTaskBoundary(m),
      },
      rt.registry,
    );
    assert.equal(reply.ok, true, reply.ok ? "" : reply.message);
  };

  await submitClaim("cl-1", "attempt-1", [1_000, 2_000, 100, 0.10]);
  await until(() => assert.equal(pf.ledger.eventsFor("T-MONO").filter((e) => e.event === "gate_finished").length, 1));
  await submitClaim("cl-2", "attempt-2", [500, 1_000, 50, 0.05]);
  await until(() => assert.equal(pf.ledger.eventsFor("T-MONO").filter((e) => e.event === "gate_finished").length, 2));

  // Re-contract -> Epoch 2 (gate: false)
  pf.setContract({ task: "T-MONO", workspace: root, gate: "false", artifact: "README.md", resetPeer: false });
  await submitClaim("cl-3", "attempt-3", [300, 500, 30, 0.02]);
  await until(() => assert.equal(pf.ledger.eventsFor("T-MONO").filter((e) => e.event === "gate_finished").length, 3));

  const gate3 = pf.ledger.eventsFor("T-MONO").findLast((e) => e.event === "gate_finished");
  assert.ok(gate3 && gate3.event === "gate_finished");
  assert.equal(gate3.attempt, 3, "Epoch 2 first Claim is monotonic attempt 3 (NOT 1)");

  const report1Path = join(projectStateDir(host.stateDir, slug), "report-T-MONO-1.md");
  const report3Path = join(projectStateDir(host.stateDir, slug), "report-T-MONO-3.md");
  const gateLog1Path = join(projectStateDir(host.stateDir, slug), "gate-T-MONO-1.log");
  const gateLog3Path = join(projectStateDir(host.stateDir, slug), "gate-T-MONO-3.log");
  assert.equal(existsSync(report1Path), true);
  assert.equal(existsSync(gateLog1Path), true);
  assert.equal(existsSync(gateLog3Path), true);
  assert.match(readFileSync(report3Path, "utf8"), /- Attempt: 3 \(1 of 1 in epoch\)/);

  // Epoch 2 allows Attempts 3, 4, 5 (MAX_ATTEMPTS = 3 in Epoch 2) before attempt-ceiling { attempt: 5, gate }
  await submitClaim("cl-4", "attempt-4");
  await until(() => assert.equal(pf.ledger.eventsFor("T-MONO").filter((e) => e.event === "gate_finished").length, 4));
  await submitClaim("cl-5", "attempt-5");
  await until(() => assert.equal(pf.ledger.eventsFor("T-MONO").filter((e) => e.event === "gate_finished").length, 5));
  const gate5 = pf.ledger.eventsFor("T-MONO").findLast((e) => e.event === "gate_finished");
  assert.ok(gate5 && gate5.event === "gate_finished" && gate5.attempt === 5);

  const ceilingEvt = pf.needsHuman({ task: "T-MONO", reason: "attempt-ceiling", evidence: { attempt: 5, gate: gate5.seq } });
  assert.equal(ceilingEvt.reason, "attempt-ceiling");
  assert.match(readFileSync(join(projectStateDir(host.stateDir, slug), "report-T-MONO-5.md"), "utf8"), /- Attempt: 5 \(3 of 3 in epoch\)/);
  assert.deepEqual(validateHistoryCausality(pf.ledger.eventsFor("T-MONO")), []);

  // Verify additive Meter deltas + startedAt preservation + foldTasks sum
  const taskMeters = pf.ledger.eventsFor("T-MONO").filter((e) => e.event === "meter_written");
  assert.equal(taskMeters.length, 3, "only the 3 claims with token growth wrote meter_written");
  assert.deepEqual(taskMeters.map((m) => m.usage), [
    { inputTokens: 1_000, cachedInputTokens: 2_000, outputTokens: 100, totalCostUsd: 0.1 },
    { inputTokens: 500, cachedInputTokens: 1_000, outputTokens: 50, totalCostUsd: 0.05 },
    { inputTokens: 300, cachedInputTokens: 500, outputTokens: 30, totalCostUsd: 0.02 },
  ]);
  const usageFile = readProjectUsage(host.stateDir, slug);
  assert.equal(usageFile?.sessions[peer.id]?.startedAt, "2026-12-01T08:00:00.000Z");

  // lead_verify + accept must NEVER emit Lead tokens onto a Task
  pf.setContract({ task: "T-VERIFY", workspace: root, gate: "true", artifact: "README.md" });
  writeFileSync(join(root, "README.md"), "# verify\n");
  const verifyContractSha = gitCommitChanges(root, "root for verify");
  const lvReply = await handleSpoolRequest(
    rt.factory,
    { id: "cl-lv", kind: "claim", task: "T-VERIFY", sha: verifyContractSha, agent: lead.id, mechanical: "lead_verify" },
    { gateQueue: rt.gateQueue, daemon: host.daemon, usageMeter: (m) => rt.usage.meterTaskBoundary(m) },
    rt.registry,
  );
  assert.equal(lvReply.ok, true);
  await until(() => assert.equal(pf.ledger.eventsFor("T-VERIFY").some((e) => e.event === "gate_finished" && e.verdict === "green"), true));
  const accReply = await handleSpoolRequest(
    rt.factory,
    { id: "acc-lv", kind: "accept", task: "T-VERIFY", attempt: 1, submitter: "lead" },
    { gateQueue: rt.gateQueue, daemon: host.daemon, usageMeter: (m) => rt.usage.meterTaskBoundary(m) },
    rt.registry,
  );
  assert.equal(accReply.ok, true);
  assert.equal(pf.ledger.eventsFor("T-VERIFY").filter((e) => e.event === "meter_written").length, 0, "lead_verify/accept never emits Lead meter_written onto Task");
  await rt.usage.flushAgent(lead, { slug });
  assert.equal(readProjectUsage(host.stateDir, slug)?.sessions[lead.id]?.seat, "lead");

  // Cloned pos-tax-android-1f0d84 T-27b1 historical duplicate-attempt: 1 ledger remains readable
  const histRepo = host.makeRepo("pos-tax-android-hist");
  const ts = "2026-12-01T00:00:00.000Z";
  const histLedger = [
    { seq: 1, ts, event: "contract_set", task: "T-27b1", workspace: histRepo.root, gate: "true", artifact: "README.md" },
    { seq: 2, ts, event: "claim_reported", task: "T-27b1", attempt: 1, sha: "aaa" },
    { seq: 3, ts, event: "gate_finished", task: "T-27b1", attempt: 1, exit: 1, verdict: "red", note: "r1" },
    { seq: 4, ts, event: "report_written", task: "T-27b1", attempt: 1, path: "/tmp/r1.md" },
    { seq: 5, ts, event: "claim_reported", task: "T-27b1", attempt: 2, sha: "bbb" },
    { seq: 6, ts, event: "gate_finished", task: "T-27b1", attempt: 2, exit: 1, verdict: "red", note: "r2" },
    { seq: 7, ts, event: "report_written", task: "T-27b1", attempt: 2, path: "/tmp/r2.md" },
    { seq: 8, ts, event: "peer_asked", task: "T-27b1", kind: "clarify", summary: "ask", source: "agent_ask" },
    { seq: 9, ts, event: "contract_set", task: "T-27b1", workspace: histRepo.root, gate: "true", artifact: "README.md" },
    { seq: 10, ts, event: "claim_reported", task: "T-27b1", attempt: 1, sha: "ccc" },
    { seq: 11, ts, event: "gate_finished", task: "T-27b1", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: "ccc" },
    { seq: 12, ts, event: "report_written", task: "T-27b1", attempt: 1, path: "/tmp/r3.md" },
    { seq: 13, ts, event: "attempt_accepted", task: "T-27b1", attempt: 1, accepted_by: "lead" },
  ];
  writeJsonl(join(projectStateDir(host.stateDir, histRepo.slug), "ledger.jsonl"), histLedger);
  const histFactory = createFactory({ stateDir: projectStateDir(host.stateDir, histRepo.slug) });
  assert.deepEqual(validateHistoryCausality(histFactory.ledger.eventsFor("T-27b1")), []);
  assert.equal(projectTask(histFactory.ledger.eventsFor("T-27b1"), "T-27b1").acceptance?.attempt, 1);
  assert.equal(foldTasks(histFactory.ledger.eventsFor("T-27b1"))[0]?.status, "accepted");
});

test("Scenario 5 (R3): Cloned pos-tax-android-1f0d84 self-heals project.json.supervisor on boot and advances deliveredTopologyRevision ONLY post-ack", async (t) => {
  const host = await createWireDaemonHost(t);
  const repoDir = join(host.dir, "pos-tax-android");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# pos-tax-android\n");
  gitCommitAll(repoDir, "init");
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const liveSlug = resolved.slug;

  const clonedSlug = "pos-tax-android-1f0d84";
  const staleSup = "a9cfab15-ebc1-4daa-ae1b-dc06e9c3e792";
  const canonicalSup = "ff8a453a-6d44-4ade-bfee-b8707d397bb1";
  const leadId = "09047787-2cdd-47cf-8e44-7ca72a3fa184";

  // Seed live Lead & Supervisor in host inside real daemon workspace for repoDir
  const liveWs = await host.daemon.workspaces!.open({ cwd: repoDir });
  const leadHandle = await host.daemon.workspaces!.ref(liveWs.id).agents.create({ config: { provider: "pi/zcode/glm-5.3" }, title: "Lead", labels: { seat: "lead", project: liveSlug } });
  const supHandle = await host.daemon.workspaces!.ref(liveWs.id).agents.create({ config: { provider: "pi/zcode/glm-5.3" }, title: "Supervisor", labels: { seat: "supervisor", project: liveSlug, product: "pos-tax" } });
  const activeLeadId = leadHandle.id;

  // Cloned exact pos-tax-android-1f0d84 fixture + live repo project both in pos-tax Product with stale supervisors
  writeProjectRegistration(host.stateDir, clonedSlug, {
    root: join(host.dir, "pos-tax-android-cloned"),
    name: "pos-tax-android",
    productSlug: "pos-tax",
    supervisor: staleSup,
    lead: leadId,
    workspaceId: "ws-android",
    deliveredTopologyRevision: 4,
  });
  writeProjectRegistration(host.stateDir, liveSlug, {
    root: repoDir,
    name: "pos-tax-android",
    productSlug: "pos-tax",
    supervisor: staleSup,
    lead: activeLeadId,
    workspaceId: liveWs.id,
    deliveredTopologyRevision: 4,
  });
  writeProductRegistration(host.stateDir, {
    schemaVersion: 1,
    slug: "pos-tax",
    name: "POS Tax",
    primaryProject: liveSlug,
    members: [
      { slug: clonedSlug, role: "mobile-cloned", dependsOn: [], contractPaths: ["app/**"], contractPolicy: "read-only" },
      { slug: liveSlug, role: "mobile", dependsOn: [], contractPaths: ["app/**"], contractPolicy: "read-only" },
    ],
    topologyRevision: 5,
    supervisor: supHandle.id,
    workspaceId: liveWs.id,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  // Boot real contribute(server) with PASEO_HOME pointed at host.home
  const prevHome = process.env.HOME;
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.HOME = host.userHome;
  process.env.PASEO_HOME = host.home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });

  const serverHooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown> | unknown>();
  const rpcMap = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown> | unknown>();
  const server = {
    addHook: (name: string, handler: (payload: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
      serverHooks.set(name, handler);
      return () => serverHooks.delete(name);
    },
    handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
      rpcMap.set(contract.name, handler);
      host.rpcHandlers.set(contract.name, handler);
      return () => {
        rpcMap.delete(contract.name);
        host.rpcHandlers.delete(contract.name);
      };
    },
  } as unknown as Parameters<typeof contribute>[0];

  const stopPlugin = contribute(server);
  t.after(() => stopPlugin());

  // 1. Boot self-heals project.json.supervisor to null/undefined while resolving canonical Product Supervisor
  const healedClone = readProjectRegistration(host.stateDir, clonedSlug);
  assert.equal(healedClone?.supervisor, undefined, "boot self-healed cloned pos-tax-android-1f0d84 project.json.supervisor");
  assert.equal(healedClone?.deliveredTopologyRevision, 4);
  const healedLive = readProjectRegistration(host.stateDir, liveSlug);
  assert.equal(healedLive?.supervisor, undefined, "boot self-healed live project.json.supervisor");
  assert.deepEqual(resolveSupervisorBinding(host.stateDir, liveSlug), {
    supervisor: supHandle.id,
    source: "product",
    staleProjectSupervisor: null,
  });
  void canonicalSup;

  // 2. Capture paseoApi via real snapshot RPC, then verify queued mail topology rev=5 advances ONLY on completed turn.after.
  // First mark Lead as already past Turn 1 (lastUserMessageAt set) so Turn 2+ carries [Product Topology Update rev=5].
  const activeLead = host.agents.get(activeLeadId)!;
  activeLead.lastUserMessageAt = new Date().toISOString();
  const snapHandler = rpcMap.get("factory.snapshot");
  assert.ok(snapHandler);
  await snapHandler!({ projectRoot: repoDir }, { paseo: host.daemon });

  const dispatchHandler = rpcMap.get("factory.lead.dispatch");
  assert.ok(dispatchHandler);
  const disp1 = (await dispatchHandler!({ projectRoot: repoDir, message: "Check topology rev 5" }, { paseo: host.daemon })) as { ok: boolean; error?: string };
  assert.equal(disp1.ok, true, disp1.error);
  await until(() => assert.ok(host.sent.some((m) => m.agentId === activeLeadId && /\[Product Topology Update rev=5\]/.test(m.text))));

  // Before turn ack: STILL 4
  assert.equal(readProjectRegistration(host.stateDir, liveSlug)?.deliveredTopologyRevision, 4);

  // Failed turn.after -> STILL 4
  const turnHook = serverHooks.get("agent.turn.after")!;
  await turnHook({ agent: { id: activeLeadId, cwd: repoDir }, outcome: { kind: "failed" }, turnId: "t-fail" }, { paseo: host.daemon });
  await until(() => assert.ok(host.sent.filter((m) => m.agentId === activeLeadId).length >= 2));
  assert.equal(readProjectRegistration(host.stateDir, liveSlug)?.deliveredTopologyRevision, 4, "failed turn must not advance deliveredTopologyRevision");

  // Completed turn.after -> advances to 5!
  await turnHook({ agent: { id: activeLeadId, cwd: repoDir }, outcome: { kind: "completed" }, turnId: "t-ok" }, { paseo: host.daemon });
  await until(() => assert.equal(readProjectRegistration(host.stateDir, liveSlug)?.deliveredTopologyRevision, 5));

  // 3. Turn-1 pendingHandoff with NO queued mail: bump product topologyRevision to 6, rotate Lead, verify rev=6 advances ONLY on completed Turn-1 ack
  const prod = readProductRegistration(host.stateDir, "pos-tax")!;
  writeProductRegistration(host.stateDir, { ...prod, topologyRevision: 6 });
  const handoffHandler = rpcMap.get("factory.handoff.replace.now");
  assert.ok(handoffHandler);
  await handoffHandler!({ projectRoot: repoDir, seat: "lead" }, { paseo: host.daemon });
  await until(() => {
    const nextLead = readProjectRegistration(host.stateDir, liveSlug)?.lead;
    assert.ok(nextLead && nextLead !== activeLeadId);
    assert.ok(host.sent.some((m) => m.agentId === nextLead && /\[paseo-factory seat kickoff packet · role=lead/.test(m.text)));
  });
  const successorId = readProjectRegistration(host.stateDir, liveSlug)!.lead!;
  assert.equal(readProjectRegistration(host.stateDir, liveSlug)?.deliveredTopologyRevision, undefined, "Turn-1 handoff stays unset before ack");

  // Canceled Turn-1 does not advance
  await turnHook({ agent: { id: successorId, cwd: repoDir }, outcome: { kind: "canceled" }, turnId: "t1-cancel" }, { paseo: host.daemon });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(readProjectRegistration(host.stateDir, liveSlug)?.deliveredTopologyRevision, undefined);

  // Completed Turn-1 advances deliveredTopologyRevision to 6
  const disp2 = (await dispatchHandler!({ projectRoot: repoDir, message: "Follow up after cancel" }, { paseo: host.daemon })) as { ok: boolean; error?: string };
  assert.equal(disp2.ok, true, disp2.error);
  await until(() => assert.ok(host.sent.filter((m) => m.agentId === successorId).length >= 2, `sent to ${successorId}: ${JSON.stringify(host.sent.filter((m) => m.agentId === successorId))}`));
  await turnHook({ agent: { id: successorId, cwd: repoDir }, outcome: { kind: "completed" }, turnId: "t1-ok" }, { paseo: host.daemon });
  await until(() => assert.equal(readProjectRegistration(host.stateDir, liveSlug)?.deliveredTopologyRevision, 6));
});
