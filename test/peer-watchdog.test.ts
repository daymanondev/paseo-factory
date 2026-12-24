import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import { readLeadMailbox } from "../plugin/server/core/mailbox.ts";
import { ensureProjectRegistered, projectStateDir, resolveProject, writeProjectRegistration } from "../plugin/server/core/project.ts";
import { readProjectUsage } from "../plugin/server/core/usage-status.ts";
import { prepareTaskWorktree } from "../plugin/server/core/workspace.ts";
import { readRevivablePeer } from "../plugin/server/core/revivable-seats.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { foldPanel } from "../plugin/server/panel.ts";
import { createPeerHandoffRuntime } from "../plugin/server/peer-handoff.ts";
import { createPeerWatchdog, readPeerWatchdogState, type WatchdogTimings } from "../plugin/server/peer-watchdog.ts";
import { createSurfaceHandlers, type SurfaceAgentSnapshot, type SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { createUsageRuntime } from "../plugin/server/usage-rollup.ts";
import { disposeDir, gitCommitAll, gitCommitChanges, makeTempDir } from "./helpers.ts";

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

function makeHarness(
  t: import("node:test").TestContext,
  options: {
    nowRef?: { current: number };
    timings?: Partial<WatchdogTimings>;
    onStop?: (agentId: string) => void | Promise<void>;
  } = {},
) {
  const dir = makeTempDir("peer-watchdog-");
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

  const factory = createFactory({ stateDir });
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
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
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
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      cwd: root,
      lastUsage: null,
    },
  ];
  const sent: { id: string; text: string }[] = [];
  const stopped: string[] = [];
  const timelines = new Map<string, Array<{ seqEnd: number; type?: string; text?: string }>>();

  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async (opts) => ({
        entries: agents
          .filter((a) => (opts?.filter?.includeArchived ? true : a.archivedAt === null))
          .map((agent) => ({ agent })),
      }),
      create: async (opts) => {
        const id = `agent-${agents.length + 1}`;
        agents.push({
          id,
          provider: opts.config.provider,
          title: opts.title,
          status: "running",
          model: null,
          labels: opts.labels,
          archivedAt: null,
          requiresAttention: false,
          attentionReason: null,
          createdAt: new Date(options.nowRef?.current ?? Date.now()).toISOString(),
          updatedAt: new Date(options.nowRef?.current ?? Date.now()).toISOString(),
          cwd: opts.cwd,
          lastUsage: null,
        });
        return { id };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sent.push({ id, text });
        },
        archive: async () => {
          const found = agents.find((a) => a.id === id);
          if (found) found.archivedAt = new Date().toISOString();
          return { archivedAt: new Date().toISOString() };
        },
        timeline: {
          refetch: async () => ({ entries: timelines.get(id) ?? [] }),
        },
      }),
    },
    providers: { listAvailable: async () => ({ providers: [] }), listModels: async () => ({ models: [] }) },
  };

  const usage = createUsageRuntime({ factory, stateDir, userHome, paseoHome: home, daemon: () => daemon });
  t.after(() => usage.stop());

  const stopAgent = async (agentId: string) => {
    stopped.push(agentId);
    const agent = agents.find((a) => a.id === agentId);
    if (agent) agent.status = "idle";
    await options.onStop?.(agentId);
    return { ok: true as const, output: "" };
  };

  const gatedTasks = new Set<string>();
  const leadMail = createLeadMailRuntime({
    factory,
    stateDir,
    home,
    daemon: () => daemon,
    usage,
    usagePaths: { userHome, stateDir },
    stopAgent,
    ensureLead: async () => ({ ok: true, agentId: "lead-1", created: false, projectRoot: root, slug }),
    retireLead: async () => ({ ok: true, agentId: "lead-1" }),
    isGateActive: (_slug, task) => gatedTasks.has(task),
    watchdogTimings: {
      stallSilenceMs: 15 * 60_000,
      postNudgeSilenceMs: 2 * 60_000,
      denialGraceMs: 30_000,
      denialReStallMs: 10 * 60_000,
      ...(options.timings ?? {}),
      ...(options.nowRef ? { now: () => options.nowRef!.current } : {}),
    },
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
    stopAgent,
    enqueueLeadMail: (s, mail) => leadMail.enqueueLeadMail(s, mail),
    pumpProjectLead: (s) => leadMail.pumpProjectLead(s),
    peerWatchdog: () => leadMail.watchdog,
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
    stopped,
    timelines,
    gatedTasks,
    daemon,
    usage,
    leadMail,
    handlers,
  };
}

test("Rule A: Stalled Life signal stops running Peer without Pause(user), persists 1 recovery nudge across reload, and escalates on 2m post-nudge silence", async (t) => {
  const nowRef = { current: Date.parse("2026-10-01T10:00:00.000Z") };
  let harnessRef: ReturnType<typeof makeHarness>;
  const harness = makeHarness(t, {
    nowRef,
    onStop: async (agentId) => {
      // Simulate daemon emitting canceled turn.after for the stopped turn
      await harnessRef.leadMail.onLeadTurnEnded({ agentId, outcome: { kind: "canceled" }, timeline: [] });
    },
  });
  harnessRef = harness;

  const contract = harness.factory.setContract({ task: "W-1", workspace: harness.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir: harness.stateDir, workspace: harness.root, task: "W-1" });
  assert.ok(wt.ok);
  harness.factory.requestSpawn({ task: "W-1", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  const peerSession = join(harness.dir, "peer-w1.jsonl");
  writeLines(peerSession, [piAssistant(1_200, 3_000, 150, 0.12)]);
  harness.agents.push({
    id: "peer-w1",
    provider: "pi/zai/glm-5.3",
    title: "Peer · W-1",
    status: "running",
    model: "glm-5.3",
    labels: { seat: "agent", project: harness.slug, task: "W-1" },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-10-01T10:00:00.000Z",
    updatedAt: "2026-10-01T10:00:00.000Z",
    cwd: wt.path,
    persistence: { nativeHandle: peerSession },
    lastUsage: null,
  });
  harness.timelines.set("peer-w1", [{ seqEnd: 4 }]);

  // Initial sweep seeds lastTimelineSeq=4, lastGrowthAt=10:00:00
  await harness.leadMail.sweepPeers();
  let wd = readPeerWatchdogState(harness.stateDir, harness.slug, "W-1");
  assert.equal(wd?.lastTimelineSeq, 4);
  assert.equal(wd?.nudgeCount, 0);

  // Advance 15m with NO timeline growth while GateQueue is marked active -> excluded!
  nowRef.current += 15 * 60_000;
  harness.gatedTasks.add("W-1");
  await harness.leadMail.sweepPeers();
  assert.equal(harness.stopped.length, 0, "Rule A excluded while task is in Gate queue");
  harness.gatedTasks.delete("W-1");

  // Clear Gate exclusion and sweep -> 1st stall triggers stop + 1 recovery nudge; watchdogStopping prevents Pause(user)
  await harness.leadMail.sweepPeers();
  assert.deepEqual(harness.stopped, ["peer-w1"]);
  wd = readPeerWatchdogState(harness.stateDir, harness.slug, "W-1");
  assert.equal(wd?.pausedByOwner, false, "watchdog stop must NOT mark pausedByOwner");
  assert.equal(wd?.watchdogStopping, false, "canceled turn.after clears watchdogStopping");
  assert.equal(wd?.nudgeCount, 1);
  const nudges = harness.sent.filter((m) => m.id === "peer-w1");
  assert.equal(nudges.length, 1);
  assert.match(nudges[0]!.text, /Do NOT blindly re-run/);
  assert.match(nudges[0]!.text, /agent_ask/);

  // Simulate Peer running again after nudge, AND simulate a fresh PeerWatchdog instance after plugin reload
  harness.agents.find((a) => a.id === "peer-w1")!.status = "running";
  const leadQueue: unknown[] = [];
  const reloadedWatchdog = createPeerWatchdog({
    stateDir: harness.stateDir,
    paseoHome: harness.home,
    home: harness.home,
    factory: harness.factory,
    daemon: () => harness.daemon,
    usage: harness.usage,
    stopAgent: async (id) => {
      harness.stopped.push(id);
      const a = harness.agents.find((entry) => entry.id === id);
      if (a) a.status = "idle";
      return { ok: true, output: "" };
    },
    queueLeadMail: (_slug, mail) => leadQueue.push(mail),
    timings: {
      stallSilenceMs: 15 * 60_000,
      postNudgeSilenceMs: 2 * 60_000,
      now: () => nowRef.current,
    },
  });

  // Advance >2m with no timeline growth -> escalates to needs_human(stalled-life-signal) + Meter flush + Lead mail
  nowRef.current += 2 * 60_000 + 1_000;
  const escalated = await reloadedWatchdog.sweepProject({ slug: harness.slug, root: harness.root });
  assert.equal(escalated.leadMailQueued, true);
  assert.equal(harness.stopped.length, 2);
  const nh = harness.factory.ledger.eventsFor("W-1").find((e) => e.event === "needs_human");
  assert.ok(nh && nh.event === "needs_human");
  assert.equal(nh.reason, "stalled-life-signal");
  assert.deepEqual(nh.evidence, { contract: contract.seq });
  assert.equal(nh.references?.contract, contract.event_id);
  assert.equal(leadQueue.length, 1);
  assert.equal((leadQueue[0] as { from: string }).from, "system");
  const usageFile = readProjectUsage(harness.stateDir, harness.slug);
  assert.equal(usageFile?.sessions["peer-w1"]?.totalTokens, 4_350, "Meter flushed on escalation");
  assert.equal(usageFile?.sessions["peer-w1"]?.startedAt, "2026-10-01T10:00:00.000Z");
});

test("Rule A: post-nudge timeline progress clears the 2m deadline and escalates on a 2nd 15m stagnation", async (t) => {
  const nowRef = { current: Date.parse("2026-10-01T11:00:00.000Z") };
  const harness = makeHarness(t, { nowRef });
  harness.factory.setContract({ task: "W-2", workspace: harness.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir: harness.stateDir, workspace: harness.root, task: "W-2" });
  assert.ok(wt.ok);
  harness.factory.requestSpawn({ task: "W-2", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  harness.agents.push({
    id: "peer-w2",
    provider: "pi/zai/glm-5.3",
    title: "Peer · W-2",
    status: "running",
    model: "glm-5.3",
    labels: { seat: "agent", project: harness.slug, task: "W-2" },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-10-01T11:00:00.000Z",
    updatedAt: "2026-10-01T11:00:00.000Z",
    cwd: wt.path,
    lastUsage: null,
  });
  harness.timelines.set("peer-w2", [{ seqEnd: 1 }]);
  await harness.leadMail.sweepPeers();

  // 1st stall at +15m -> nudged
  nowRef.current += 15 * 60_000;
  await harness.leadMail.sweepPeers();
  assert.equal(readPeerWatchdogState(harness.stateDir, harness.slug, "W-2")?.nudgeCount, 1);

  // Resume running and advance timeline seq within 1m -> clears 2m post-nudge deadline
  harness.agents.find((a) => a.id === "peer-w2")!.status = "running";
  nowRef.current += 60_000;
  harness.timelines.set("peer-w2", [{ seqEnd: 2 }]);
  await harness.leadMail.sweepPeers();

  // At +3m post-nudge (only 2m since lastGrowthAt), should NOT escalate yet
  nowRef.current += 2 * 60_000;
  await harness.leadMail.sweepPeers();
  assert.equal(harness.factory.ledger.eventsFor("W-2").some((e) => e.event === "needs_human"), false);

  // At +15m since lastGrowthAt with no more growth -> 2nd stall escalates
  nowRef.current += 13 * 60_000;
  await harness.leadMail.sweepPeers();
  const nh = harness.factory.ledger.eventsFor("W-2").find((e) => e.event === "needs_human");
  assert.ok(nh && nh.event === "needs_human" && nh.reason === "stalled-life-signal");
});

test("Rule B: Denial-stall sends 1 repoke_dispatched citing permit_denied after 30s and escalates after 10m", async (t) => {
  const nowRef = { current: Date.now() };
  const harness = makeHarness(t, { nowRef });
  harness.factory.setContract({ task: "D-1", workspace: harness.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir: harness.stateDir, workspace: harness.root, task: "D-1" });
  assert.ok(wt.ok);
  harness.factory.requestSpawn({ task: "D-1", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  harness.agents.push({
    id: "peer-d1",
    provider: "pi/zai/glm-5.3",
    title: "Peer · D-1",
    status: "idle",
    model: "glm-5.3",
    labels: { seat: "agent", project: harness.slug, task: "D-1" },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: new Date(nowRef.current).toISOString(),
    updatedAt: new Date(nowRef.current).toISOString(),
    cwd: wt.path,
    lastUsage: null,
  });
  harness.factory.ledger.append({
    event: "permit_denied",
    task: "D-1",
    kind: "bash",
    command: "rm -rf /",
    rule: "deny:destructive-rm",
    reason: "destructive rm outside worktree",
    name: "Bash",
    agent: "peer-d1",
  });

  // Before 30s grace -> no repoke
  await harness.leadMail.sweepPeers();
  assert.equal(harness.factory.ledger.eventsFor("D-1").filter((e) => e.event === "repoke_dispatched").length, 0);

  // Past 30s grace -> 1 repoke_dispatched citing exact rule/reason
  nowRef.current += 35_000;
  await harness.leadMail.sweepPeers();
  const repokes = harness.factory.ledger.eventsFor("D-1").filter((e) => e.event === "repoke_dispatched");
  assert.equal(repokes.length, 1);
  const peerMsg = harness.sent.find((m) => m.id === "peer-d1");
  assert.ok(peerMsg);
  assert.match(peerMsg!.text, /deny:destructive-rm/);
  assert.match(peerMsg!.text, /destructive rm outside worktree/);

  // Past 10m re-stall with no Claim -> silent-after-repoke escalation + Lead mail
  nowRef.current += 10 * 60_000 + 1_000;
  await harness.leadMail.sweepPeers();
  const nh = harness.factory.ledger.eventsFor("D-1").find((e) => e.event === "needs_human");
  assert.ok(nh && nh.event === "needs_human" && nh.reason === "silent-after-repoke");
  const mail = readLeadMailbox(join(projectStateDir(harness.stateDir, harness.slug), "mailbox.jsonl"));
  assert.ok(
    mail.queued.some((m) => m.from === "system" && m.task === "D-1") ||
      harness.sent.some((m) => m.id === "lead-1" && m.text.includes("D-1")),
  );
});

test("Rule C: Pause(user) flushes Meter, skips peer-handoff, projects Paused by Owner, clears on chat resume, and Hand back to Lead preserves worktree + dirty edits + live Peer", async (t) => {
  const nowRef = { current: Date.parse("2026-10-01T12:00:00.000Z") };
  const harness = makeHarness(t, { nowRef });
  harness.factory.setContract({ task: "P-1", workspace: harness.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir: harness.stateDir, workspace: harness.root, task: "P-1" });
  assert.ok(wt.ok);
  harness.factory.requestSpawn({ task: "P-1", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  // Create 1 commit ahead + 1 dirty uncommitted file in the Task worktree
  writeFileSync(join(wt.path, "committed.txt"), "v1\n");
  gitCommitChanges(wt.path, "peer commit");
  writeFileSync(join(wt.path, "dirty.txt"), "uncommitted owner edit\n");

  const peerSession = join(harness.dir, "peer-p1.jsonl");
  writeLines(peerSession, [piAssistant(1_000, 120_000, 500, 0.25)]);
  const peerCreatedAt = "2026-10-01T11:50:00.000Z";
  harness.agents.push({
    id: "peer-p1",
    provider: "pi/zai/glm-5.3",
    title: "Peer · P-1",
    status: "idle",
    model: "glm-5.3",
    labels: { seat: "agent", project: harness.slug, task: "P-1" },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: peerCreatedAt,
    updatedAt: "2026-10-01T12:00:00.000Z",
    cwd: wt.path,
    persistence: { nativeHandle: peerSession },
    lastUsage: { contextWindowUsedTokens: 121_500, contextWindowMaxTokens: 200_000 },
  });

  // Owner cancels turn -> Pause(user)
  await harness.leadMail.onLeadTurnEnded({ agentId: "peer-p1", outcome: { kind: "canceled" }, timeline: [] });
  const wdPaused = readPeerWatchdogState(harness.stateDir, harness.slug, "P-1");
  assert.equal(wdPaused?.pausedByOwner, true);
  assert.ok(wdPaused?.pausedAt);
  assert.equal(harness.sent.some((m) => m.id === "peer-p1"), false, "no auto-nudge or Andon prompt when paused by Owner");
  assert.equal(harness.factory.ledger.eventsFor("P-1").some((e) => e.event === "needs_human"), false);
  assert.equal(readProjectUsage(harness.stateDir, harness.slug)?.sessions["peer-p1"]?.startedAt, peerCreatedAt, "Meter flushed immediately preserving createdAt");

  // PeerHandoff must also skip auto-prompts while pausedByOwner is true
  const handoff = createPeerHandoffRuntime({
    factory: harness.factory,
    stateDir: harness.stateDir,
    daemon: () => harness.daemon,
    timeoutMs: 10_000,
    readTokens: () => ({ usedTokens: 121_500, maxTokens: 200_000 }),
    queueBlocked: () => {},
    wake: async () => {},
    log: () => {},
  });
  t.after(() => handoff.stop());
  const obs = await handoff.observeProject(harness.slug, harness.root, { agentId: "peer-p1", outcome: { kind: "completed" }, timeline: [] });
  assert.equal(obs.notifiedAgentIds.size, 0, "PeerHandoff skips auto-prompts while pausedByOwner");

  // Snapshot projects Paused by Owner on PanelPeerRow
  const snap = await harness.handlers.snapshot({ projectRoot: harness.root });
  assert.equal(snap.ok, true);
  if (snap.ok) {
    const row = snap.view.panel.seats?.peers.find((p) => p.task === "P-1");
    assert.ok(row);
    assert.equal(row!.pausedByOwner, true);
    assert.equal(row!.statusLabel, "paused by owner");
    assert.equal(row!.tone, "waiting");
    assert.equal(row!.canResume, true);
    assert.equal(row!.canHandBackToLead, true);
  }

  // Direct Paseo chat resume (non-history open) clears pausedByOwner; history open does NOT
  assert.equal(harness.leadMail.onPeerSessionOpen({ agentId: "peer-p1", purpose: "history" }), false);
  assert.equal(readPeerWatchdogState(harness.stateDir, harness.slug, "P-1")?.pausedByOwner, true);
  assert.equal(harness.leadMail.onPeerSessionOpen({ agentId: "peer-p1", purpose: "interactive", reason: "resume" }), true);
  assert.equal(readPeerWatchdogState(harness.stateDir, harness.slug, "P-1")?.pausedByOwner, false);

  // Pause again -> Resume via RPC
  await harness.leadMail.onLeadTurnEnded({ agentId: "peer-p1", outcome: { kind: "canceled" }, timeline: [] });
  assert.equal(readPeerWatchdogState(harness.stateDir, harness.slug, "P-1")?.pausedByOwner, true);
  const resumed = await harness.handlers.peerResume({ projectRoot: harness.root, task: "P-1", message: "Keep going" });
  assert.equal(resumed.ok, true);
  assert.equal(readPeerWatchdogState(harness.stateDir, harness.slug, "P-1")?.pausedByOwner, false);
  assert.ok(harness.sent.some((m) => m.id === "peer-p1" && m.text === "Keep going"));

  // Hand back to Lead: preserves Task worktree + dirty edits + live Peer, sets handedBackAt, notifies Lead mailbox
  const handBack = await harness.handlers.peerHandBack({ projectRoot: harness.root, task: "P-1", note: "Take over from here" });
  assert.equal(handBack.ok, true, handBack.ok ? "" : handBack.error);
  if (handBack.ok) {
    assert.equal(handBack.commitsAhead, 1);
    assert.ok(handBack.dirtyFiles.some((line) => line.includes("dirty.txt")));
  }
  assert.equal(readFileSync(join(wt.path, "dirty.txt"), "utf8"), "uncommitted owner edit\n", "uncommitted edits preserved");
  assert.equal(harness.agents.find((a) => a.id === "peer-p1")?.archivedAt, null, "live Peer kept alive");
  const wdHanded = readPeerWatchdogState(harness.stateDir, harness.slug, "P-1");
  assert.ok(wdHanded?.handedBackAt, "handedBackAt persisted to suppress further watchdog nudges");
  const leadPrompts = harness.sent.filter((m) => m.id === "lead-1");
  assert.ok(leadPrompts.some((m) => m.text.includes("dirty.txt") && /Commits ahead.*: 1/.test(m.text) && m.text.includes("Take over from here")));
});

test("Rules D & E: outcome === failed notifies Lead mailbox, while outside onAgentArchived flushes Meter and parks Peer as Closed · Revivable without Lead escalation", async (t) => {
  const nowRef = { current: Date.parse("2026-10-01T13:00:00.000Z") };
  const harness = makeHarness(t, { nowRef });
  harness.factory.setContract({ task: "F-1", workspace: harness.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir: harness.stateDir, workspace: harness.root, task: "F-1" });
  assert.ok(wt.ok);
  harness.factory.requestSpawn({ task: "F-1", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  const peerSession = join(harness.dir, "peer-f1.jsonl");
  writeLines(peerSession, [piAssistant(500, 1_000, 80, 0.05)]);
  harness.agents.push({
    id: "peer-f1",
    provider: "pi/zai/glm-5.3",
    title: "Peer · F-1",
    status: "error",
    model: "glm-5.3",
    labels: { seat: "agent", project: harness.slug, task: "F-1" },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-10-01T12:55:00.000Z",
    updatedAt: "2026-10-01T13:00:00.000Z",
    cwd: wt.path,
    persistence: { nativeHandle: peerSession },
    lastUsage: null,
  });

  // Rule D: outcome === "failed"
  await harness.leadMail.onLeadTurnEnded({
    agentId: "peer-f1",
    outcome: { kind: "failed", error: { message: "provider crash" } },
    turnId: "t-fail",
    timeline: [],
  });
  assert.equal(readPeerWatchdogState(harness.stateDir, harness.slug, "F-1")?.pausedByOwner, false);
  assert.equal(readProjectUsage(harness.stateDir, harness.slug)?.sessions["peer-f1"]?.totalTokens, 1_580);
  assert.ok(harness.sent.some((m) => m.id === "lead-1" && m.text.includes("turn failed on Task F-1") && m.text.includes("provider crash")));

  // Settle Lead's in-flight batch so Rule E's notice delivers immediately
  await harness.leadMail.onLeadTurnEnded({ agentId: "lead-1", outcome: { kind: "completed" }, timeline: [] });

  // Rule E: outside archive -> flushes Meter, writes peer-handoff & revivable-peer, stays Closed · Revivable without archived/vanished Lead escalation
  appendLineForTest(peerSession, piAssistant(200, 300, 20, 0.02));
  harness.agents.find((a) => a.id === "peer-f1")!.archivedAt = "2026-10-01T13:05:00.000Z";
  await harness.leadMail.onAgentArchived({ agentId: "peer-f1" });
  assert.equal(readPeerWatchdogState(harness.stateDir, harness.slug, "F-1")?.pausedByOwner, false);
  assert.equal(readProjectUsage(harness.stateDir, harness.slug)?.sessions["peer-f1"]?.totalTokens, 2_100);
  assert.equal(harness.sent.some((m) => m.id === "lead-1" && m.text.includes("archived/vanished")), false);
  const revivable = readRevivablePeer(harness.stateDir, harness.slug, "F-1");
  assert.ok(revivable);
  assert.equal(revivable.agentId, "peer-f1");
  assert.equal(revivable.wasRunningAtArchive, false);
  assert.ok(existsSync(join(projectStateDir(harness.stateDir, harness.slug), "peer-handoff-F-1.md")));
  const snapAfter = await harness.handlers.snapshot({ projectRoot: harness.root });
  assert.equal(snapAfter.ok, true);
  if (snapAfter.ok) {
    const peerRow = snapAfter.view.panel.seats?.peers.find((p) => p.task === "F-1");
    assert.ok(peerRow);
    assert.equal(peerRow.statusLabel, "Closed · Revivable");
    assert.equal(peerRow.revivable, true);
  }
});

test("panel fold: NEEDS_HUMAN_GLOSS handles stalled-life-signal and attempt-ceiling uses epoch attempt count", () => {
  const view = foldPanel({
    project: { slug: "p", root: "/tmp/p" },
    registered: true,
    folder: "/tmp/p",
    git: { gitRepo: true, hasCommits: true },
    tasks: [
      {
        task: "T-NH",
        workspace: "/tmp/p",
        description: null,
        status: "needs-human",
        accepted: false,
        acceptedBy: null,
        verdict: undefined,
        lane: null,
        costState: "none",
        costUsd: null,
        needsHumanReason: "stalled-life-signal",
        choke: { allowed: 0, denied: 0, blocked: 0 },
        attempts: [],
        lastSeq: 1,
      },
      {
        task: "T-EP2",
        workspace: "/tmp/p",
        description: null,
        status: "red",
        accepted: false,
        acceptedBy: null,
        verdict: "red",
        lane: null,
        costState: "none",
        costUsd: null,
        needsHumanReason: null,
        choke: { allowed: 0, denied: 0, blocked: 0 },
        attempts: [
          { n: 3, verdict: "red", open: false, exit: 1, note: "e2-1", sha: "s1", respawned: false, gateLog: null, report: null, claimedAt: null, verdictAt: null, watch: null, eye: null },
          { n: 4, verdict: "red", open: false, exit: 1, note: "e2-2", sha: "s2", respawned: false, gateLog: null, report: null, claimedAt: null, verdictAt: null, watch: null, eye: null },
        ],
        lastSeq: 2,
      },
    ],
    agents: [],
    supervisor: null,
    lead: null,
    missingPrerequisites: [],
    openDesign: null,
    rotationState: null,
    handoffRequestedAt: null,
    heldSupervisorMailCount: 0,
    supervisorCandidates: [],
    now: Date.now(),
  });
  const nhItem = view.needsYou.find((i) => i.key === "needs-human:T-NH");
  assert.ok(nhItem);
  assert.match(nhItem!.detail ?? "", /stalled with no timeline progress/i);
  assert.equal(view.needsYou.some((i) => i.key === "attempt-ceiling:T-EP2"), false, "2 attempts in epoch [3,4] must NOT trigger 3-attempt ceiling");
});

test("Rule A regression: 2m post-nudge escalation still fires when send(nudge) records a user_message timeline seq", async (t) => {
  const nowRef = { current: Date.parse("2026-10-01T14:00:00.000Z") };
  let harnessRef: ReturnType<typeof makeHarness>;
  const harness = makeHarness(t, {
    nowRef,
    onStop: async (agentId) => {
      await harnessRef.leadMail.onLeadTurnEnded({ agentId, outcome: { kind: "canceled" }, timeline: [] });
    },
  });
  harnessRef = harness;

  const contract = harness.factory.setContract({ task: "W-NUDGE-SEQ", workspace: harness.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir: harness.stateDir, workspace: harness.root, task: "W-NUDGE-SEQ" });
  assert.ok(wt.ok);
  harness.factory.requestSpawn({ task: "W-NUDGE-SEQ", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  harness.agents.push({
    id: "peer-nudge-seq",
    provider: "pi/zai/glm-5.3",
    title: "Peer · W-NUDGE-SEQ",
    status: "running",
    model: "glm-5.3",
    labels: { seat: "agent", project: harness.slug, task: "W-NUDGE-SEQ" },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-10-01T14:00:00.000Z",
    updatedAt: "2026-10-01T14:00:00.000Z",
    cwd: wt.path,
    lastUsage: null,
  });

  // Override ref().send() to mimic a real Paseo daemon appending a user_message entry to timeline
  let seq = 10;
  const entries: Array<{ seqEnd: number; item: { type: string; text?: string } }> = [{ seqEnd: seq, item: { type: "assistant_message", text: "starting" } }];
  const baseAgentsRef = harness.daemon.agents.ref;
  harness.daemon.agents.ref = (id: string) => {
    const inner = baseAgentsRef(id);
    return {
      ...inner,
      send: async (text: string) => {
        await inner.send(text);
        if (id === "peer-nudge-seq") {
          seq += 1;
          entries.push({ seqEnd: seq, item: { type: "user_message", text } });
        }
      },
      timeline: {
        refetch: async () => ({ entries: [...entries] }),
      },
    };
  };

  // Seed lastTimelineSeq=10
  await harness.leadMail.sweepPeers();
  assert.equal(readPeerWatchdogState(harness.stateDir, harness.slug, "W-NUDGE-SEQ")?.lastTimelineSeq, 10);

  // 1st stall at +15m -> stop + nudge (which appends user_message at seqEnd=11)
  nowRef.current += 15 * 60_000;
  await harness.leadMail.sweepPeers();
  assert.equal(readPeerWatchdogState(harness.stateDir, harness.slug, "W-NUDGE-SEQ")?.nudgeCount, 1);

  // Peer resumes running on the nudge turn, but produces zero assistant/tool progress
  harness.agents.find((a) => a.id === "peer-nudge-seq")!.status = "running";
  nowRef.current += 5_000;
  await harness.leadMail.sweepPeers();

  // >2m post-nudge with NO assistant/tool progress -> must escalate to needs_human(stalled-life-signal)
  nowRef.current += 2 * 60_000 + 1_000;
  await harness.leadMail.sweepPeers();
  const nh = harness.factory.ledger.eventsFor("W-NUDGE-SEQ").find((e) => e.event === "needs_human");
  assert.ok(nh && nh.event === "needs_human", "must escalate after 2m post-nudge silence even when send() appended a user_message timeline entry");
  assert.equal(nh.reason, "stalled-life-signal");
  assert.deepEqual(nh.evidence, { contract: contract.seq });
});

test("suppressPeerFailureMail skips Lead failure mail while still flushing Meter", async (t) => {
  const nowRef = { current: Date.parse("2026-10-01T13:30:00.000Z") };
  const harness = makeHarness(t, { nowRef });
  harness.factory.setContract({ task: "F-QUOTA", workspace: harness.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir: harness.stateDir, workspace: harness.root, task: "F-QUOTA" });
  assert.ok(wt.ok);
  harness.factory.requestSpawn({ task: "F-QUOTA", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  const peerSession = join(harness.dir, "peer-fq.jsonl");
  writeLines(peerSession, [piAssistant(400, 800, 50, 0.04)]);
  harness.agents.push({
    id: "peer-fq",
    provider: "pi/zai/glm-5.3",
    title: "Peer · F-QUOTA",
    status: "error",
    model: "glm-5.3",
    labels: { seat: "agent", project: harness.slug, task: "F-QUOTA" },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-10-01T13:25:00.000Z",
    updatedAt: "2026-10-01T13:30:00.000Z",
    cwd: wt.path,
    persistence: { nativeHandle: peerSession },
    lastUsage: null,
  });

  await harness.leadMail.onLeadTurnEnded({
    agentId: "peer-fq",
    outcome: { kind: "failed", error: { message: "Your workspace is out of credits.", code: "usageLimitExceeded" } },
    turnId: "t-fq",
    timeline: [],
    suppressPeerFailureMail: true,
  });
  assert.equal(readProjectUsage(harness.stateDir, harness.slug)?.sessions["peer-fq"]?.totalTokens, 1_250);
  assert.equal(harness.sent.some((m) => m.id === "lead-1" && m.text.includes("turn failed on Task F-QUOTA")), false);
});

function appendLineForTest(path: string, line: unknown): void {
  writeFileSync(path, `${JSON.stringify(line)}\n`, { flag: "a" });
}
