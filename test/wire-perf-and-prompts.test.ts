import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import type { PeerDisposition } from "../src/events.ts";
import {
  LEAD_STORE_RELEASE_LAW,
  ROLE_PROMPT_BYTE_BUDGETS,
  SUPERVISOR_STORE_RELEASE_BOUNDARY,
  renderRoleContract,
  renderSeatBootstrapPrompt,
  type StoreReleaseContractGate,
} from "../src/roles-contract.ts";
import { setProjectStoreReleaseSettings } from "../src/project-settings.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { enqueueLeadMail } from "../plugin/server/core/mailbox.ts";
import { writeProductRegistration } from "../plugin/server/core/products.ts";
import {
  ensureProjectRegistered,
  projectStateDir,
  resolveProject,
  writeProjectRegistration,
} from "../plugin/server/core/project.ts";
import { readProjectUsage } from "../plugin/server/core/usage-status.ts";
import { saveVaultConfig } from "../plugin/server/core/vault.ts";
import {
  DAEMON_WS_IDLE_TIMEOUT_MS,
  closeDaemonWsPool,
  daemonClientIdForHome,
  daemonWsRequestPayload,
  getDaemonWsPoolSize,
  setDaemonWsIdleTimeoutMs,
} from "../plugin/server/daemon-cli.ts";
import { createGateQueue } from "../plugin/server/gate-queue.ts";
import { createLeadMailRuntime, type LeadTurnEndedInput } from "../plugin/server/lead-mailbox.ts";
import { createProductService } from "../plugin/server/product-service.ts";
import { factoryRegistryFor } from "../plugin/server/projects.ts";
import {
  injectRoleOnCreate,
  injectSessionEnv,
  type AgentCreateRequest,
} from "../plugin/server/roles.ts";
import { createStateHub, type StateHubEmitEvent } from "../plugin/server/state-hub.ts";
import {
  createSurfaceHandlers,
  type SurfaceAgentSnapshot,
  type SurfaceDaemonApi,
} from "../plugin/server/surface-rpc.ts";
import { createUsageRuntime } from "../plugin/server/usage-rollup.ts";
import { disposeDir, gitCommitAll, makeTempDir, repoRoot } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const STORE_RELEASE_SKILL_PATH = "/Users/andrewpham/.gemini/config/skills/mobile-store-release/SKILL.md";
const DISPOSITIONS: readonly PeerDisposition[] = ["engineer", "scout", "architect", "reviewer"];

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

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

function makeGitRepo(parentDir: string, name: string, options: { mobile?: boolean; openDesign?: boolean; openDesignName?: string } = {}): string {
  const root = join(parentDir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), `# ${name}\n`);
  if (options.mobile) {
    mkdirSync(join(root, ".store-release"), { recursive: true });
    writeFileSync(join(root, ".store-release", "manifest.json"), JSON.stringify({ platforms: ["android", "ios"] }));
  }
  if (options.openDesign) {
    mkdirSync(join(root, "design"), { recursive: true });
    writeFileSync(
      join(root, "design", "open-design-link.json"),
      JSON.stringify({
        projectId: `od-${name}`,
        projectName: options.openDesignName ?? `OpenDesign ${name}`,
        sourceUpdatedAt: 1,
        syncedAt: "2026-12-15T00:00:00Z",
        screenCount: 8,
        files: [],
        digest: "deadbeef",
      }),
    );
  }
  gitCommitAll(root, `init ${name}`);
  return realpathSync.native(root);
}

// ============================================================================
// Scenario 1 (R4): Prompt Budgets, Store Release Sub-caps & Driver Removal
// ============================================================================

test("wire R4 prompts: real renderRoleContract, renderSeatBootstrapPrompt & injectRoleOnCreate satisfy tightened budgets, SKILL.md pointer, and zero Driver mentions across all permutations", (t) => {
  const dir = realpathSync.native(makeTempDir("wire-prompts-"));
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  // Law constants strictly within caps + SKILL.md pointer
  assert.deepEqual(ROLE_PROMPT_BYTE_BUDGETS, { supervisor: 4096, lead: 8192, agent: 3584 });
  assert.ok(LEAD_STORE_RELEASE_LAW.startsWith("Store Release Discipline:"));
  assert.ok(SUPERVISOR_STORE_RELEASE_BOUNDARY.startsWith("Store Release Boundary:"));
  assert.match(LEAD_STORE_RELEASE_LAW.split(";")[0] ?? "", /Console handoff guide.*Hole.*day0.*account-policy/);
  assert.match(SUPERVISOR_STORE_RELEASE_BOUNDARY.split(";")[0] ?? "", /Console handoff guide.*Hole.*day0.*account-policy/);
  assert.ok(
    utf8Bytes(LEAD_STORE_RELEASE_LAW) <= 450,
    `LEAD_STORE_RELEASE_LAW ${utf8Bytes(LEAD_STORE_RELEASE_LAW)} B exceeds 450 B`,
  );
  assert.ok(
    utf8Bytes(SUPERVISOR_STORE_RELEASE_BOUNDARY) <= 350,
    `SUPERVISOR_STORE_RELEASE_BOUNDARY ${utf8Bytes(SUPERVISOR_STORE_RELEASE_BOUNDARY)} B exceeds 350 B`,
  );
  assert.ok(LEAD_STORE_RELEASE_LAW.includes(STORE_RELEASE_SKILL_PATH), "LEAD_STORE_RELEASE_LAW points to SKILL.md");
  assert.ok(
    SUPERVISOR_STORE_RELEASE_BOUNDARY.includes(STORE_RELEASE_SKILL_PATH),
    "SUPERVISOR_STORE_RELEASE_BOUNDARY points to SKILL.md",
  );
  assert.doesNotMatch(LEAD_STORE_RELEASE_LAW, /\bDriver\b/i);
  assert.doesNotMatch(SUPERVISOR_STORE_RELEASE_BOUNDARY, /\bDriver\b/i);

  const storeReleaseVariants = [
    { label: "off-hidden", mode: "off" as const, mobile: false, gate: { leadEnabled: false, supervisorTier: "hidden" as const } satisfies StoreReleaseContractGate },
    { label: "off-hint", mode: "off" as const, mobile: true, gate: { leadEnabled: false, supervisorTier: "off-hint" as const } satisfies StoreReleaseContractGate },
    { label: "on-request-full", mode: "on-request" as const, mobile: true, gate: { leadEnabled: true, supervisorTier: "full" as const } satisfies StoreReleaseContractGate },
    { label: "auto-staging-full", mode: "auto-staging" as const, mobile: true, gate: { leadEnabled: true, supervisorTier: "full" as const } satisfies StoreReleaseContractGate },
  ] as const;

  const metadataVariants = [
    {
      label: "ascii",
      parentSeg: "ascii-workspace",
      dirName: "ascii-app",
      task: "T-01",
      utf8Task: "T-01",
      goal: "Implement checkout persistence and verify tests.",
    },
    {
      label: "utf8",
      parentSeg: "dự-án-ứng-dụng-di-động-2026",
      dirName: "mobile-app-utf8",
      task: "T-99-utf8",
      utf8Task: "T-99-tính-năng",
      goal: "Thiết kế giao diện thanh toán tiếng Việt và kiểm thử đầy đủ 🚀.",
    },
  ] as const;

  const productModes = ["standalone", "primary", "member"] as const;
  const openDesignModes = [false, true] as const;

  const siblingRoot = makeGitRepo(dir, "sibling-backend");
  const siblingResolved = resolveProject(siblingRoot);
  assert.ok(siblingResolved.ok);

  const repoCache = new Map<string, { root: string; slug: string }>();
  for (const meta of metadataVariants) {
    for (const openDesign of openDesignModes) {
      for (const mobile of [false, true] as const) {
        const key = `${meta.label}-${openDesign}-${mobile}`;
        const root = makeGitRepo(join(dir, "repos", key, meta.parentSeg), meta.dirName, {
          mobile,
          openDesign,
          openDesignName: meta.label === "utf8" ? "Ứng dụng Quản lý Thiết bị Di động 🚀" : "Ascii Mobile App",
        });
        const res = resolveProject(root);
        assert.ok(res.ok);
        repoCache.set(key, { root: res.root, slug: res.slug });
      }
    }
  }

  let permutationsChecked = 0;

  for (const meta of metadataVariants) {
    for (const openDesign of openDesignModes) {
      for (const productMode of productModes) {
        for (const sr of storeReleaseVariants) {
          const comboSlug = `${meta.label}-${openDesign ? "od" : "nood"}-${productMode}-${sr.label}`;
          const comboStateDir = join(stateDir, productMode);
          rmSync(join(comboStateDir, "projects"), { recursive: true, force: true });
          rmSync(join(comboStateDir, "products"), { recursive: true, force: true });
          mkdirSync(comboStateDir, { recursive: true });
          const cachedRepo = repoCache.get(`${meta.label}-${openDesign}-${sr.mobile}`)!;
          const repoRootDir = cachedRepo.root;
          const slug = cachedRepo.slug;
          writeProjectRegistration(comboStateDir, slug, { root: repoRootDir });
          setProjectStoreReleaseSettings(comboStateDir, slug, { mode: sr.mode });

          if (productMode !== "standalone") {
            writeProjectRegistration(comboStateDir, siblingResolved.slug, { root: siblingResolved.root });
            const prodSlug = `prod-${comboSlug.slice(0, 24)}`;
            const primarySlug = productMode === "primary" ? slug : siblingResolved.slug;
            const prodNow = new Date().toISOString();
            writeProductRegistration(comboStateDir, {
              schemaVersion: 1,
              slug: prodSlug,
              name: `Product ${meta.label}`,
              primaryProject: primarySlug,
              topologyRevision: 2,
              createdAt: prodNow,
              updatedAt: prodNow,
              members: [
                {
                  slug: primarySlug,
                  role: productMode === "primary" ? "mobile" : "backend",
                  dependsOn: [],
                  contractPaths: ["contracts/"],
                  contractPolicy: "read-only",
                },
                {
                  slug: productMode === "primary" ? siblingResolved.slug : slug,
                  role: productMode === "primary" ? "backend" : "mobile",
                  dependsOn: [primarySlug],
                  contractPaths: ["api/"],
                  contractPolicy: "read-only",
                },
              ],
            });
            writeProjectRegistration(comboStateDir, slug, { root: repoRootDir, productSlug: prodSlug });
            writeProjectRegistration(comboStateDir, siblingResolved.slug, { root: siblingResolved.root, productSlug: prodSlug });
          }

          const project = { root: repoRootDir, slug };

          // 1) Supervisor & Lead: renderRoleContract + renderSeatBootstrapPrompt + injectRoleOnCreate
          for (const seat of ["supervisor", "lead"] as const) {
            const contract = renderRoleContract(seat, { project, storeRelease: sr.gate });
            const budget = ROLE_PROMPT_BYTE_BUDGETS[seat];
            const contractBytes = utf8Bytes(contract);
            assert.ok(
              contractBytes <= Math.floor(budget * 0.95),
              `${comboSlug} renderRoleContract(${seat})=${contractBytes} B must stay strictly under ${budget} B with >=5% headroom`,
            );
            assert.doesNotMatch(contract, /\bDriver\b/i, `${comboSlug} renderRoleContract(${seat}) has zero Driver mentions`);

            if (meta.label === "utf8") {
              const utf8SlugContract = renderRoleContract(seat, {
                project: { root: repoRootDir, slug: "tính-năng-di-động-utf8-🚀" },
                storeRelease: sr.gate,
              });
              const utf8BytesLen = utf8Bytes(utf8SlugContract);
              assert.ok(
                utf8BytesLen <= Math.floor(budget * 0.95),
                `${comboSlug} utf8-slug renderRoleContract(${seat})=${utf8BytesLen} B exceeds headroom under ${budget} B`,
              );
              assert.doesNotMatch(utf8SlugContract, /\bDriver\b/i);
            }

            const bootstrap = renderSeatBootstrapPrompt({
              seat,
              home: join(dir, "home"),
              stateDir: comboStateDir,
              nodePath: process.execPath,
              path: "/usr/bin:/bin",
              lane: "pi/zai/glm-5.3",
              project,
              storeRelease: sr.gate,
            });
            assert.doesNotMatch(bootstrap, /\bDriver\b/i, `${comboSlug} renderSeatBootstrapPrompt(${seat}) has zero Driver mentions`);
            assert.ok(!bootstrap.includes("The Driver handles bounded re-pokes"), `${comboSlug} bootstrap omits obsolete Driver text`);

            if (sr.gate.leadEnabled) {
              assert.ok(contract.includes(STORE_RELEASE_SKILL_PATH), `${comboSlug} ${seat} contract includes SKILL.md pointer`);
              assert.ok(bootstrap.includes(STORE_RELEASE_SKILL_PATH), `${comboSlug} ${seat} bootstrap includes SKILL.md pointer`);
              assert.ok(contract.includes("Console handoff guide"), `${comboSlug} ${seat} contract includes Console handoff guide`);
            } else if (sr.gate.supervisorTier === "hidden") {
              assert.doesNotMatch(contract, /Store Release|Console handoff guide/, `${comboSlug} ${seat} hidden omits Store Release`);
            } else if (seat === "supervisor" && sr.gate.supervisorTier === "off-hint") {
              assert.ok(contract.includes("Store Release Hint:"), `${comboSlug} supervisor off-hint includes hint`);
              assert.doesNotMatch(contract, /Console handoff guide/, `${comboSlug} supervisor off-hint omits Console handoff guide`);
            }

            // Legacy / Pi injectRoleOnCreate embeds systemPrompt directly
            const injected = injectRoleOnCreate<AgentCreateRequest>(
              { config: { provider: "pi/zai/glm-5.3", cwd: repoRootDir, title: seat === "supervisor" ? "Supervisor" : "Lead" } },
              comboStateDir,
              userHome,
              { liveRoleContract: false },
            );
            assert.ok(injected !== undefined, `${comboSlug} injectRoleOnCreate(${seat}) succeeded`);
            const sysPrompt = injected.config.systemPrompt ?? "";
            assert.doesNotMatch(sysPrompt, /\bDriver\b/i, `${comboSlug} injectRoleOnCreate(${seat}) has zero Driver mentions`);
            if (sr.gate.leadEnabled && !(seat === "supervisor" && productMode === "member")) {
              // Note: for Product member, Supervisor resolves aggregate product StoreRelease capability (also mobile here!)
              assert.ok(sysPrompt.includes(STORE_RELEASE_SKILL_PATH), `${comboSlug} injectRoleOnCreate(${seat}) includes SKILL.md pointer`);
            }
            if (sr.gate.leadEnabled && seat === "supervisor" && productMode === "member") {
              assert.ok(sysPrompt.includes(STORE_RELEASE_SKILL_PATH), `${comboSlug} member Supervisor inherits full SKILL.md pointer`);
            }

            // Also verify liveRoleContract injectRoleOnCreate + injectSessionEnv
            const liveCreated = injectRoleOnCreate<AgentCreateRequest>(
              { config: { provider: "codex/gpt-5.4", cwd: repoRootDir, title: seat === "supervisor" ? "Supervisor" : "Lead" } },
              comboStateDir,
              userHome,
              { liveRoleContract: true },
            );
            assert.ok(liveCreated !== undefined);
            const opened = injectSessionEnv(
              {
                agentId: `${seat}-${comboSlug}`,
                cwd: repoRootDir,
                provider: "codex/gpt-5.4",
                reason: "create",
                purpose: "interactive",
                env: { ...(liveCreated.env ?? {}) },
              },
              comboStateDir,
              userHome,
              { liveRoleContract: true },
            );
            const liveAppend = opened?.appendSystemPrompt?.[0] ?? "";
            assert.doesNotMatch(liveAppend, /\bDriver\b/i, `${comboSlug} live ${seat} appendSystemPrompt has zero Driver mentions`);
          }

          // 2) Peer across all 4 dispositions: renderRoleContract + injectRoleOnCreate
          for (const disposition of DISPOSITIONS) {
            const peerContract = renderRoleContract("agent", {
              project: meta.label === "utf8" ? { root: repoRootDir, slug: "tính-năng-di-động-utf8-🚀" } : project,
              task: meta.utf8Task,
              disposition,
            });
            const peerBytes = utf8Bytes(peerContract);
            assert.ok(
              peerBytes <= Math.floor(ROLE_PROMPT_BYTE_BUDGETS.agent * 0.95),
              `${comboSlug} renderRoleContract(agent:${disposition})=${peerBytes} B must stay strictly under ${ROLE_PROMPT_BYTE_BUDGETS.agent} B with >=5% headroom`,
            );
            assert.doesNotMatch(peerContract, /\bDriver\b/i, `${comboSlug} peer(${disposition}) has zero Driver mentions`);

            const worktreeDir = join(projectStateDir(comboStateDir, slug), "worktrees", meta.task);
            mkdirSync(worktreeDir, { recursive: true });
            writeFileSync(
              join(projectStateDir(comboStateDir, slug), "ledger.jsonl"),
              `${JSON.stringify({
                event: "contract_set",
                seq: 1,
                ts: new Date().toISOString(),
                task: meta.task,
                workspace: repoRootDir,
                gate: "npm test",
                disposition,
                description: meta.goal,
              })}\n`,
            );

            const peerCreated = injectRoleOnCreate<AgentCreateRequest>(
              { config: { provider: "pi/zai/glm-5.3", cwd: worktreeDir, title: meta.task } },
              comboStateDir,
              userHome,
              { liveRoleContract: false },
            );
            assert.ok(peerCreated !== undefined);
            const peerSysPrompt = peerCreated.config.systemPrompt ?? "";
            assert.doesNotMatch(peerSysPrompt, /\bDriver\b/i, `${comboSlug} injectRoleOnCreate(agent:${disposition}) has zero Driver mentions`);
            assert.ok(peerSysPrompt.includes(`You are an independent ${disposition}`), `${comboSlug} peer(${disposition}) injected right disposition`);
            permutationsChecked += 1;
          }
        }
      }
    }
  }

  assert.equal(permutationsChecked, 2 * 2 * 3 * 4 * 4, "exercised all 192 real prompt permutations");
});

// ============================================================================
// Scenario 2 (R4): Pooled WS Client (plugin/server/daemon-cli.ts)
// ============================================================================

test("wire R4 pooled WS client: 20 sequential & concurrent daemonWsRequestPayload calls share 1 WS connection, deterministic clientId, auto-reconnect, and clean process exit", async (t) => {
  let totalConnections = 0;
  const clientIds: string[] = [];
  const sockets = new Set<Duplex>();
  const receivedRequestIds: string[] = [];

  const server = createServer();
  server.on("upgrade", (req, socket) => {
    totalConnections += 1;
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    let pending: Buffer = Buffer.alloc(0);
    const send = (message: Record<string, unknown>) => {
      if (!socket.destroyed) {
        socket.write(encodeWsText(JSON.stringify({ type: "session", message })));
      }
    };
    socket.on("data", (chunk: Buffer) => {
      const decoded = decodeWsFrames(Buffer.concat([pending, chunk]));
      pending = decoded.rest;
      for (const text of decoded.texts) {
        const env = JSON.parse(text) as Record<string, unknown>;
        if (env.type === "hello") {
          clientIds.push(String(env.clientId ?? ""));
          send({ type: "status", payload: { status: "server_info" } });
          continue;
        }
        if (env.type === "session" && typeof env.message === "object" && env.message !== null) {
          const msg = env.message as Record<string, unknown>;
          const requestId = String(msg.requestId ?? "");
          receivedRequestIds.push(requestId);
          const delayMs = typeof msg.delayMs === "number" ? msg.delayMs : 0;
          const reply = () =>
            send({
              type: "wire_rpc_response",
              payload: { requestId, idx: msg.idx, mode: msg.mode },
            });
          if (delayMs > 0) setTimeout(reply, delayMs).unref();
          else reply();
        }
      }
      if (decoded.closed) {
        socket.write(Buffer.from([0x88, 0x00]));
        socket.end();
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");

  const home = realpathSync.native(makeTempDir("wire-ws-pool-"));
  disposeDir(t, home);
  writeFileSync(join(home, "paseo.pid"), `${JSON.stringify({ pid: process.pid, listen: `127.0.0.1:${address.port}` })}\n`);
  writeFileSync(join(home, "local-credential"), "wire-pool-secret\n");

  t.after(() => {
    closeDaemonWsPool(home);
    setDaemonWsIdleTimeoutMs(DAEMON_WS_IDLE_TIMEOUT_MS);
    for (const s of sockets) s.destroy();
    server.closeAllConnections?.();
    server.close();
  });

  // 10 concurrent + 10 sequential = 20 multiplexed RPCs over 1 WS session
  const concurrentCalls = Array.from({ length: 10 }, (_, idx) =>
    daemonWsRequestPayload<{ requestId: string; idx: number; mode: string }>(
      home,
      { type: "wire_rpc_request", idx, mode: "concurrent", delayMs: (9 - idx) * 2 },
      "wire_rpc_response",
    )!,
  );
  const concurrentReplies = await Promise.all(concurrentCalls);
  for (let i = 0; i < concurrentReplies.length; i++) {
    const r = concurrentReplies[i]!;
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.payload.idx, i);
      assert.equal(r.payload.mode, "concurrent");
    }
  }

  for (let idx = 10; idx < 20; idx++) {
    const r = await daemonWsRequestPayload<{ requestId: string; idx: number; mode: string }>(
      home,
      { type: "wire_rpc_request", idx, mode: "sequential" },
      "wire_rpc_response",
    )!;
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.payload.idx, idx);
      assert.equal(r.payload.mode, "sequential");
    }
  }

  assert.equal(totalConnections, 1, "20 concurrent & sequential calls share exactly 1 WS connection");
  assert.equal(clientIds.length, 1);
  const expectedClientId = daemonClientIdForHome(home);
  assert.equal(clientIds[0], expectedClientId);
  assert.match(expectedClientId, new RegExp(`^paseo-factory-surface-${process.pid}-[a-f0-9]{8}$`));
  assert.equal(new Set(receivedRequestIds).size, 20, "all 20 multiplexed calls carried unique requestIds");
  assert.equal(getDaemonWsPoolSize(), 1);

  // Server-initiated close -> automatic reconnect on next request
  for (const s of [...sockets]) {
    s.write(Buffer.from([0x88, 0x00]));
    s.end();
  }
  await until(() => assert.equal(sockets.size, 0));

  const reconnected = await daemonWsRequestPayload<{ requestId: string; idx: number; mode: string }>(
    home,
    { type: "wire_rpc_request", idx: 21, mode: "reconnect" },
    "wire_rpc_response",
  )!;
  assert.equal(reconnected.ok, true);
  if (reconnected.ok) assert.equal(reconnected.payload.idx, 21);
  assert.equal(totalConnections, 2, "auto-reconnected after server-initiated close");
  assert.equal(clientIds[1], expectedClientId);

  // Clean process exit in a real child Node process without lingering handles or waiting 60s
  const childScript = `
    import { daemonWsRequestPayload, closeDaemonWsPool, daemonClientIdForHome } from "./plugin/server/daemon-cli.ts";
    const home = process.argv[1];
    const replies = await Promise.all([
      daemonWsRequestPayload(home, { type: "wire_rpc_request", idx: 1, mode: "child" }, "wire_rpc_response"),
      daemonWsRequestPayload(home, { type: "wire_rpc_request", idx: 2, mode: "child" }, "wire_rpc_response"),
    ]);
    if (replies.some((r) => !r || !r.ok)) process.exit(2);
    if (!daemonClientIdForHome(home).startsWith("paseo-factory-surface-" + process.pid + "-")) process.exit(3);
    closeDaemonWsPool(home);
  `;
  const startedAt = Date.now();
  const childRes = await execFileAsync(process.execPath, ["--input-type=module", "-e", childScript, home], {
    cwd: repoRoot,
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PASEO_FACTORY_"))),
    timeout: 6_000,
  });
  const childElapsedMs = Date.now() - startedAt;
  assert.equal(childRes.stderr, "");
  assert.ok(childElapsedMs < 5_000, `child exited cleanly without lingering handles (${childElapsedMs}ms)`);
});

// ============================================================================
// Scenario 3 (R4): factory.snapshot Performance, Cache Invalidation & Backfill
// ============================================================================

test("wire R4 factory.snapshot: real SurfaceHandlers + StateHub + SnapshotCache + UsageRuntime + ensureLead + daemon.workspaces + Peer turn achieve < 250ms warm p95, non-blocking backfill, and StateHub/mailbox invalidation", async (t) => {
  const dir = realpathSync.native(makeTempDir("wire-snapshot-perf-"));
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const sessionsDir = join(dir, "sessions");
  mkdirSync(userHome, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  // Real loopback daemon WS server answering plugin.list.request
  const wsSockets = new Set<Duplex>();
  const wsServer = createServer();
  wsServer.on("upgrade", (req, socket) => {
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wsSockets.add(socket);
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const decoded = decodeWsFrames(Buffer.concat([pending, chunk]));
      pending = decoded.rest;
      for (const text of decoded.texts) {
        const env = JSON.parse(text) as Record<string, unknown>;
        if (env.type === "hello") {
          socket.write(encodeWsText(JSON.stringify({ type: "session", message: { type: "status", payload: { status: "server_info" } } })));
          continue;
        }
        if (env.type === "session" && typeof env.message === "object" && env.message !== null) {
          const msg = env.message as Record<string, unknown>;
          const requestId = String(msg.requestId ?? "");
          if (msg.type === "plugin.list.request") {
            socket.write(encodeWsText(JSON.stringify({ type: "session", message: { type: "plugin.list.response", payload: { requestId, plugins: [] } } })));
          }
        }
      }
      if (decoded.closed) {
        socket.write(Buffer.from([0x88, 0x00]));
        socket.end();
      }
    });
    socket.on("close", () => wsSockets.delete(socket));
    socket.on("error", () => {});
  });
  await new Promise<void>((r) => wsServer.listen(0, "127.0.0.1", r));
  t.after(() => {
    for (const s of wsSockets) s.destroy();
    wsServer.closeAllConnections?.();
    wsServer.close();
  });
  const wsAddr = wsServer.address();
  assert.ok(wsAddr && typeof wsAddr !== "string");
  writeFileSync(join(home, "paseo.pid"), `${JSON.stringify({ pid: process.pid, listen: `127.0.0.1:${wsAddr.port}` })}\n`);
  writeFileSync(join(home, "local-credential"), "wire-snap-cred\n");

  // Real simulated Paseo daemon host (NO stubbing of ensureLead, daemon.workspaces, or Peer turns)
  let seq = 0;
  const agents = new Map<string, SurfaceAgentSnapshot>();
  const workspaces = new Map<string, { id: string; directory: string; projectId: string; archivedAt: string | null }>();
  const openBeforeListeners: Array<(payload: { request: Record<string, unknown> }, context: { paseo: SurfaceDaemonApi }) => Promise<unknown> | unknown> = [];
  const turnAfterListeners: Array<(event: { agent: { id: string; cwd?: string }; outcome: LeadTurnEndedInput["outcome"]; turnId?: string | null }, context: { paseo: SurfaceDaemonApi }) => Promise<void> | void> = [];

  const createAgentInHost = (
    input: { config: { provider: string }; cwd?: string; title?: string; labels?: Record<string, string>; prompt?: string },
    workspaceId: string | null,
  ): { id: string } => {
    seq += 1;
    const id = `wire-snap-agent-${seq}`;
    const wsCwd = workspaceId !== null ? workspaces.get(workspaceId)?.directory : undefined;
    const cwd = input.cwd ?? wsCwd ?? dir;
    const sessionPath = join(sessionsDir, `${id}.jsonl`);
    writeJsonl(sessionPath, []);
    const nowIso = new Date().toISOString();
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
      createdAt: nowIso,
      updatedAt: nowIso,
      cwd,
      ...(workspaceId !== null ? { workspaceId } : {}),
      lastUserMessageAt: input.prompt ? nowIso : null,
      persistence: { nativeHandle: sessionPath },
      lastUsage: null,
    };
    agents.set(id, snapshot);
    return { id };
  };

  const openWorkspace = (cwd: string): { id: string; projectId: string } => {
    const norm = realpathSync(cwd);
    for (const ws of workspaces.values()) {
      if (ws.archivedAt === null && ws.directory === norm) {
        return { id: ws.id, projectId: ws.projectId };
      }
    }
    const id = `ws-${createHash("sha1").update(norm).digest("hex").slice(0, 8)}`;
    const projectId = `prj-${id}`;
    workspaces.set(id, { id, directory: norm, projectId, archivedAt: null });
    return { id, projectId };
  };

  const daemon: SurfaceDaemonApi = {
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
        send: async (_text: string): Promise<void> => {
          const a = agents.get(id);
          if (a) {
            const nowIso = new Date().toISOString();
            a.lastUserMessageAt = nowIso;
            a.updatedAt = nowIso;
          }
        },
        archive: async () => {
          const archivedAt = new Date().toISOString();
          const a = agents.get(id);
          if (a) {
            a.archivedAt = archivedAt;
            a.updatedAt = archivedAt;
          }
          return { archivedAt };
        },
        update: async (patch) => {
          const a = agents.get(id);
          if (a) {
            if (patch.labels) a.labels = { ...a.labels, ...patch.labels };
            if (patch.title !== undefined) a.title = patch.title;
            a.updatedAt = new Date().toISOString();
          }
        },
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    workspaces: {
      open: async ({ cwd }) => openWorkspace(cwd),
      create: async ({ source }) => openWorkspace(source.path),
      archive: async (id) => {
        const ws = workspaces.get(id);
        if (ws) ws.archivedAt = new Date().toISOString();
        return { ok: true };
      },
      ref: (workspaceId) => ({
        agents: {
          create: async (input) => createAgentInHost(input, workspaceId),
        },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "pi", available: true }] }),
      listModels: async () => ({ models: [{ id: "zai/glm-5.3", label: "GLM 5.3" }] }),
    },
  };

  const runAgentTurn = async (
    agentId: string,
    body: (ctx: { agent: SurfaceAgentSnapshot; addUsage: (input: number, cacheRead: number, output: number, cost?: number) => void }) => Promise<void> | void,
  ) => {
    const agent = agents.get(agentId);
    assert.ok(agent);
    agent.status = "running";
    const req: Record<string, unknown> = {
      agentId,
      workspaceId: agent.workspaceId,
      provider: agent.provider,
      cwd: agent.cwd,
      reason: "turn",
      purpose: "interactive",
      title: agent.title,
      labels: agent.labels ?? {},
      env: {},
    };
    for (const l of openBeforeListeners) await l({ request: req }, { paseo: daemon });
    const sessionPath = (agent.persistence as { nativeHandle?: string } | undefined)?.nativeHandle;
    await body({
      agent,
      addUsage: (input, cacheRead, output, cost = 0) => {
        if (sessionPath) appendJsonl(sessionPath, piUsageLine(input, cacheRead, output, cost));
      },
    });
    agent.status = "idle";
    agent.updatedAt = new Date().toISOString();
    for (const l of turnAfterListeners) await l({ agent: { id: agentId, cwd: agent.cwd }, outcome: { kind: "completed" }, turnId: `t-${randomUUID().slice(0, 6)}` }, { paseo: daemon });
  };

  // Real temp git repos
  const repo1Root = makeGitRepo(dir, "wire-snap-main");
  const reg1 = ensureProjectRegistered(stateDir, repo1Root);
  assert.ok(reg1.ok);

  // Unborn git repo (0 commits, unregistered -> surfaces view.panel.onboarding.hasCommits)
  const unbornRootRaw = join(dir, "wire-snap-unborn");
  mkdirSync(unbornRootRaw, { recursive: true });
  const unbornRoot = realpathSync.native(unbornRootRaw);
  execFileSync("git", ["init", "-q"], { cwd: unbornRoot });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: unbornRoot });
  execFileSync("git", ["config", "user.name", "Factory Test"], { cwd: unbornRoot });
  const unbornResolved = resolveProject(unbornRoot);
  assert.ok(unbornResolved.ok);

  // Wire full real plugin stack
  const stateHub = createStateHub({ stateDir });
  const emittedEvents: StateHubEmitEvent[] = [];
  const offEmit = stateHub.onEmit((evt) => emittedEvents.push(evt));

  const registry = factoryRegistryFor(stateDir, {
    onLedgerMutate: ({ projectSlug, method }) => {
      stateHub.emit(`ledger.${method}`, projectSlug === undefined ? undefined : { projectSlug });
    },
  });
  const factory = registry.root;
  const usage = createUsageRuntime({ factory, stateDir, paseoHome: home, userHome, daemon: () => daemon as never });
  let leadMail!: ReturnType<typeof createLeadMailRuntime>;
  let surface!: ReturnType<typeof createSurfaceHandlers>;

  const productService = createProductService({
    stateDir,
    home,
    daemon: () => daemon as never,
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
    onSettled: async () => {},
  });

  surface = createSurfaceHandlers({
    factory,
    registry,
    stateDir,
    home,
    userHome,
    daemon,
    usage,
    stateHub,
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
    onStateChange: ({ projectSlug, kind }) => stateHub.emit(`mailbox.${kind}`, { projectSlug }),
  });

  openBeforeListeners.push((payload) => {
    const req = payload.request as unknown as Parameters<typeof injectSessionEnv>[0];
    return injectSessionEnv(req, stateDir, userHome);
  });
  turnAfterListeners.push(async (event) => {
    await usage.recordTurnEnd(event.agent.id);
    await leadMail.onLeadTurnEnded({ agentId: event.agent.id, outcome: event.outcome, turnId: event.turnId ?? null, timeline: [] });
  });

  t.after(() => {
    offEmit();
    closeDaemonWsPool(home);
    surface.stop();
    gateQueue.stop();
    leadMail.stop();
    usage.stop();
    stateHub.stop();
    factory.history.stop();
  });

  // 1. Exercise real ensureLead -> daemon.workspaces + injectRoleOnCreate + real Peer turn
  const ensuredLead = await surface.leadEnsure({ projectRoot: reg1.root });
  assert.equal(ensuredLead.ok, true);
  if (!ensuredLead.ok) return;
  assert.ok(workspaces.size >= 1, "real daemon.workspaces opened");

  // Run a real Peer turn bound to repo1 (injectSessionEnv + usage.recordTurnEnd without setting backfilledAt)
  const peerWorktree = join(projectStateDir(stateDir, reg1.slug), "worktrees", "T-SNAP");
  mkdirSync(peerWorktree, { recursive: true });
  const peerCreated = await daemon.agents.create({
    config: { provider: "pi/zai/glm-5.3" },
    cwd: peerWorktree,
    title: "Peer · T-SNAP",
    labels: { project: reg1.slug, task: "T-SNAP" },
  });
  await runAgentTurn(peerCreated.id, ({ addUsage }) => {
    addUsage(120, 80, 40, 0.01);
  });

  // Seed an unbackfilled historical agent under <home>/agents/ so background backfill must run
  const histSessionPath = join(sessionsDir, "hist-sup.jsonl");
  writeJsonl(histSessionPath, [piUsageLine(300, 100, 50, 0.02)]);
  const agentsDir = join(home, "agents", "-wire-snap-main-");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(
    join(agentsDir, "hist-sup.json"),
    JSON.stringify({
      id: "hist-sup",
      provider: "pi/zai/glm-5.3",
      labels: { seat: "supervisor", project: reg1.slug },
      cwd: reg1.root,
      persistence: { nativeHandle: histSessionPath },
    }),
  );

  // Also seed initial mailbox.jsonl entry
  const mailboxPath = join(projectStateDir(stateDir, reg1.slug), "mailbox.jsonl");
  enqueueLeadMail(mailboxPath, { from: "supervisor", kind: "directive", text: "wire-directive-1" });

  // Ensure usage.json does NOT have backfilledAt yet
  assert.equal(readProjectUsage(stateDir, reg1.slug)?.backfilledAt, undefined);

  // 2. Cold snapshot returns immediately (non-blocking) and triggers single-flight background backfill
  emittedEvents.length = 0;
  const coldStart = performance.now();
  const [cold1, cold2] = await Promise.all([
    surface.snapshot({ projectRoot: reg1.root }),
    surface.snapshot({ projectRoot: reg1.root }),
  ]);
  const coldElapsedMs = performance.now() - coldStart;
  assert.equal(cold1.ok, true);
  assert.equal(cold2.ok, true);
  assert.ok(coldElapsedMs < 2_000, `cold snapshot did not block (${coldElapsedMs.toFixed(1)}ms)`);

  await until(() => {
    assert.equal(emittedEvents.filter((e) => e.reason === "usage.backfilled").length, 1);
  });
  const backfillEvents = emittedEvents.filter((e) => e.reason === "usage.backfilled");
  assert.equal(backfillEvents.length, 1, "backfill runs once and emits StateHub usage.backfilled once");
  assert.equal(backfillEvents[0]!.projectSlug, reg1.slug);
  assert.ok(readProjectUsage(stateDir, reg1.slug)?.backfilledAt !== undefined, "usage.json stamped with backfilledAt");

  // 3. Cached warm hits NEVER re-emit usage.backfilled & measure p95 < 250ms across >= 20 calls
  emittedEvents.length = 0;
  const warmDurations: number[] = [];
  for (let i = 0; i < 25; i++) {
    const t0 = performance.now();
    const res = await surface.snapshot({ projectRoot: reg1.root });
    warmDurations.push(performance.now() - t0);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.view.lead?.id, ensuredLead.agentId);
      assert.ok((res.view.projectUsage?.totals.totalTokens ?? 0) >= 450, "includes backfilled historical tokens");
      assert.equal(res.view.panel?.activity?.headline, "wire-directive-1");
    }
  }
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    emittedEvents.filter((e) => e.reason === "usage.backfilled").length,
    0,
    "already-backfilled warm snapshots NEVER re-emit usage.backfilled",
  );

  const sortedDurations = [...warmDurations].sort((a, b) => a - b);
  const p95 = sortedDurations[Math.min(sortedDurations.length - 1, Math.ceil(sortedDurations.length * 0.95) - 1)]!;
  assert.ok(
    p95 < 250,
    `warm factory.snapshot p95=${p95.toFixed(2)}ms must be < 250ms (samples: ${sortedDurations.map((n) => n.toFixed(1)).join(", ")})`,
  );

  // Also verify no-op backfill case does NOT emit usage.backfilled when backfillProject cannot run
  const missingHome = join(dir, "empty-paseo-home");
  mkdirSync(missingHome, { recursive: true });
  const noopRoot = makeGitRepo(dir, "wire-snap-noop");
  const noopReg = ensureProjectRegistered(stateDir, noopRoot);
  assert.ok(noopReg.ok);
  const usageNoop = createUsageRuntime({ factory, stateDir, paseoHome: missingHome, userHome, daemon: () => daemon as never });
  const surfaceNoop = createSurfaceHandlers({
    factory,
    registry,
    stateDir,
    home: missingHome,
    userHome,
    daemon,
    usage: usageNoop,
    stateHub,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    onLog: () => {},
  });
  t.after(() => {
    surfaceNoop.stop();
    usageNoop.stop();
  });
  emittedEvents.length = 0;
  const noopSnap = await surfaceNoop.snapshot({ projectRoot: noopReg.root });
  assert.equal(noopSnap.ok, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(
    emittedEvents.filter((e) => e.reason === "usage.backfilled").length,
    0,
    "usage.backfilled NOT emitted when backfillProject did not execute",
  );

  // 4. StateHub invalidates gitReadiness cache immediately
  const gitCold = await surface.snapshot({ projectRoot: unbornResolved.root });
  assert.equal(gitCold.ok, true);
  if (gitCold.ok) {
    assert.deepEqual(gitCold.view.panel?.onboarding?.gitRepo, true);
    assert.deepEqual(gitCold.view.panel?.onboarding?.hasCommits, false);
  }
  writeFileSync(join(unbornRoot, "README.md"), "first commit\n");
  execFileSync("git", ["add", "-A"], { cwd: unbornRoot });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: unbornRoot });

  // Before StateHub emit, 10s TTL cache still serves cached { hasCommits: false }
  const gitBeforeEmit = await surface.snapshot({ projectRoot: unbornResolved.root });
  assert.equal(gitBeforeEmit.ok, true);
  if (gitBeforeEmit.ok) {
    assert.equal(gitBeforeEmit.view.panel?.onboarding?.hasCommits, false);
  }

  // StateHub ledger.claim immediately invalidates gitReadiness cache
  stateHub.emit("ledger.claim", { projectRoot: unbornResolved.root });
  const gitAfterEmit = await surface.snapshot({ projectRoot: unbornResolved.root });
  assert.equal(gitAfterEmit.ok, true);
  if (gitAfterEmit.ok) {
    assert.equal(gitAfterEmit.view.panel?.onboarding?.hasCommits, true);
  }

  // 5. StateHub invalidates vaultStatus cache immediately
  const vaultBeforeCfg = await surface.snapshot({ projectRoot: reg1.root });
  assert.equal(vaultBeforeCfg.ok, true);
  if (vaultBeforeCfg.ok) {
    assert.equal(vaultBeforeCfg.view.vault.configured, false);
  }
  saveVaultConfig(home, { repo: "daymanondev/wire-test-vault" });

  // Before StateHub emit, 15s TTL cache still serves configured=false
  const vaultCached = await surface.snapshot({ projectRoot: reg1.root });
  assert.equal(vaultCached.ok, true);
  if (vaultCached.ok) {
    assert.equal(vaultCached.view.vault.configured, false);
  }

  // StateHub surface.vaultConfigure immediately invalidates vault cache
  stateHub.emit("surface.vaultConfigure");
  const vaultAfterEmit = await surface.snapshot({ projectRoot: reg1.root });
  assert.equal(vaultAfterEmit.ok, true);
  if (vaultAfterEmit.ok) {
    assert.equal(vaultAfterEmit.view.vault.configured, true);
    assert.equal(vaultAfterEmit.view.vault.repo, "daymanondev/wire-test-vault");
  }

  // 6. (mtimeMs, size) mailbox.jsonl cache avoids disk re-reads on hit and invalidates immediately on append
  let mailboxReadCount = 0;
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === mailboxPath) mailboxReadCount += 1;
    return Reflect.apply(origReadFileSync, fs, args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  // mailbox.jsonl already warmed during previous snapshots -> unchanged file must NOT re-read
  const cachedMailSnap = await surface.snapshot({ projectRoot: reg1.root });
  assert.equal(cachedMailSnap.ok, true);
  assert.equal(mailboxReadCount, 0, "unchanged mailbox.jsonl hits (mtimeMs, size) cache without fs.readFileSync");

  // Append a new directive -> (mtimeMs, size) changes -> next snapshot reads once and returns new directive
  enqueueLeadMail(mailboxPath, { from: "supervisor", kind: "directive", text: "wire-directive-2" });
  mailboxReadCount = 0; // Reset after enqueueLeadMail's own append-time read so we count snapshot's read only
  const updatedMailSnap = await surface.snapshot({ projectRoot: reg1.root });
  assert.equal(updatedMailSnap.ok, true);
  assert.equal(mailboxReadCount, 1, "appended mailbox.jsonl invalidates (mtimeMs, size) cache and reads once");
  if (updatedMailSnap.ok) {
    assert.equal(updatedMailSnap.view.panel?.activity?.headline, "wire-directive-2");
  }
});
