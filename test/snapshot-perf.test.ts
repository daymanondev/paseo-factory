import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createFactory } from "../plugin/server/core/factory.ts";
import { enqueueLeadMail } from "../plugin/server/core/mailbox.ts";
import { projectStateDir, resolveProject, writeProjectRegistration } from "../plugin/server/core/project.ts";
import { usageFilePath } from "../plugin/server/core/usage-status.ts";
import {
  createSnapshotCache,
  GIT_READINESS_TTL_MS,
  inspectGitReadinessAsync,
  OS_SANDBOX_TTL_MS,
  RESOLVE_PROJECT_TTL_MS,
  SKILL_HUB_TTL_MS,
  STORE_RELEASE_TTL_MS,
  VAULT_STATUS_TTL_MS,
} from "../plugin/server/snapshot-cache.ts";
import { createStateHub, type StateHubEmitEvent } from "../plugin/server/state-hub.ts";
import { createSurfaceHandlers, type SurfaceAgentSnapshot, type SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { createUsageRuntime } from "../plugin/server/usage-rollup.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

function makeFakeDaemon(agents: SurfaceAgentSnapshot[], delay: () => Promise<void> = async () => {}): SurfaceDaemonApi {
  return {
    agents: {
      list: async () => {
        await delay();
        return { entries: agents.map((agent) => ({ agent })) };
      },
      create: async () => ({ id: "created-1" }),
      ref: () => ({
        send: async () => {},
        archive: async () => ({ archivedAt: new Date().toISOString() }),
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listAvailable: async () => {
        await delay();
        return { providers: [{ provider: "pi", available: true }] };
      },
      listModels: async () => {
        await delay();
        return { models: [{ id: "zai/glm-5.3", label: "GLM 5.3" }] };
      },
    },
  };
}

test("snapshot-cache: Promise.all runs independent probes concurrently and inspectGitReadinessAsync is non-blocking", async (t) => {
  const dir = makeTempDir("paseo-snap-conc-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const home = join(dir, "home");
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "hello\n");
  gitCommitAll(root);
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);
  writeProjectRegistration(stateDir, resolved.slug, { root });

  const asyncGit = await inspectGitReadinessAsync(root);
  assert.deepEqual(asyncGit, { gitRepo: true, hasCommits: true });
  assert.deepEqual(await inspectGitReadinessAsync(join(dir, "missing")), { gitRepo: false, hasCommits: false });

  const factory = createFactory({ stateDir });
  t.after(() => factory.history.stop());

  const probeDelay = 45;
  let gitCalls = 0;
  let vaultCalls = 0;
  const starts: number[] = [];
  const ends: number[] = [];
  const probe = async () => {
    starts.push(performance.now());
    await new Promise((r) => setTimeout(r, probeDelay));
    ends.push(performance.now());
  };
  const daemon = makeFakeDaemon([], probe);

  const cache = createSnapshotCache({
    factory,
    stateDir,
    home,
    userHome: dir,
    probeResolveProject: async () => resolved,
    probeOsSandbox: () => ({ supported: true, kind: "sandbox-exec" }),
    listPlugins: async () => {
      await probe();
      return { ok: true, plugins: [] };
    },
    probeGitReadiness: async () => {
      gitCalls += 1;
      await probe();
      return { gitRepo: true, hasCommits: true };
    },
    probeVaultStatus: async () => {
      vaultCalls += 1;
      await probe();
      return {
        configured: false,
        repo: null,
        branch: "main",
        nodeId: "node",
        hasPassphrase: false,
        cloneExists: false,
        lastHydratedAt: null,
        lastHydrateMode: null,
        lastPushedAt: null,
        sharedSecrets: { ascKey: false, ascCredentials: false, gplayServiceAccount: false, eyeConfig: false },
        hydratedApps: [],
        ghInstalled: false,
        ghAuthenticated: false,
        ghUser: null,
        suggestedRepo: null,
        error: null,
      };
    },
    resolveDaemon: () => daemon,
    resolveProviders: async (d) => {
      await d.providers.listAvailable();
      return [{ provider: "pi", available: true, models: [{ id: "zai/glm-5.3", label: "GLM 5.3" }] }];
    },
    providersLoadingNow: () => false,
    resolveSurfaceUserHome: () => dir,
    buildCompanionToolsView: () => [],
    getLocalUpdateSnapshot: () => null,
    factoryForSlug: () => factory,
    agentTaskIndex: () => new Map(),
    seatCandidatesForScope: () => [],
    seatAgentByIdentity: () => undefined,
    agentViewOf: () => {
      throw new Error("unexpected agentViewOf");
    },
    agentInProjectWorkspace: () => false,
    taskInProject: () => true,
    laneProfilesGather: () => ({ profiles: [], activeProfileId: null, activeProfileModified: false, hasProjectLaneOverride: false }),
    seatLanesOf: (_slug, lanes) => ({
      supervisor: { provider: "pi", model: lanes.supervisor, scope: "machine" },
      lead: { provider: "pi", model: lanes.lead, scope: "machine" },
      worker: { provider: "pi", model: lanes.worker, scope: "machine" },
    }),
    handoffPanelFacts: () => ({ handoffs: {}, handovers: [] }),
    currentGateQueueSnapshot: () => ({ paused: false, concurrency: 1, running: [], queued: [] }),
    panelGateQueueEntries: () => [],
    readReconciledStoreReleaseForProject: () => ({ lastRun: null, activeHole: null }),
    readRecoveredSetupProposal: () => null,
  });

  // Time the five probes themselves, excluding subsequent Git reads and
  // panel assembly. The warm snapshot p95 test below covers the full path.
  const snap = await cache.gatherSnapshot({ projectRoot: root });
  assert.equal(starts.length, 5, "agents, providers, plugins, Git and vault all started");
  assert.equal(ends.length, 5);
  assert.ok(Math.max(...starts) < Math.min(...ends), "every probe starts before the first one finishes");
  const elapsedMs = Math.max(...ends) - Math.min(...starts);
  assert.equal(snap.ok, true);
  assert.equal(gitCalls, 1);
  assert.equal(vaultCalls, 1);
  assert.ok(elapsedMs < 160, `expected concurrent Promise.all probing < 160ms, got ${elapsedMs.toFixed(1)}ms`);
});

test("snapshot-cache: enforces 10s gitReadiness & 15s vaultStatus TTLs and invalidates immediately via StateHub.onEmit", async (t) => {
  assert.equal(GIT_READINESS_TTL_MS, 10_000);
  assert.equal(VAULT_STATUS_TTL_MS, 15_000);

  const dir = makeTempDir("paseo-snap-ttl-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const home = join(dir, "home");
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "x\n");
  gitCommitAll(root);
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);
  writeProjectRegistration(stateDir, resolved.slug, { root });

  const factory = createFactory({ stateDir });
  const hub = createStateHub({ stateDir });
  t.after(() => {
    hub.stop();
    factory.history.stop();
  });

  let nowMs = 1_000_000;
  let gitCalls = 0;
  let vaultCalls = 0;

  const cache = createSnapshotCache({
    factory,
    stateDir,
    home,
    now: () => nowMs,
    probeGitReadiness: async () => {
      gitCalls += 1;
      return { gitRepo: true, hasCommits: gitCalls > 1 };
    },
    probeVaultStatus: async () => {
      vaultCalls += 1;
      return {
        configured: vaultCalls > 1,
        repo: null,
        branch: "main",
        nodeId: "node",
        hasPassphrase: false,
        cloneExists: false,
        lastHydratedAt: null,
        lastHydrateMode: null,
        lastPushedAt: null,
        sharedSecrets: { ascKey: false, ascCredentials: false, gplayServiceAccount: false, eyeConfig: false },
        hydratedApps: [],
        ghInstalled: false,
        ghAuthenticated: false,
        ghUser: null,
        suggestedRepo: null,
        error: null,
      };
    },
    resolveDaemon: () => makeFakeDaemon([]),
    resolveProviders: async () => [],
    providersLoadingNow: () => false,
    resolveSurfaceUserHome: () => dir,
    buildCompanionToolsView: () => [],
    getLocalUpdateSnapshot: () => null,
    factoryForSlug: () => factory,
    agentTaskIndex: () => new Map(),
    seatCandidatesForScope: () => [],
    seatAgentByIdentity: () => undefined,
    agentViewOf: () => {
      throw new Error("unused");
    },
    agentInProjectWorkspace: () => false,
    taskInProject: () => true,
    laneProfilesGather: () => ({ profiles: [], activeProfileId: null, activeProfileModified: false, hasProjectLaneOverride: false }),
    seatLanesOf: (_slug, lanes) => ({
      supervisor: { provider: "pi", model: lanes.supervisor, scope: "machine" },
      lead: { provider: "pi", model: lanes.lead, scope: "machine" },
      worker: { provider: "pi", model: lanes.worker, scope: "machine" },
    }),
    handoffPanelFacts: () => ({ handoffs: {}, handovers: [] }),
    currentGateQueueSnapshot: () => ({ paused: false, concurrency: 1, running: [], queued: [] }),
    panelGateQueueEntries: () => [],
    readReconciledStoreReleaseForProject: () => ({ lastRun: null, activeHole: null }),
    readRecoveredSetupProposal: () => null,
  });
  const off = cache.attachStateHub(hub);
  t.after(off);

  // Cold miss populates both caches
  assert.deepEqual(await cache.getGitReadiness(root), { gitRepo: true, hasCommits: false });
  assert.equal((await cache.getVaultStatus()).configured, false);
  assert.equal(gitCalls, 1);
  assert.equal(vaultCalls, 1);

  // Unrelated hook turn event must NOT invalidate git or vault caches
  hub.emit("hook.agent.turn.after", { projectRoot: root });
  nowMs += 9_000;
  await cache.getGitReadiness(root);
  await cache.getVaultStatus();
  assert.equal(gitCalls, 1, "gitReadiness hits within 10s TTL");
  assert.equal(vaultCalls, 1, "vaultStatus hits within 15s TTL");

  // Advance past 10s -> git expires, vault still cached (9s + 2s = 11s < 15s)
  nowMs += 2_000;
  await cache.getGitReadiness(root);
  await cache.getVaultStatus();
  assert.equal(gitCalls, 2, "gitReadiness expires after 10s TTL");
  assert.equal(vaultCalls, 1, "vaultStatus still fresh at 11s < 15s");

  // Advance past 15s -> vault expires
  nowMs += 5_000;
  await cache.getVaultStatus();
  assert.equal(vaultCalls, 2, "vaultStatus expires after 15s TTL");

  // StateHub claim/gate event invalidates gitReadiness immediately (even with 0 UI subscribers!)
  hub.emit("ledger.claim", { projectSlug: resolved.slug });
  await cache.getGitReadiness(root);
  assert.equal(gitCalls, 3, "StateHub ledger.claim immediately invalidates gitReadiness");

  // StateHub gate.queue invalidates gitReadiness immediately
  hub.emit("gate.queue");
  await cache.getGitReadiness(root);
  assert.equal(gitCalls, 4, "StateHub gate.queue immediately invalidates gitReadiness");

  // StateHub vault/product event invalidates vaultStatus immediately
  hub.emit("surface.vaultConfigure");
  await cache.getVaultStatus();
  assert.equal(vaultCalls, 3, "StateHub surface.vaultConfigure immediately invalidates vaultStatus");

  hub.emit("surface.productCreate", { productSlug: "prod-1" });
  await cache.getVaultStatus();
  assert.equal(vaultCalls, 4, "StateHub product event immediately invalidates vaultStatus");
});

test("snapshot-cache: mailbox.jsonl summary cache keys by (mtimeMs, size)", async (t) => {
  const dir = makeTempDir("paseo-snap-mailbox-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const slug = "mail-proj";
  const mailboxPath = join(projectStateDir(stateDir, slug), "mailbox.jsonl");
  mkdirSync(join(mailboxPath, ".."), { recursive: true });
  enqueueLeadMail(mailboxPath, { from: "supervisor", kind: "directive", text: "first directive" });

  const factory = createFactory({ stateDir });
  t.after(() => factory.history.stop());

  const cache = createSnapshotCache({
    factory,
    stateDir,
    home: join(dir, "home"),
    resolveDaemon: () => makeFakeDaemon([]),
    resolveProviders: async () => [],
    providersLoadingNow: () => false,
    resolveSurfaceUserHome: () => dir,
    buildCompanionToolsView: () => [],
    getLocalUpdateSnapshot: () => null,
    factoryForSlug: () => factory,
    agentTaskIndex: () => new Map(),
    seatCandidatesForScope: () => [],
    seatAgentByIdentity: () => undefined,
    agentViewOf: () => {
      throw new Error("unused");
    },
    agentInProjectWorkspace: () => false,
    taskInProject: () => true,
    laneProfilesGather: () => ({ profiles: [], activeProfileId: null, activeProfileModified: false, hasProjectLaneOverride: false }),
    seatLanesOf: (_slug, lanes) => ({
      supervisor: { provider: "pi", model: lanes.supervisor, scope: "machine" },
      lead: { provider: "pi", model: lanes.lead, scope: "machine" },
      worker: { provider: "pi", model: lanes.worker, scope: "machine" },
    }),
    handoffPanelFacts: () => ({ handoffs: {}, handovers: [] }),
    currentGateQueueSnapshot: () => ({ paused: false, concurrency: 1, running: [], queued: [] }),
    panelGateQueueEntries: () => [],
    readReconciledStoreReleaseForProject: () => ({ lastRun: null, activeHole: null }),
    readRecoveredSetupProposal: () => null,
  });

  let readCalls = 0;
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === mailboxPath) readCalls += 1;
    return Reflect.apply(origReadFileSync, fs, args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const first = cache.getMailboxSummary(mailboxPath);
  assert.equal(first.queuedCount, 1);
  assert.equal(first.latestDirective?.text, "first directive");
  assert.equal(readCalls, 1);

  // Repeated calls with unchanged file stat hit the (mtimeMs, size) cache
  const second = cache.getMailboxSummary(mailboxPath);
  const third = cache.getLatestDirectiveForProject(slug);
  assert.equal(second.queuedCount, 1);
  assert.equal(third?.text, "first directive");
  assert.equal(readCalls, 1, "unchanged mailbox.jsonl does not re-read from disk");

  // Mutate mailbox.jsonl -> size/mtime changes -> cache misses and refreshes
  enqueueLeadMail(mailboxPath, { to: "supervisor", from: "lead", kind: "report", text: "done" });
  readCalls = 0;
  const fourth = cache.getMailboxSummary(mailboxPath);
  assert.equal(fourth.queuedCount, 1);
  assert.equal(fourth.supervisorQueuedCount, 1);
  assert.equal(fourth.latestDirective?.resolvedByReport, true);
  assert.equal(readCalls, 1, "mutated mailbox.jsonl invalidates (mtimeMs, size) cache and re-reads once");
});

test("factory.snapshot: runs usage.json backfill asynchronously in background and emits usage.backfilled ONLY when backfillProject executes", async (t) => {
  const dir = makeTempDir("paseo-snap-backfill-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(dir, "state");
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "x\n");
  gitCommitAll(root);
  const project = resolveProject(root);
  assert.ok(project.ok);
  const slug = project.slug;
  writeProjectRegistration(stateDir, slug, { root, supervisor: "sup-1", lead: "lead-1" });

  // Seed one persisted agent session under <paseoHome>/agents/
  const sessionPath = join(dir, "sup-session.jsonl");
  writeFileSync(
    sessionPath,
    `${JSON.stringify({ type: "message", message: { role: "assistant", provider: "zai", model: "glm-5.3", usage: { input: 200, output: 50, cacheRead: 100, cacheWrite: 0, reasoning: 0 } } })}\n`,
  );
  const agentsDir = join(paseoHome, "agents", "-repo-");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(
    join(agentsDir, "sup-1.json"),
    JSON.stringify({ id: "sup-1", provider: "pi/zai/glm-5.3", labels: { seat: "supervisor", project: slug }, cwd: root, persistence: { nativeHandle: sessionPath } }),
  );

  const factory = createFactory({ stateDir });
  const hub = createStateHub({ stateDir });
  const emitted: StateHubEmitEvent[] = [];
  const offEmit = hub.onEmit((evt) => emitted.push(evt));
  const daemon = makeFakeDaemon([]);
  const usage = createUsageRuntime({ factory, stateDir, userHome, paseoHome, daemon: () => daemon });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home: paseoHome,
    userHome,
    daemon,
    usage,
    stateHub: hub,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    onLog: () => {},
  });
  t.after(() => {
    offEmit();
    handlers.stop();
    usage.stop();
    hub.stop();
    factory.history.stop();
  });

  // Cold concurrent snapshots return immediately without blocking on backfillProject
  const [s1, s2, s3] = await Promise.all([
    handlers.snapshot({ projectRoot: root }),
    handlers.snapshot({ projectRoot: root }),
    handlers.snapshot({ projectRoot: root }),
  ]);
  assert.equal(s1.ok, true);
  assert.equal(s2.ok, true);
  assert.equal(s3.ok, true);

  // Wait briefly for the background backfill to complete and emit StateHub event
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && !emitted.some((e) => e.reason === "usage.backfilled")) {
    await new Promise((r) => setTimeout(r, 15));
  }

  const backfilledEvents = emitted.filter((e) => e.reason === "usage.backfilled");
  assert.equal(backfilledEvents.length, 1, "backfill executes once and emits usage.backfilled once");
  assert.equal(backfilledEvents[0]!.projectSlug, slug);

  // Follow-up snapshot reads backfilled usage.json immediately and NEVER emits usage.backfilled again
  emitted.length = 0;
  const after = await handlers.snapshot({ projectRoot: root });
  assert.equal(after.ok, true);
  if (after.ok) {
    assert.equal(after.view.projectUsage?.totals.totalTokens, 350);
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(emitted.filter((e) => e.reason === "usage.backfilled").length, 0, "cached backfilled usage never re-emits usage.backfilled");

  // Also test no-op case when paseoHome has no agents/ dir -> never emits usage.backfilled
  const emptyPaseoHome = join(dir, "empty-paseo");
  mkdirSync(emptyPaseoHome, { recursive: true });
  const slug2 = "noop-proj";
  const root2 = join(dir, "repo2");
  mkdirSync(root2, { recursive: true });
  writeFileSync(join(root2, "README.md"), "y\n");
  gitCommitAll(root2);
  const p2 = resolveProject(root2);
  assert.ok(p2.ok);
  writeProjectRegistration(stateDir, p2.slug, { root: root2 });

  const usageNoop = createUsageRuntime({ factory, stateDir, userHome, paseoHome: emptyPaseoHome, daemon: () => daemon });
  const handlersNoop = createSurfaceHandlers({
    factory,
    stateDir,
    home: emptyPaseoHome,
    userHome,
    daemon,
    usage: usageNoop,
    stateHub: hub,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    onLog: () => {},
  });
  t.after(() => {
    handlersNoop.stop();
    usageNoop.stop();
  });

  emitted.length = 0;
  const noopSnap = await handlersNoop.snapshot({ projectRoot: root2 });
  assert.equal(noopSnap.ok, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(
    emitted.filter((e) => e.reason === "usage.backfilled").length,
    0,
    "usage.backfilled is NOT emitted when backfillProject did not execute",
  );
  assert.equal(slug2 !== p2.slug, true);
});

test("factory.snapshot: warm p95 latency is well below 250ms", async (t) => {
  const dir = makeTempDir("paseo-snap-perf-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(dir, "state");
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "perf\n");
  gitCommitAll(root);
  const project = resolveProject(root);
  assert.ok(project.ok);
  const slug = project.slug;
  writeProjectRegistration(stateDir, slug, { root, supervisor: "sup-p", lead: "lead-p" });

  const nowIso = new Date().toISOString();
  mkdirSync(projectStateDir(stateDir, slug), { recursive: true });
  writeFileSync(
    usageFilePath(stateDir, slug),
    JSON.stringify({
      version: 1,
      projectSlug: slug,
      backfilledAt: nowIso,
      updatedAt: nowIso,
      sessions: {
        "sup-p": {
          agentId: "sup-p",
          projectSlug: slug,
          seat: "supervisor",
          harness: "pi",
          provider: "zai",
          model: "glm-5.3",
          turns: 1,
          inputUncachedTokens: 100,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
          outputTokens: 50,
          reasoningTokens: 0,
          totalTokens: 350,
          startedAt: nowIso,
          updatedAt: nowIso,
        },
      },
    }),
  );
  enqueueLeadMail(join(projectStateDir(stateDir, slug), "mailbox.jsonl"), {
    from: "supervisor",
    kind: "directive",
    text: "ship B2",
  });

  const factory = createFactory({ stateDir });
  const hub = createStateHub({ stateDir });
  const sup: SurfaceAgentSnapshot = {
    id: "sup-p",
    provider: "pi/zai/glm-5.3",
    title: "Supervisor",
    status: "idle",
    model: "glm-5.3",
    labels: { seat: "supervisor", project: slug },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    updatedAt: nowIso,
    cwd: root,
    lastUsage: null,
  };
  const daemon = makeFakeDaemon([sup]);
  const usage = createUsageRuntime({ factory, stateDir, userHome, paseoHome, daemon: () => daemon });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home: paseoHome,
    userHome,
    daemon,
    usage,
    stateHub: hub,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    probeOsSandbox: () => ({ supported: true, kind: "sandbox-exec" }),
    onLog: () => {},
  });
  t.after(() => {
    handlers.stop();
    usage.stop();
    hub.stop();
    factory.history.stop();
  });

  // Warm-up call
  const warm = await handlers.snapshot({ projectRoot: root });
  assert.equal(warm.ok, true);

  const durationsMs: number[] = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const res = await handlers.snapshot({ projectRoot: root });
    durationsMs.push(performance.now() - start);
    assert.equal(res.ok, true);
  }
  const sorted = [...durationsMs].sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
  assert.ok(p95 < 250, `expected warm factory.snapshot p95 < 250ms, got ${p95.toFixed(2)}ms (samples: ${sorted.map((n) => n.toFixed(1)).join(", ")})`);
});

test("snapshot-cache: caches inspectSkillHub (15s), osSandbox (30s), storeRelease (5s), resolveProject (10s), and usage.json reads with StateHub invalidation", async (t) => {
  assert.equal(SKILL_HUB_TTL_MS, 15_000);
  assert.equal(OS_SANDBOX_TTL_MS, 30_000);
  assert.equal(RESOLVE_PROJECT_TTL_MS, 10_000);
  assert.equal(STORE_RELEASE_TTL_MS, 5_000);

  const dir = makeTempDir("paseo-snap-caches-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(dir, "state");
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "cache-test\n");
  gitCommitAll(root);
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);
  const slug = resolved.slug;
  writeProjectRegistration(stateDir, slug, { root });

  const nowIso = new Date().toISOString();
  const usagePath = usageFilePath(stateDir, slug);
  mkdirSync(projectStateDir(stateDir, slug), { recursive: true });
  writeFileSync(
    usagePath,
    JSON.stringify({
      version: 1,
      projectSlug: slug,
      backfilledAt: nowIso,
      updatedAt: nowIso,
      sessions: {
        "sup-c": {
          agentId: "sup-c",
          projectSlug: slug,
          seat: "supervisor",
          harness: "pi",
          provider: "zai",
          model: "glm-5.3",
          turns: 1,
          inputUncachedTokens: 100,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
          outputTokens: 50,
          reasoningTokens: 0,
          totalTokens: 350,
          startedAt: nowIso,
          updatedAt: nowIso,
        },
      },
    }),
  );

  const factory = createFactory({ stateDir });
  const hub = createStateHub({ stateDir });
  const daemon = makeFakeDaemon([]);
  const usage = createUsageRuntime({ factory, stateDir, userHome, paseoHome, daemon: () => daemon });
  t.after(() => {
    usage.stop();
    hub.stop();
    factory.history.stop();
  });

  let nowMs = 5_000_000;
  let skillHubCalls = 0;
  let storeReleaseCalls = 0;
  let resolveProjectCalls = 0;
  let osSandboxBypassCalls = 0;

  const makeCache = (withOsSandboxOverride: boolean) =>
    createSnapshotCache({
      factory,
      stateDir,
      home: paseoHome,
      userHome,
      usage,
      stateHub: hub,
      now: () => nowMs,
      listPlugins: async () => ({ ok: true, plugins: [] }),
      probeGitReadiness: async () => ({ gitRepo: true, hasCommits: true }),
      probeResolveProject: async () => {
        resolveProjectCalls += 1;
        return resolved;
      },
      ...(withOsSandboxOverride
        ? {
            probeOsSandbox: () => {
              osSandboxBypassCalls += 1;
              return { supported: true, kind: "sandbox-exec" as const };
            },
          }
        : {}),
      probeVaultStatus: async () => ({
        configured: false,
        repo: null,
        branch: "main",
        nodeId: "node",
        hasPassphrase: false,
        cloneExists: false,
        lastHydratedAt: null,
        lastHydrateMode: null,
        lastPushedAt: null,
        sharedSecrets: { ascKey: false, ascCredentials: false, gplayServiceAccount: false, eyeConfig: false },
        hydratedApps: [],
        ghInstalled: false,
        ghAuthenticated: false,
        ghUser: null,
        suggestedRepo: null,
        error: null,
      }),
      probeSkillHubFn: () => {
        skillHubCalls += 1;
        return {
          totalInstalled: 0,
          installedCount: 0,
          installedSkills: [],
          hostCatalog: [],
          projectPacks: [],
          roleMatrix: [],
          recommendations: [],
          packs: [],
        } as unknown as ReturnType<typeof import("../plugin/server/core/companion-tools.ts").inspectSkillHub>;
      },
      resolveDaemon: () => daemon,
      resolveProviders: async () => [],
      providersLoadingNow: () => false,
      resolveSurfaceUserHome: () => userHome,
      buildCompanionToolsView: () => [],
      getLocalUpdateSnapshot: () => null,
      factoryForSlug: () => factory,
      agentTaskIndex: () => new Map(),
      seatCandidatesForScope: () => [],
      seatAgentByIdentity: () => undefined,
      agentViewOf: () => {
        throw new Error("unused");
      },
      agentInProjectWorkspace: () => false,
      taskInProject: () => true,
      laneProfilesGather: () => ({ profiles: [], activeProfileId: null, activeProfileModified: false, hasProjectLaneOverride: false }),
      seatLanesOf: (_slug, lanes) => ({
        supervisor: { provider: "pi", model: lanes.supervisor, scope: "machine" },
        lead: { provider: "pi", model: lanes.lead, scope: "machine" },
        worker: { provider: "pi", model: lanes.worker, scope: "machine" },
      }),
      handoffPanelFacts: () => ({ handoffs: {}, handovers: [] }),
      currentGateQueueSnapshot: () => ({ paused: false, concurrency: 1, running: [], queued: [] }),
      panelGateQueueEntries: () => [],
      readReconciledStoreReleaseForProject: () => {
        storeReleaseCalls += 1;
        return { lastRun: null, activeHole: null };
      },
      readRecoveredSetupProposal: () => null,
    });

  const cache = makeCache(false);
  const off = cache.attachStateHub(hub);
  t.after(off);

  // Spy on fs.readFileSync for usage.json
  let usageReads = 0;
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === usagePath) usageReads += 1;
    return Reflect.apply(origReadFileSync, fs, args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  // 1. Cold snapshot populates skillHub, storeRelease, resolveProject, osSandbox, and usage.json stat cache
  assert.equal((await cache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal(skillHubCalls, 1);
  assert.equal(storeReleaseCalls, 1);
  assert.equal(resolveProjectCalls, 1);
  assert.equal(usageReads, 1);

  // 2. Warm snapshot within TTLs reuses skillHub, storeRelease, resolveProject, and stat-cached usage.json
  nowMs += 2_000;
  assert.equal((await cache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal(skillHubCalls, 1, "skillHub hits within 15s TTL");
  assert.equal(storeReleaseCalls, 1, "storeRelease hits within 5s TTL");
  assert.equal(resolveProjectCalls, 1, "resolveProject hits within 10s TTL");
  assert.equal(usageReads, 1, "usage.json hits (mtimeMs, size) stat cache without re-reading");

  // 3. Advancing past 5s expires storeRelease (5s) while resolveProject (10s) and skillHub (15s) stay cached
  nowMs += 4_000; // +6s total
  assert.equal((await cache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal(storeReleaseCalls, 2, "storeRelease expires after 5s TTL");
  assert.equal(resolveProjectCalls, 1, "resolveProject stays cached at 6s < 10s");
  assert.equal(skillHubCalls, 1, "skillHub stays cached at 6s < 15s");

  // 4. Advancing past 10s expires resolveProject (10s) while skillHub (15s) stays cached
  nowMs += 4_500; // +10.5s total
  assert.equal((await cache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal(resolveProjectCalls, 2, "resolveProject expires after 10s TTL");
  assert.equal(skillHubCalls, 1, "skillHub stays cached at 10.5s < 15s");

  // 5. StateHub store-release event invalidates storeRelease immediately; ledger.claim invalidates resolveProject
  hub.emit("store-release.fs", { projectSlug: slug });
  assert.equal((await cache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal(storeReleaseCalls, 3, "StateHub store* invalidates storeRelease immediately");
  assert.equal(skillHubCalls, 1, "store-release event does not blow skillHub cache");

  hub.emit("ledger.claim", { projectSlug: slug });
  assert.equal((await cache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal(resolveProjectCalls, 3, "StateHub ledger.claim invalidates resolveProject immediately");

  // 6. StateHub vault* and surface.*/skill* invalidate skillHub immediately
  hub.emit("vault.sync", { projectSlug: slug });
  assert.equal((await cache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal(skillHubCalls, 2, "StateHub vault* invalidates skillHub immediately");

  hub.emit("surface.skillsTogglePack", { projectSlug: slug });
  assert.equal((await cache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal(skillHubCalls, 3, "StateHub surface.*/skill* invalidates skillHub immediately");

  // 7. Advancing past 15s expires skillHub naturally
  nowMs += 15_001;
  assert.equal((await cache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal(skillHubCalls, 4, "skillHub expires after 15s TTL");

  // 8. Injected probeOsSandbox bypasses osSandbox 30s TTL cache on every call
  const bypassCache = makeCache(true);
  assert.equal((await bypassCache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal((await bypassCache.gatherSnapshot({ projectRoot: root })).ok, true);
  assert.equal(osSandboxBypassCalls, 2, "injected probeOsSandbox is never cached stale");
});
