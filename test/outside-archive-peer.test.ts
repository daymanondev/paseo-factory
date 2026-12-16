import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import { saveLanes } from "../plugin/server/core/lanes.ts";
import { readLeadMailbox } from "../plugin/server/core/mailbox.ts";
import { ensureProjectRegistered, projectStateDir, resolveProject, writeProjectRegistration } from "../plugin/server/core/project.ts";
import {
  hasPluginArchiveMarker,
  markPluginArchiveMarker,
  readRevivablePeer,
} from "../plugin/server/core/revivable-seats.ts";
import { readProjectUsage } from "../plugin/server/core/usage-status.ts";
import { prepareTaskWorktree } from "../plugin/server/core/workspace.ts";
import { archiveAcceptedTaskWorkspace, sweepSettledTaskArtifacts } from "../plugin/server/commands.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { createPeerHandoffRuntime } from "../plugin/server/peer-handoff.ts";
import { createPeerWatchdog, readPeerWatchdogState } from "../plugin/server/peer-watchdog.ts";
import { handleSpoolRequest } from "../plugin/server/spool.ts";
import { createSurfaceHandlers, type SurfaceAgentSnapshot, type SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { createUsageRuntime } from "../plugin/server/usage-rollup.ts";
import type { ReviveDaemonBridge } from "../plugin/server/core/revivable-seats.ts";
import { disposeDir, gitCommitAll, makeTempDir, writeLanes } from "./helpers.ts";

function writeLines(path: string, lines: unknown[]): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
}

function piAssistant(input: number, cacheRead: number, output: number, cost = 0): unknown {
  return {
    type: "message",
    message: {
      role: "assistant",
      provider: "zai",
      model: "glm-5.3",
      usage: { input, output, cacheRead, cacheWrite: 0, reasoning: 0, ...(cost > 0 ? { cost: { total: cost } } : {}) },
    },
  };
}

function makePeerHarness(
  t: TestContext,
  options: {
    reviveBridge?: ReviveDaemonBridge;
    setAgentModel?: (agentId: string, model: string, home?: string) => Promise<{ ok: true; output: string } | { ok: false; reason: string }>;
    setAgentThinking?: (agentId: string, thinkingOptionId: string, home?: string) => Promise<{ ok: true; output: string } | { ok: false; reason: string }>;
    failArchiveFor?: Set<string>;
    isGateActive?: (slug: string, task: string) => boolean;
  } = {},
) {
  const dir = makeTempDir("outside-archive-peer-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const stateDir = join(dir, "state");
  const home = join(dir, "paseo-home");
  const root = join(dir, "repo");
  mkdirSync(userHome, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "init\n");
  gitCommitAll(root);
  const proj = resolveProject(root);
  assert.ok(proj.ok);
  const slug = proj.slug;
  ensureProjectRegistered(stateDir, { slug, root });
  writeProjectRegistration(stateDir, slug, { root, lead: "lead-1", supervisor: "sup-1" });
  writeLanes(stateDir, {
    supervisor: "pi/zai/glm-5.3",
    lead: "pi/zai/glm-5.3",
    worker: "pi/zai/glm-5.3",
    watch: "pi/zai/glm-5.3",
    freshEyes: "pi/zai/glm-5.3",
  });

  const factory = createFactory({ stateDir });
  t.after(() => factory.history.stop());
  const agents: SurfaceAgentSnapshot[] = [
    {
      id: "sup-1",
      provider: "pi/zai/glm-5.3",
      title: "Supervisor",
      status: "idle",
      model: "glm-5.3",
      labels: { seat: "supervisor", project: slug },
      archivedAt: null,
      requiresAttention: false,
      attentionReason: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      cwd: root,
      lastUsage: null,
    },
    {
      id: "lead-1",
      provider: "pi/zai/glm-5.3",
      title: "Lead",
      status: "idle",
      model: "glm-5.3",
      labels: { seat: "lead", project: slug },
      archivedAt: null,
      requiresAttention: false,
      attentionReason: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      cwd: root,
      lastUsage: null,
    },
  ];
  const sent: Array<{ id: string; text: string }> = [];
  const created: Array<{ id: string; provider: string; cwd: string; labels: Record<string, string>; prompt?: string }> = [];
  const updatedLabels: Array<{ id: string; labels?: Record<string, string> }> = [];
  const timelines = new Map<string, Array<Record<string, unknown>>>();

  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async (opts) => ({
        entries: agents
          .filter((a) => (opts?.filter?.includeArchived ? true : a.archivedAt === null))
          .filter((a) => {
            const wanted = opts?.filter?.labels;
            return !wanted || Object.entries(wanted).every(([k, v]) => a.labels?.[k] === v);
          })
          .map((agent) => ({ agent })),
      }),
      create: async (opts) => {
        const id = `agent-created-${created.length + 1}`;
        created.push({ id, provider: opts.config.provider, cwd: opts.cwd, labels: opts.labels, ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}) });
        agents.push({
          id,
          provider: opts.config.provider,
          title: opts.title,
          status: "idle",
          model: null,
          ...(opts.config.thinkingOptionId !== undefined ? { thinkingOptionId: opts.config.thinkingOptionId } : {}),
          labels: opts.labels,
          archivedAt: null,
          requiresAttention: false,
          attentionReason: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
          cwd: opts.cwd,
          lastUsage: null,
        });
        if (opts.prompt) sent.push({ id, text: opts.prompt });
        return { id };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sent.push({ id, text });
        },
        archive: async () => {
          if (options.failArchiveFor?.has(id)) {
            throw new Error(`archive refused for ${id}`);
          }
          const found = agents.find((a) => a.id === id);
          const archivedAt = "2026-12-01T01:00:00.000Z";
          if (found) found.archivedAt = archivedAt;
          return { archivedAt };
        },
        update: async (patch) => {
          updatedLabels.push({ id, labels: patch.labels });
          const found = agents.find((a) => a.id === id);
          if (found && patch.labels) {
            found.labels = { ...found.labels, ...patch.labels };
          }
        },
        timeline: {
          refetch: async () => ({ entries: (timelines.get(id) ?? []) as never[] }),
        },
      }),
    },
    providers: {
      listAvailable: async () => ({
        providers: [
          { provider: "pi", available: true },
          { provider: "claude", available: true },
        ],
      }),
      listModels: async (provider) => ({
        models:
          provider === "claude"
            ? [{ id: "sonnet", label: "Sonnet" }]
            : [
                { id: "zai/glm-5.3", label: "GLM 5.3", thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
                { id: "zai/glm-5.4", label: "GLM 5.4", thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
              ],
      }),
    },
  };

  const usage = createUsageRuntime({ factory, stateDir, userHome, paseoHome: home, daemon: () => daemon });
  t.after(() => usage.stop());

  const pluginArchived = new Set<string>();
  const queuedLeadMails: Array<{ slug: string; task?: string; text: string }> = [];
  const stateChanges: Array<{ slug: string; reason: string }> = [];

  const watchdog = createPeerWatchdog({
    stateDir,
    paseoHome: home,
    home,
    factory,
    daemon: () => daemon,
    ...(options.reviveBridge !== undefined ? { reviveBridge: options.reviveBridge } : {}),
    ...(options.setAgentModel !== undefined ? { setAgentModel: options.setAgentModel } : {}),
    ...(options.setAgentThinking !== undefined ? { setAgentThinking: options.setAgentThinking } : {}),
    stopAgent: async () => ({ ok: true as const, output: "" }),
    usage,
    ...(options.isGateActive !== undefined ? { isGateActive: options.isGateActive } : {}),
    isPluginArchived: (id) => pluginArchived.has(id),
    markPluginArchive: (id) => pluginArchived.add(id),
    clearPluginArchive: (id) => pluginArchived.delete(id),
    queueLeadMail: (s, mail) => {
      queuedLeadMails.push({ slug: s, task: mail.task, text: mail.text });
    },
    emitStateChange: (s, reason) => stateChanges.push({ slug: s, reason }),
    onLog: () => {},
  });

  const leadMail = createLeadMailRuntime({
    factory,
    stateDir,
    home,
    daemon: () => daemon,
    usage,
    usagePaths: { userHome, stateDir },
    ...(options.reviveBridge !== undefined ? { reviveBridge: options.reviveBridge } : {}),
    stopAgent: async () => ({ ok: true as const, output: "" }),
    ensureLead: async () => ({ ok: true, agentId: "lead-1", created: false, projectRoot: root, slug }),
    retireLead: async () => ({ ok: true, agentId: "lead-1" }),
    onLog: () => {},
  });
  t.after(() => leadMail.stop());

  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    userHome,
    daemon,
    usage,
    ...(options.reviveBridge !== undefined ? { reviveBridge: options.reviveBridge } : {}),
    ...(options.setAgentModel !== undefined ? { setAgentModel: options.setAgentModel } : {}),
    ...(options.setAgentThinking !== undefined ? { setAgentThinking: options.setAgentThinking } : {}),
    stopAgent: async () => ({ ok: true as const, output: "" }),
    markPluginArchive: ({ agentId }) => leadMail.markPluginArchive(agentId),
    clearPluginArchive: ({ agentId }) => leadMail.clearPluginArchive(agentId),
    enqueueLeadMail: (s, mail) => leadMail.enqueueLeadMail(s, mail),
    pumpProjectLead: (s) => leadMail.pumpProjectLead(s),
    peerWatchdog: () => watchdog,
    onLog: () => {},
  });

  return {
    dir,
    userHome,
    stateDir,
    home,
    root,
    slug,
    factory,
    agents,
    sent,
    created,
    updatedLabels,
    timelines,
    daemon,
    usage,
    watchdog,
    leadMail,
    handlers,
    pluginArchived,
    queuedLeadMails,
    stateChanges,
  };
}

function addTaskPeer(
  h: ReturnType<typeof makePeerHarness>,
  task: string,
  agentId: string,
  opts: {
    disposition?: "engineer" | "scout";
    status?: string;
    gate?: string;
    sessionPath?: string;
  } = {},
) {
  h.factory.setContract({
    task,
    workspace: h.root,
    gate: opts.disposition === "scout" ? "" : (opts.gate ?? "true"),
    ...(opts.disposition === "scout" ? {} : { artifact: "README.md" }),
    ...(opts.disposition ? { disposition: opts.disposition } : {}),
  });
  const wt = prepareTaskWorktree({ stateDir: h.stateDir, workspace: h.root, task });
  assert.ok(wt.ok);
  h.factory.requestSpawn({ task, provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  const sessionFile = opts.sessionPath ?? join(h.dir, `${agentId}.jsonl`);
  writeLines(sessionFile, [piAssistant(300, 700, 50, 0.04)]);
  h.agents.push({
    id: agentId,
    provider: "pi/zai/glm-5.3",
    title: `Peer · ${task}`,
    status: opts.status ?? "idle",
    model: "glm-5.3",
    thinkingOptionId: null,
    labels: { seat: "agent", project: h.slug, task },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    cwd: wt.path,
    persistence: {
      provider: "pi",
      sessionId: `sess-${agentId}`,
      nativeHandle: sessionFile,
    },
    lastUsage: null,
  });
  return { worktree: wt.path, sessionFile };
}

test("PeerWatchdog.onAgentArchived ignores Plugin archive, settled (accepted/closed), read-only auto-settling, and open/completed Gate Claims", async (t) => {
  const activeGateTasks = new Set<string>();
  const h = makePeerHarness(t, { isGateActive: (_s, task) => activeGateTasks.has(task) });

  // 1. Plugin archive via callback AND via disk plugin-archive-markers.json
  addTaskPeer(h, "T-PLUG-CB", "peer-plug-cb");
  h.pluginArchived.add("peer-plug-cb");
  const cbRes = await h.watchdog.onAgentArchived("peer-plug-cb");
  assert.equal(cbRes.handled, false);
  assert.equal(cbRes.leadMailQueued, false);
  assert.equal(h.pluginArchived.has("peer-plug-cb"), false);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-PLUG-CB"), undefined);

  addTaskPeer(h, "T-PLUG-DISK", "peer-plug-disk");
  markPluginArchiveMarker(h.stateDir, "peer-plug-disk");
  const diskRes = await h.watchdog.onAgentArchived("peer-plug-disk");
  assert.equal(diskRes.handled, false);
  assert.equal(hasPluginArchiveMarker(h.stateDir, "peer-plug-disk"), false);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-PLUG-DISK"), undefined);

  // 2. Accepted Task
  const acc = addTaskPeer(h, "T-ACC", "peer-acc");
  writeFileSync(join(acc.worktree, "a.txt"), "ok\n");
  gitCommitAll(acc.worktree);
  const accSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: acc.worktree, encoding: "utf8" }).trim();
  const handoffOk = { outcome: "complete" as const, scope: "ok", verification: "ok", unknowns: "none" };
  await h.factory.claim({ task: "T-ACC", sha: accSha, agent: "peer-acc", handoff: handoffOk });
  await h.factory.accept({ task: "T-ACC", attempt: 1, accepted_by: "lead", authority: "lead", skipWorktreeCleanup: true });
  const accRes = await h.watchdog.onAgentArchived("peer-acc");
  assert.equal(accRes.handled, false);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-ACC"), undefined);

  // 3. Closed Task
  addTaskPeer(h, "T-CLOSED", "peer-closed");
  await h.factory.close({ task: "T-CLOSED", reason: "superseded" });
  const closedRes = await h.watchdog.onAgentArchived("peer-closed");
  assert.equal(closedRes.handled, false);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-CLOSED"), undefined);

  // 4. Read-only disposition with claim_reported (auto-settling)
  const ro = addTaskPeer(h, "T-RO", "peer-ro", { disposition: "scout" });
  const roSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ro.worktree, encoding: "utf8" }).trim();
  await h.factory.claim({ task: "T-RO", sha: roSha, agent: "peer-ro", handoff: handoffOk });
  const roRes = await h.watchdog.onAgentArchived("peer-ro");
  assert.equal(roRes.handled, false);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-RO"), undefined);

  // 5. Active Gate via isGateActive AND via tasksWithOpenGate (gate_queued without gate_finished)
  addTaskPeer(h, "T-GATE-ACT", "peer-gate-act");
  activeGateTasks.add("T-GATE-ACT");
  const gateActRes = await h.watchdog.onAgentArchived("peer-gate-act");
  assert.equal(gateActRes.handled, false);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-GATE-ACT"), undefined);

  const openGate = addTaskPeer(h, "T-GATE-OPEN", "peer-gate-open");
  const ogSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: openGate.worktree, encoding: "utf8" }).trim();
  await h.factory.admitClaim({ task: "T-GATE-OPEN", sha: ogSha, agent: "peer-gate-open", queueId: "q-open-1", handoff: handoffOk });
  const gateOpenRes = await h.watchdog.onAgentArchived("peer-gate-open");
  assert.equal(gateOpenRes.handled, false);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-GATE-OPEN"), undefined);

  // 6. Completed complete Claim (`claim_reported` in epoch even after Gate finished red)
  const claimed = addTaskPeer(h, "T-CLAIMED", "peer-claimed", { gate: "false" });
  const clSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: claimed.worktree, encoding: "utf8" }).trim();
  await h.factory.claim({ task: "T-CLAIMED", sha: clSha, agent: "peer-claimed", handoff: handoffOk });
  const claimedRes = await h.watchdog.onAgentArchived("peer-claimed");
  assert.equal(claimedRes.handled, false);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-CLAIMED"), undefined);
});

test("archive marker hygiene on commands.ts, spool.ts, and peer-handoff.ts prevents Outside archive and clears markers on archive error", async (t) => {
  const failArchiveFor = new Set<string>(["peer-fail-cmd"]);
  const h = makePeerHarness(t, { failArchiveFor });

  // 1. commands.ts: archiveAcceptedTaskWorkspace sets marker on success and clears on failure
  const acc1 = addTaskPeer(h, "T-CMD-OK", "peer-cmd-ok");
  const sha1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: acc1.worktree, encoding: "utf8" }).trim();
  await h.factory.claim({ task: "T-CMD-OK", sha: sha1, agent: "peer-cmd-ok", handoff: { outcome: "complete", scope: "ok", verification: "ok", unknowns: "none" } });
  await h.factory.accept({ task: "T-CMD-OK", attempt: 1, accepted_by: "lead", authority: "lead", skipWorktreeCleanup: true });
  const markedCmd: string[] = [];
  await archiveAcceptedTaskWorkspace(h.factory, h.daemon, "T-CMD-OK", h.home, async () => ({ archivedWorkspaces: [], removedProjects: [] }) as never, {
    markPluginArchive: (id) => {
      markedCmd.push(id);
      h.pluginArchived.add(id);
    },
    clearPluginArchive: (id) => h.pluginArchived.delete(id),
  });
  assert.ok(markedCmd.includes("peer-cmd-ok"));
  assert.equal(hasPluginArchiveMarker(h.stateDir, "peer-cmd-ok"), true);
  assert.equal((await h.watchdog.onAgentArchived("peer-cmd-ok")).handled, false);

  addTaskPeer(h, "T-CMD-FAIL", "peer-fail-cmd");
  const clearedCmd: string[] = [];
  await archiveAcceptedTaskWorkspace(h.factory, h.daemon, "T-CMD-FAIL", h.home, async () => ({ archivedWorkspaces: [], removedProjects: [] }) as never, {
    markPluginArchive: (id) => h.pluginArchived.add(id),
    clearPluginArchive: (id) => {
      clearedCmd.push(id);
      h.pluginArchived.delete(id);
    },
  });
  assert.ok(clearedCmd.includes("peer-fail-cmd"));
  assert.equal(hasPluginArchiveMarker(h.stateDir, "peer-fail-cmd"), false);

  // 2. commands.ts: sweepSettledTaskArtifacts marks plugin archive on settled Task Peer
  addTaskPeer(h, "T-SWEEP", "peer-sweep");
  await h.factory.close({ task: "T-SWEEP", reason: "done" });
  const sweepMarked: string[] = [];
  const sweepRes = await sweepSettledTaskArtifacts({
    stateDir: h.stateDir,
    slug: h.slug,
    root: h.root,
    factory: h.factory,
    daemon: h.daemon,
    home: h.home,
    cleanup: async () => ({ archivedWorkspaces: [], removedProjects: [] }) as never,
    markPluginArchive: (id) => sweepMarked.push(id),
    clearPluginArchive: () => {},
  });
  assert.ok(sweepRes.archivedPeerIds.includes("peer-sweep"));
  assert.ok(sweepMarked.includes("peer-sweep"));
  assert.equal(hasPluginArchiveMarker(h.stateDir, "peer-sweep"), true);

  // 3. spool.ts: re-contract (resetPeer: true) and task_close mark plugin archive
  addTaskPeer(h, "T-SPOOL-RC", "peer-spool-rc");
  const spoolMarked: string[] = [];
  const rcReply = await handleSpoolRequest(
    h.factory,
    {
      id: "sp-rc",
      kind: "contract",
      task: "T-SPOOL-RC",
      workspace: h.root,
      gate: "true",
      artifact: "README.md",
      outcome: "Re-contract T-SPOOL-RC",
      invariants: "Clean",
      exclusions: "None",
      verification: "true",
      resetPeer: true,
      submitter: "lead-1",
    },
    {
      daemon: h.daemon,
      home: h.home,
      markPluginArchive: (id) => spoolMarked.push(id),
      clearPluginArchive: () => {},
      stopAgent: async () => ({ ok: true as const, output: "" }),
    },
  );
  assert.equal(rcReply.ok, true, rcReply.ok ? "" : rcReply.message);
  assert.ok(spoolMarked.includes("peer-spool-rc"));
  assert.equal(hasPluginArchiveMarker(h.stateDir, "peer-spool-rc"), true);

  addTaskPeer(h, "T-SPOOL-CLOSE", "peer-spool-close");
  const closeMarked: string[] = [];
  const closeReply = await handleSpoolRequest(
    h.factory,
    {
      id: "sp-close",
      kind: "close",
      task: "T-SPOOL-CLOSE",
      reason: "no longer needed",
      submitter: "lead-1",
    },
    {
      daemon: h.daemon,
      home: h.home,
      markPluginArchive: (id) => closeMarked.push(id),
      clearPluginArchive: () => {},
      stopAgent: async () => ({ ok: true as const, output: "" }),
    },
  );
  assert.equal(closeReply.ok, true);
  assert.ok(closeMarked.includes("peer-spool-close"));
  assert.equal(hasPluginArchiveMarker(h.stateDir, "peer-spool-close"), true);

  // 4. peer-handoff.ts: outgoing Peer archive marks plugin archive so Outside archive is NOT triggered
  const ph = addTaskPeer(h, "T-HANDOFF-MK", "peer-handoff-mk");
  writeFileSync(join(ph.worktree, "change.ts"), "export const x = 1;\n");
  gitCommitAll(ph.worktree);
  const handoffMarked: string[] = [];
  const handoffRt = createPeerHandoffRuntime({
    factory: h.factory,
    stateDir: h.stateDir,
    home: h.home,
    daemon: () => h.daemon,
    stopAgent: async () => ({ ok: true as const, output: "" }),
    timeoutMs: 1_000,
    readTokens: () => ({ usedTokens: 100, maxTokens: 100_000 }),
    markPluginArchive: (id) => {
      handoffMarked.push(id);
      h.pluginArchived.add(id);
    },
    clearPluginArchive: (id) => h.pluginArchived.delete(id),
    queueBlocked: () => {},
    wake: async () => {},
    log: () => {},
  });
  t.after(() => handoffRt.stop());
  const hReply = await handoffRt.handoff({ slug: h.slug, seat: "peer:T-HANDOFF-MK", action: "replaceNow" });
  assert.equal(hReply.ok, true);
  assert.ok(handoffMarked.includes("peer-handoff-mk"));
  const afterHandoffArchive = await h.watchdog.onAgentArchived("peer-handoff-mk");
  assert.equal(afterHandoffArchive.handled, false);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-HANDOFF-MK"), undefined);
});

test("eligible Peer Outside archive flushes Meter, writes prior-preserving 12KB/20-entry peer-handoff, sets wasRunningAtArchive, and stays Closed · Revivable without Lead mail", async (t) => {
  const h = makePeerHarness(t);
  const peerInfo = addTaskPeer(h, "T-RUN", "peer-run", { status: "running" });

  // Seed prior peer-handoff-<task>.md and 25 timeline entries
  const handoverPath = join(projectStateDir(h.stateDir, h.slug), "peer-handoff-T-RUN.md");
  writeFileSync(handoverPath, "1. Remaining Requirements\nFinish token parser edge case.\n\n2. Dead Ends\nAvoid regex backtracking.");
  h.timelines.set(
    "peer-run",
    Array.from({ length: 25 }, (_, i) => ({
      seqEnd: i + 1,
      item: { type: i % 2 === 0 ? "user_message" : "assistant_message", text: `Timeline entry ${i + 1}` },
    })),
  );
  // Also mark pausedByOwner beforehand to verify Outside archive clears it
  await h.watchdog.onPeerTurnEnded({ slug: h.slug, root: h.root }, { agentId: "peer-run", outcome: { kind: "canceled" } });
  assert.equal(readPeerWatchdogState(h.stateDir, h.slug, "T-RUN")?.pausedByOwner, true);

  // Add extra usage tokens and dirty file in worktree
  writeFileSync(peerInfo.sessionFile, `${readFileSync(peerInfo.sessionFile, "utf8")}${JSON.stringify(piAssistant(200, 300, 50, 0.02))}\n`);
  writeFileSync(join(peerInfo.worktree, "wip.ts"), "export const wip = true;\n");

  // Trigger via leadMail.onAgentArchived (exercises projectLane serialization + leadMailQueued: false gate)
  h.agents.find((a) => a.id === "peer-run")!.archivedAt = "2026-12-01T00:10:00.000Z";
  await h.leadMail.onAgentArchived({ agentId: "peer-run", wasRunningAtArchive: true });

  // Meter flushed
  assert.equal(readProjectUsage(h.stateDir, h.slug)?.sessions["peer-run"]?.totalTokens, 1_600);
  assert.equal(h.factory.ledger.eventsFor("T-RUN").some((e) => e.event === "meter_written"), true);

  // Handover written <= 12KB with Prior Handover + newest 20 entries (6..25)
  const writtenHandover = readFileSync(handoverPath, "utf8");
  assert.ok(Buffer.byteLength(writtenHandover, "utf8") <= 12 * 1024);
  assert.match(writtenHandover, /## Prior Handover/);
  assert.match(writtenHandover, /Finish token parser edge case/);
  assert.match(writtenHandover, /Timeline entry 25/);
  assert.doesNotMatch(writtenHandover, /Timeline entry 1\b/);

  // revivable-peer persisted with wasRunningAtArchive === true; pausedByOwner cleared; zero Lead escalation
  const rec = readRevivablePeer(h.stateDir, h.slug, "T-RUN");
  assert.ok(rec);
  assert.equal(rec.agentId, "peer-run");
  assert.equal(rec.wasRunningAtArchive, true);
  assert.equal(readPeerWatchdogState(h.stateDir, h.slug, "T-RUN")?.pausedByOwner, false);
  assert.equal(readLeadMailbox(join(projectStateDir(h.stateDir, h.slug), "mailbox.jsonl")).queued.length, 0);
  assert.equal(h.sent.some((m) => m.id === "lead-1" && m.text.includes("archived/vanished")), false);
});

test("reopenRevivablePeer: same-provider revive tracks lineage, switches model/thinking, injects interrupted note only when wasRunningAtArchive === true", async (t) => {
  const modelSwitches: Array<{ id: string; model: string }> = [];
  const thinkingSwitches: Array<{ id: string; thinking: string }> = [];
  const resumeCalls: Array<{ sessionId?: string; overrides?: Record<string, unknown> }> = [];

  const h = makePeerHarness(t, {
    setAgentModel: async (id, model) => {
      modelSwitches.push({ id, model });
      return { ok: true as const, output: "" };
    },
    setAgentThinking: async (id, thinking) => {
      thinkingSwitches.push({ id, thinking });
      return { ok: true as const, output: "" };
    },
    reviveBridge: {
      resumeAgent: async ({ handle, overrides }) => {
        resumeCalls.push({ sessionId: handle?.sessionId, overrides: overrides as Record<string, unknown> });
        const revivedId = handle?.sessionId === "sess-peer-wrun" ? "peer-wrun-revived" : "peer-idle-revived";
        const task = handle?.sessionId === "sess-peer-wrun" ? "T-WRUN" : "T-WIDLE";
        const wt = join(projectStateDir(h.stateDir, h.slug), "worktrees", task);
        const snap: SurfaceAgentSnapshot = {
          id: revivedId,
          provider: "pi/zai/glm-5.3",
          title: `Peer · ${task}`,
          status: "idle",
          model: "zai/glm-5.3",
          thinkingOptionId: "low",
          labels: { seat: "agent", project: h.slug, task },
          archivedAt: null,
          requiresAttention: false,
          attentionReason: null,
          createdAt: "2026-12-01T01:00:00.000Z",
          updatedAt: "2026-12-01T01:00:00.000Z",
          cwd: wt,
          persistence: { provider: "pi", sessionId: handle?.sessionId ?? "sess" },
        };
        h.agents.push(snap);
        return {
          ok: true,
          agent: {
            id: revivedId,
            provider: snap.provider,
            model: snap.model,
            thinkingOptionId: "low",
            status: "idle",
            title: snap.title,
            cwd: wt,
            workspaceId: null,
            labels: snap.labels,
            archivedAt: null,
            persistence: { provider: "pi", sessionId: handle?.sessionId ?? "sess" },
          },
        };
      },
    },
  });

  // 1. Running at archive -> injects [Session reopened after UI close] + git status --short, switches drifted model/thinking
  const wrun = addTaskPeer(h, "T-WRUN", "peer-wrun", { status: "running" });
  writeFileSync(join(wrun.worktree, "partial.ts"), "dirty\n");
  h.agents.find((a) => a.id === "peer-wrun")!.archivedAt = "2026-12-01T00:20:00.000Z";
  await h.watchdog.onAgentArchived("peer-wrun", { wasRunningAtArchive: true });

  // Drift configured worker lane within same provider family ("pi")
  saveLanes(h.stateDir, {
    supervisor: "pi/zai/glm-5.3",
    lead: "pi/zai/glm-5.3",
    worker: "pi/zai/glm-5.4:high",
    watch: "pi/zai/glm-5.3",
    freshEyes: "pi/zai/glm-5.3",
  }, h.slug);

  const reopenedRun = await h.watchdog.reopenRevivablePeer({ slug: h.slug, task: "T-WRUN" });
  assert.equal(reopenedRun.ok, true);
  if (reopenedRun.ok) {
    assert.equal(reopenedRun.agentId, "peer-wrun-revived");
    assert.equal(reopenedRun.reopened, true);
    assert.equal(reopenedRun.fallbackReplaced, false);
  }
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-WRUN"), undefined);
  assert.ok(modelSwitches.some((m) => m.id === "peer-wrun-revived" && m.model === "zcode/glm-5.4"));
  assert.ok(thinkingSwitches.some((m) => m.id === "peer-wrun-revived" && m.thinking === "high"));
  assert.ok(h.updatedLabels.some((u) => u.id === "peer-wrun-revived" && u.labels?.seat === "agent"));

  // Lineage recorded in usage.json
  const usageFile = readProjectUsage(h.stateDir, h.slug);
  assert.ok(usageFile?.reviveLineage?.some((l) => l.priorAgentId === "peer-wrun" && l.revivedAgentId === "peer-wrun-revived" && l.sessionId === "sess-peer-wrun"));
  assert.equal(usageFile?.sessions["peer-wrun-revived"]?.revivedFromAgentId, "peer-wrun");

  // Interrupted-turn note + git status --short sent
  const resumeMsg = h.sent.find((m) => m.id === "peer-wrun-revived");
  assert.ok(resumeMsg);
  assert.match(resumeMsg.text, /\[Session reopened after UI close\]/);
  assert.match(resumeMsg.text, /Worktree git status --short:/);
  assert.match(resumeMsg.text, /partial\.ts/);

  // 2. Idle at archive -> omits [Session reopened after UI close]
  addTaskPeer(h, "T-WIDLE", "peer-widle", { status: "idle" });
  h.agents.find((a) => a.id === "peer-widle")!.archivedAt = "2026-12-01T00:20:00.000Z";
  await h.watchdog.onAgentArchived("peer-widle", { wasRunningAtArchive: false });

  const reopenedIdle = await h.watchdog.reopenRevivablePeer({ slug: h.slug, task: "T-WIDLE" });
  assert.equal(reopenedIdle.ok, true);
  assert.equal(h.sent.some((m) => m.id === "peer-idle-revived" && m.text.includes("[Session reopened after UI close]")), false);
});

test("reopenRevivablePeer falls back to handover-seeded replacement Peer on cross-provider switch or revive error while preserving dirty worktree", async (t) => {
  const h = makePeerHarness(t, {
    reviveBridge: {
      resumeAgent: async () => ({ ok: false, error: "session deleted on disk", errorCode: "not-found" }),
      importAgent: async () => ({ ok: false, error: "session deleted on disk", errorCode: "not-found" }),
    },
  });

  // Case 1: Revive failure fallback
  const failWt = addTaskPeer(h, "T-FALL-ERR", "peer-fall-err", { status: "running" });
  writeFileSync(join(failWt.worktree, "dirty-work.txt"), "keep me intact\n");
  h.agents.find((a) => a.id === "peer-fall-err")!.archivedAt = "2026-12-01T00:30:00.000Z";
  await h.watchdog.onAgentArchived("peer-fall-err", { wasRunningAtArchive: true });

  const res1 = await h.watchdog.reopenRevivablePeer({ slug: h.slug, task: "T-FALL-ERR" });
  assert.equal(res1.ok, true);
  if (res1.ok) {
    assert.equal(res1.reopened, true);
    assert.equal(res1.fallbackReplaced, true);
  }
  assert.equal(readFileSync(join(failWt.worktree, "dirty-work.txt"), "utf8"), "keep me intact\n");
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-FALL-ERR"), undefined);
  const created1 = h.created.find((c) => c.labels.task === "T-FALL-ERR");
  assert.ok(created1);
  assert.equal(created1.labels.seat, "agent");
  assert.match(created1.prompt ?? "", /peer-handoff-T-FALL-ERR\.md/);
  assert.match(created1.prompt ?? "", /\[Session reopened after UI close\]/);

  // Case 2: Cross-provider worker lane drift -> skips resumeAgent, spawns fresh replacement on new provider
  const crossWt = addTaskPeer(h, "T-FALL-XP", "peer-fall-xp", { status: "idle" });
  writeFileSync(join(crossWt.worktree, "xp-work.txt"), "cross provider dirty\n");
  h.agents.find((a) => a.id === "peer-fall-xp")!.archivedAt = "2026-12-01T00:35:00.000Z";
  await h.watchdog.onAgentArchived("peer-fall-xp", { wasRunningAtArchive: false });

  saveLanes(h.stateDir, {
    supervisor: "pi/zai/glm-5.3",
    lead: "pi/zai/glm-5.3",
    worker: "claude/sonnet",
    watch: "pi/zai/glm-5.3",
    freshEyes: "pi/zai/glm-5.3",
  }, h.slug);

  const res2 = await h.watchdog.reopenRevivablePeer({ slug: h.slug, task: "T-FALL-XP" });
  assert.equal(res2.ok, true);
  if (res2.ok) {
    assert.equal(res2.reopened, true);
    assert.equal(res2.fallbackReplaced, true);
  }
  assert.equal(readFileSync(join(crossWt.worktree, "xp-work.txt"), "utf8"), "cross provider dirty\n");
  const created2 = h.created.find((c) => c.labels.task === "T-FALL-XP");
  assert.ok(created2);
  assert.equal(created2.provider, "claude/sonnet");
  assert.equal(created2.labels.seat, "agent");
  assert.doesNotMatch(created2.prompt ?? "", /\[Session reopened after UI close\]/);
});

test("markHandedBack / factory.peer.hand_back succeeds on Closed · Revivable Peer, clears revivable-peer, preserves handover, notifies Lead", async (t) => {
  const h = makePeerHarness(t);
  const wt = addTaskPeer(h, "T-HB", "peer-hb", { status: "idle" });
  writeFileSync(join(wt.worktree, "unfinished.ts"), "export const partial = 1;\n");
  h.agents.find((a) => a.id === "peer-hb")!.archivedAt = "2026-12-01T00:40:00.000Z";
  await h.watchdog.onAgentArchived("peer-hb", { wasRunningAtArchive: false });

  const handoverPath = join(projectStateDir(h.stateDir, h.slug), "peer-handoff-T-HB.md");
  assert.ok(readRevivablePeer(h.stateDir, h.slug, "T-HB"));
  assert.ok(existsSync(handoverPath));

  const hbReply = await h.handlers.peerHandBack({ projectRoot: h.root, task: "T-HB", note: "Lead please pick up" });
  assert.equal(hbReply.ok, true, hbReply.ok ? "" : hbReply.error);
  if (hbReply.ok) {
    assert.ok(hbReply.dirtyFiles.some((f) => f.includes("unfinished.ts")));
  }
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-HB"), undefined);
  assert.equal(existsSync(handoverPath), true, "peer-handoff-<task>.md preserved for Lead");
  assert.ok(readPeerWatchdogState(h.stateDir, h.slug, "T-HB")?.handedBackAt);
  assert.ok(h.sent.some((m) => m.id === "lead-1" && m.text.includes("Owner Hand-Back") && m.text.includes("peer-handoff-T-HB.md") && m.text.includes("Lead please pick up")));
});

test("regression: leadMail.watchdog forwards reviveBridge and clearPluginArchive for lossless Reopen Peer", async (t) => {
  const resumeCalls: string[] = [];
  let hRef!: ReturnType<typeof makePeerHarness>;
  const h = makePeerHarness(t, {
    reviveBridge: {
      resumeAgent: async ({ handle, overrides }) => {
        resumeCalls.push(handle?.sessionId ?? "");
        const wt = String(overrides?.cwd ?? hRef.root);
        const snap: SurfaceAgentSnapshot = {
          id: "peer-lm-revived",
          provider: "pi/zai/glm-5.3",
          title: "Peer · T-LM-REV",
          status: "idle",
          model: "zai/glm-5.3",
          labels: { seat: "agent", project: hRef.slug, task: "T-LM-REV" },
          archivedAt: null,
          requiresAttention: false,
          attentionReason: null,
          createdAt: "2026-12-01T01:00:00.000Z",
          updatedAt: "2026-12-01T01:00:00.000Z",
          cwd: wt,
          persistence: { provider: "pi", sessionId: handle?.sessionId ?? "sess" },
        };
        hRef.agents.push(snap);
        return {
          ok: true,
          agent: {
            id: snap.id,
            provider: snap.provider,
            model: snap.model,
            status: snap.status,
            title: snap.title,
            cwd: snap.cwd,
            workspaceId: null,
            labels: snap.labels,
            archivedAt: null,
            persistence: { provider: "pi", sessionId: handle?.sessionId ?? "sess" },
          },
        };
      },
    },
  });
  hRef = h;

  const surfaceWithLeadMailWatchdog = createSurfaceHandlers({
    factory: h.factory,
    stateDir: h.stateDir,
    home: h.home,
    userHome: h.userHome,
    daemon: h.daemon,
    usage: h.usage,
    stopAgent: async () => ({ ok: true as const, output: "" }),
    enqueueLeadMail: (s, mail) => h.leadMail.enqueueLeadMail(s, mail),
    pumpProjectLead: (s) => h.leadMail.pumpProjectLead(s),
    peerWatchdog: () => h.leadMail.watchdog,
    onLog: () => {},
  });

  // 1. clearPluginArchive is forwarded to leadMail.watchdog
  h.leadMail.markPluginArchive("peer-lm-mk");
  await h.leadMail.watchdog.onAgentArchived("peer-lm-mk");
  assert.equal(h.leadMail.isPluginArchived("peer-lm-mk"), false);

  // 2. reviveBridge is forwarded to leadMail.watchdog so Reopen Peer runs Seat revive
  addTaskPeer(h, "T-LM-REV", "peer-lm-1", { status: "idle" });
  h.agents.find((a) => a.id === "peer-lm-1")!.archivedAt = "2026-12-01T00:10:00.000Z";
  await h.leadMail.onAgentArchived({ agentId: "peer-lm-1", wasRunningAtArchive: false });
  assert.ok(readRevivablePeer(h.stateDir, h.slug, "T-LM-REV"));

  const reopened = await surfaceWithLeadMailWatchdog.peerResume({ projectRoot: h.root, task: "T-LM-REV" });
  assert.equal(reopened.ok, true, reopened.ok ? "" : reopened.error);
  if (reopened.ok) {
    assert.equal(reopened.agentId, "peer-lm-revived");
    assert.equal(reopened.reopened, true);
    assert.equal(reopened.fallbackReplaced, false);
  }
  assert.deepEqual(resumeCalls, ["sess-peer-lm-1"]);
});

test("regression: PeerWatchdog.onAgentArchived allows Closed · Revivable for Attempt 2 Peer respawned after Attempt 1 red Claim", async (t) => {
  const h = makePeerHarness(t);
  const peer1 = addTaskPeer(h, "T-ATT2", "peer-att1", { gate: "false", status: "idle" });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: peer1.worktree, encoding: "utf8" }).trim();
  await h.factory.claim({
    task: "T-ATT2",
    sha,
    agent: "peer-att1",
    handoff: { outcome: "complete", scope: "attempt 1", verification: "failed gate", unknowns: "none" },
  });
  h.agents.find((a) => a.id === "peer-att1")!.archivedAt = "2026-12-01T00:05:00.000Z";

  const resp = h.factory.respawn({ task: "T-ATT2", provider: "pi/zai/glm-5.3", died_agent: "peer-att1" });
  assert.equal(resp.outcome, "dispatched");
  h.agents.push({
    id: "peer-att2",
    provider: "pi/zai/glm-5.3",
    title: "Peer · T-ATT2",
    status: "running",
    model: "glm-5.3",
    labels: { seat: "agent", project: h.slug, task: "T-ATT2" },
    archivedAt: "2026-12-01T00:10:00.000Z",
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-12-01T00:06:00.000Z",
    updatedAt: "2026-12-01T00:10:00.000Z",
    cwd: peer1.worktree,
    persistence: { provider: "pi", sessionId: "sess-peer-att2" },
  });

  const res = await h.watchdog.onAgentArchived("peer-att2", { wasRunningAtArchive: true });
  assert.equal(res.handled, true);
  assert.equal(res.revivable, true);
  const rec = readRevivablePeer(h.stateDir, h.slug, "T-ATT2");
  assert.ok(rec);
  assert.equal(rec.agentId, "peer-att2");
  assert.equal(rec.wasRunningAtArchive, true);
});
