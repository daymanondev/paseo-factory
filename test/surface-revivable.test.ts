import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import { saveLaneProfile } from "../plugin/server/core/lanes.ts";
import { enqueueLeadMail } from "../plugin/server/core/mailbox.ts";
import { productMailboxPath, writeProductRegistration } from "../plugin/server/core/products.ts";
import { ensureProjectRegistered, projectStateDir, resolveProject, writeProjectRegistration } from "../plugin/server/core/project.ts";
import {
  beginInFlightRevive,
  endInFlightRevive,
  readRevivablePeer,
  readRevivableSeat,
  writeLeadAutoReviveGuard,
  writeRevivablePeer,
  writeRevivableSeat,
  type ReviveDaemonBridge,
  type RevivableSeatRecord,
} from "../plugin/server/core/revivable-seats.ts";
import { prepareTaskWorktree } from "../plugin/server/core/workspace.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { foldPanel, type PanelInput } from "../plugin/server/panel.ts";
import { createPeerWatchdog } from "../plugin/server/peer-watchdog.ts";
import { buildProductSummaryView } from "../plugin/server/product-service.ts";
import { createFactoryRegistry } from "../plugin/server/projects.ts";
import { createSurfaceHandlers, type SurfaceAgentSnapshot, type SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { disposeDir, gitCommitAll, makeTempDir, writeLanes } from "./helpers.ts";

function makeRecord(overrides: Partial<RevivableSeatRecord>): RevivableSeatRecord {
  return {
    version: 1,
    seatKind: "lead",
    agentId: "archived-agent-1",
    projectSlug: "proj",
    provider: "pi/zai/glm-5.3",
    providerFamily: "pi",
    model: "glm-5.3",
    thinkingOptionId: null,
    lane: "pi/zai/glm-5.3",
    cwd: "/tmp/repo",
    workspaceId: null,
    title: "Seat",
    labels: { seat: "lead", project: "proj" },
    persistence: { provider: "pi", sessionId: "sess-1" },
    wasRunningAtArchive: false,
    archivedAt: "2026-12-16T00:00:00.000Z",
    reason: "outside-archive",
    ...overrides,
  };
}

function makeBasePanelInput(overrides: Partial<PanelInput> = {}): PanelInput {
  return {
    project: { slug: "proj", root: "/tmp/repo", name: "proj" },
    registered: true,
    folder: "/tmp/repo",
    git: { gitRepo: true, hasCommits: true },
    tasks: [],
    agents: [],
    supervisor: null,
    lead: null,
    missingPrerequisites: [],
    openDesign: null,
    rotationState: null,
    handoffRequestedAt: null,
    heldSupervisorMailCount: 0,
    supervisorCandidates: [],
    now: Date.parse("2026-12-16T00:00:00.000Z"),
    ...overrides,
  };
}

function setupRepo(t: TestContext, prefix: string, name: string) {
  const dir = makeTempDir(prefix);
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const home = join(dir, "home");
  const userHome = join(dir, "user-home");
  const root = join(dir, name);
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "init\n");
  gitCommitAll(root);
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);
  ensureProjectRegistered(stateDir, { slug: resolved.slug, root });
  writeLanes(stateDir, {
    supervisor: "pi/zai/glm-5.3",
    lead: "pi/zai/glm-5.3",
    worker: "pi/zai/glm-5.3",
    watch: "pi/zai/glm-5.3",
    freshEyes: "pi/zai/glm-5.3",
  });
  return { dir, stateDir, home, userHome, root, slug: resolved.slug };
}

function makeSurfaceHarness(
  t: TestContext,
  options: {
    reviveBridge?: ReviveDaemonBridge;
    withLeadMail?: boolean;
    withHandoff?: boolean;
  } = {},
) {
  const env = setupRepo(t, "surface-revivable-", "repo-a");
  const factory = createFactory({ stateDir: env.stateDir });
  const registry = createFactoryRegistry({ stateDir: env.stateDir, root: factory });
  t.after(() => registry.stop());
  const agents: SurfaceAgentSnapshot[] = [];
  const sent: Array<{ id: string; text: string }> = [];
  const created: Array<{ id: string; provider: string; labels: Record<string, string>; cwd: string }> = [];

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
        const id = `created-${created.length + 1}`;
        created.push({ id, provider: opts.config.provider, labels: opts.labels, cwd: opts.cwd });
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
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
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
          const archivedAt = "2026-12-16T01:00:00.000Z";
          if (found) found.archivedAt = archivedAt;
          return { archivedAt };
        },
        update: async (patch) => {
          const found = agents.find((a) => a.id === id);
          if (found && patch.labels) found.labels = { ...found.labels, ...patch.labels };
        },
        timeline: { refetch: async () => ({ entries: [] }) },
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
            : [{ id: "zai/glm-5.3", label: "GLM 5.3" }],
      }),
    },
  };

  let leadMail: ReturnType<typeof createLeadMailRuntime> | undefined;
  let handlers!: ReturnType<typeof createSurfaceHandlers>;

  const watchdog = createPeerWatchdog({
    stateDir: env.stateDir,
    home: env.home,
    factory,
    registry,
    daemon: () => daemon,
    ...(options.reviveBridge !== undefined ? { reviveBridge: options.reviveBridge } : {}),
    stopAgent: async () => ({ ok: true as const, output: "" }),
    queueLeadMail: (s, mail) => {
      enqueueLeadMail(join(projectStateDir(env.stateDir, s), "mailbox.jsonl"), mail);
    },
    onLog: () => {},
  });

  if (options.withLeadMail) {
    leadMail = createLeadMailRuntime({
      factory,
      registry,
      stateDir: env.stateDir,
      home: env.home,
      daemon: () => daemon,
      ...(options.reviveBridge !== undefined ? { reviveBridge: options.reviveBridge } : {}),
      stopAgent: async () => ({ ok: true as const, output: "" }),
      ensureLead: async ({ projectRoot }) => handlers.leadEnsure({ projectRoot }),
      retireLead: async ({ projectRoot }) => handlers.leadRotate({ projectRoot }),
      onLog: () => {},
    });
    t.after(() => leadMail?.stop());
  }

  handlers = createSurfaceHandlers({
    factory,
    registry,
    stateDir: env.stateDir,
    home: env.home,
    userHome: env.userHome,
    daemon,
    ...(options.reviveBridge !== undefined ? { reviveBridge: options.reviveBridge } : {}),
    stopAgent: async () => ({ ok: true as const, output: "" }),
    peerWatchdog: () => watchdog,
    ...(leadMail !== undefined
      ? {
          enqueueLeadMail: (s, mail) => leadMail.enqueueLeadMail(s, mail),
          pumpProjectLead: (s) => leadMail.pumpProjectLead(s),
          pumpSupervisorMailbox: (s) => leadMail.pumpProjectSupervisor(s),
          pumpProductSupervisorMailbox: (p) => leadMail.pumpProductSupervisor(p),
          rotateProjectMailbox: (s) => leadMail.rotateProjectMailbox(s),
          rotateProductSupervisorMailbox: (p) => leadMail.rotateProductSupervisorMailbox(p),
          resetProjectMailbox: (s) => leadMail.resetProjectMailbox(s),
          markPluginArchive: ({ agentId }) => leadMail.markPluginArchive(agentId),
          clearPluginArchive: ({ agentId }) => leadMail.clearPluginArchive(agentId),
          reopenSeat: (input) => leadMail.reopenSeat(input),
          reopenOrReviveLeadIfNeeded: async (s) => {
            const res = await leadMail.reopenOrReviveLeadIfNeeded(s);
            return res?.ok ? res : undefined;
          },
        }
      : {}),
    ...(options.withHandoff
      ? {
          handoff: async () => ({ ok: true as const, progress: null }),
        }
      : {}),
    onLog: () => {},
  });

  return { ...env, factory, registry, agents, sent, created, daemon, watchdog, leadMail, handlers };
}

test("foldPanel: Closed · Revivable seats, synthesized PanelPeerRow, and Needs you Supervisor closed · N reports waiting", () => {
  // 1. Revivable supervisor & lead with 0 waiting reports -> no Needs you item, summary reflects revivable
  const revSup = makeRecord({ seatKind: "supervisor", agentId: "sup-arch" });
  const revLead = makeRecord({ seatKind: "lead", agentId: "lead-arch" });
  const revPeer = makeRecord({
    seatKind: "peer",
    agentId: "peer-arch",
    task: "T-1",
    wasRunningAtArchive: true,
    model: "glm-5.3",
    thinkingOptionId: "high",
  });

  const panelNoMail = foldPanel(
    makeBasePanelInput({
      tasks: [
        {
          task: "T-1",
          workspace: "/tmp/repo",
          description: null,
          status: "running",
          accepted: false,
          acceptedBy: null,
          verdict: undefined,
          lane: null,
          costState: "none",
          costUsd: null,
          needsHumanReason: null,
          choke: { allowed: 0, denied: 0, blocked: 0 },
          attempts: [],
          lastSeq: 1,
        },
      ],
      handovers: ["lead"],
      heldSupervisorMailCount: 0,
      revivableSeats: { supervisor: revSup, lead: revLead },
      revivablePeers: { "T-1": revPeer },
    }),
  );

  assert.equal(panelNoMail.needsYou.length, 0, "no Needs you item when heldSupervisorMailCount === 0");
  assert.match(panelNoMail.summary, /Supervisor closed \(revivable\)/);
  assert.match(panelNoMail.summary, /Lead closed \(revivable\)/);
  assert.equal(panelNoMail.seats?.supervisor.statusLabel, "Closed · Revivable");
  assert.equal(panelNoMail.seats?.supervisor.tone, "waiting");
  assert.equal(panelNoMail.seats?.supervisor.revivable, true);
  assert.equal(panelNoMail.seats?.supervisor.revivableAgentId, "sup-arch");
  assert.deepEqual(panelNoMail.seats?.supervisor.allowedActions, ["reopen"]);
  assert.equal(panelNoMail.seats?.lead.statusLabel, "Closed · Revivable");
  assert.equal(panelNoMail.seats?.lead.revivable, true);
  assert.deepEqual(panelNoMail.seats?.lead.allowedActions, ["view-handover", "reopen"]);

  const peerRow = panelNoMail.seats?.peers.find((p) => p.task === "T-1");
  assert.ok(peerRow);
  assert.equal(peerRow.statusLabel, "Closed · Revivable");
  assert.equal(peerRow.tone, "waiting");
  assert.equal(peerRow.revivable, true);
  assert.equal(peerRow.canReopen, true);
  assert.equal(peerRow.canHandBackToLead, true);
  assert.equal(peerRow.wasRunningAtArchive, true);
  assert.equal(peerRow.agentId, "peer-arch");

  // 2. heldSupervisorMailCount > 0 with revivable supervisor -> "Supervisor closed · N reports waiting" + reopen-seat
  const panelWithMail = foldPanel(
    makeBasePanelInput({
      heldSupervisorMailCount: 2,
      revivableSeats: { supervisor: revSup, lead: null },
    }),
  );
  const supItem = panelWithMail.needsYou.find((i) => i.kind === "no-supervisor");
  assert.ok(supItem);
  assert.equal(supItem.title, "Supervisor closed · 2 reports waiting");
  assert.deepEqual(supItem.action, { kind: "reopen-seat", seat: "supervisor", label: "Reopen Supervisor" });

  // 3. heldSupervisorMailCount > 0 when NON-revivable -> preserves "No Supervisor · N reports waiting" + start-supervisor
  const panelVacant = foldPanel(
    makeBasePanelInput({
      heldSupervisorMailCount: 1,
      revivableSeats: { supervisor: null, lead: null },
    }),
  );
  const vacantItem = panelVacant.needsYou.find((i) => i.kind === "no-supervisor");
  assert.ok(vacantItem);
  assert.equal(vacantItem.title, "No Supervisor · 1 report waiting");
  assert.deepEqual(vacantItem.action, { kind: "start-supervisor", label: "Start Supervisor" });
});

test("snapshot, overview, and buildProductSummaryView synthesize Closed · Revivable when daemon excludes archived agents", async (t) => {
  const h = makeSurfaceHarness(t);
  const secondaryDir = setupRepo(t, "surface-rev-b-", "repo-b");
  writeLanes(secondaryDir.stateDir, {
    supervisor: "pi/zai/glm-5.3",
    lead: "pi/zai/glm-5.3",
    worker: "pi/zai/glm-5.3",
    watch: "pi/zai/glm-5.3",
    freshEyes: "pi/zai/glm-5.3",
  });
  // Register repo-b inside h.stateDir so one stateDir owns the Product
  const bRoot = join(h.dir, "repo-b");
  mkdirSync(bRoot, { recursive: true });
  writeFileSync(join(bRoot, "README.md"), "b\n");
  gitCommitAll(bRoot);
  const bResolved = resolveProject(bRoot);
  assert.ok(bResolved.ok);
  ensureProjectRegistered(h.stateDir, { slug: bResolved.slug, root: bRoot });

  writeProductRegistration(h.stateDir, {
    schemaVersion: 1,
    slug: "prod-alpha",
    name: "Product Alpha",
    primaryProject: h.slug,
    members: [
      { slug: h.slug, role: "api", dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
      { slug: bResolved.slug, role: "web", dependsOn: [h.slug], contractPaths: [], contractPolicy: "read-only" },
    ],
    topologyRevision: 1,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  });

  // All agents in daemon are archived -> list({ includeArchived: false }) returns []
  writeRevivableSeat(h.stateDir, makeRecord({ seatKind: "product-supervisor", productSlug: "prod-alpha", projectSlug: h.slug, agentId: "psup-1" }));
  writeRevivableSeat(h.stateDir, makeRecord({ seatKind: "lead", projectSlug: bResolved.slug, agentId: "lead-b-1" }));
  writeRevivablePeer(h.stateDir, makeRecord({ seatKind: "peer", projectSlug: h.slug, task: "T-SNAP", agentId: "peer-snap-1", wasRunningAtArchive: false }));
  const pf = h.registry.factoryForProject(h.slug);
  pf.setContract({ task: "T-SNAP", workspace: h.root, gate: "true", artifact: "README.md" });

  // Held report in product supervisor mailbox
  enqueueLeadMail(productMailboxPath(h.stateDir, "prod-alpha"), {
    to: "supervisor",
    from: "lead",
    fromProject: h.slug,
    kind: "report",
    text: "Wave 1 complete",
  });

  // Snapshot on primary project
  const snap = await h.handlers.snapshot({ projectRoot: h.root });
  assert.equal(snap.ok, true);
  if (snap.ok) {
    assert.equal(snap.view.panel.seats?.supervisor.statusLabel, "Closed · Revivable");
    assert.equal(snap.view.panel.seats?.supervisor.revivable, true);
    assert.equal(snap.view.panel.needsYou[0]?.title, "Supervisor closed · 1 report waiting");
    const peerRow = snap.view.panel.seats?.peers.find((p) => p.task === "T-SNAP");
    assert.ok(peerRow);
    assert.equal(peerRow.statusLabel, "Closed · Revivable");
    assert.equal(peerRow.revivable, true);
  }

  // Overview + buildProductSummaryView
  const ov = await h.handlers.overview({});
  assert.equal(ov.ok, true);
  if (ov.ok) {
    const prod = ov.products?.find((p) => p.slug === "prod-alpha");
    assert.ok(prod);
    assert.equal(prod.supervisor.statusLabel, "Closed · Revivable");
    assert.equal(prod.supervisor.revivable, true);
    const memberB = prod.members.find((m) => m.slug === bResolved.slug);
    assert.equal(memberB?.lead?.statusLabel, "Closed · Revivable");
    assert.equal(memberB?.lead?.revivable, true);

    const projA = ov.projects.find((p) => p.slug === h.slug);
    assert.ok(projA);
    assert.equal(projA.supervisor.statusLabel, "Closed · Revivable");
    assert.equal(projA.supervisor.revivable, true);
    assert.equal(projA.peers.find((p) => p.task === "T-SNAP")?.revivable, true);
  }

  const prodSummary = buildProductSummaryView(
    h.stateDir,
    {
      schemaVersion: 1,
      slug: "prod-alpha",
      name: "Product Alpha",
      primaryProject: h.slug,
      members: [
        { slug: h.slug, role: "api", dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
        { slug: bResolved.slug, role: "web", dependsOn: [h.slug], contractPaths: [], contractPolicy: "read-only" },
      ],
      topologyRevision: 1,
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    },
    [],
  );
  assert.equal(prodSummary.supervisor.statusLabel, "Closed · Revivable");
  assert.equal(prodSummary.supervisor.revivable, true);
  assert.equal(prodSummary.members[1]?.lead?.revivable, true);
});

test("factory.seat.reopen, factory.lead.ensure revivable check, and supervisorSessionOpenedUnlocked revive lock guard", async (t) => {
  const resumedIds: string[] = [];
  let hRef: ReturnType<typeof makeSurfaceHarness>;
  const h = makeSurfaceHarness(t, {
    withLeadMail: true,
    reviveBridge: {
      resumeAgent: async ({ handle }) => {
        resumedIds.push(handle?.sessionId ?? "");
        const id =
          handle?.sessionId === "sess-sup"
            ? "sup-revived"
            : handle?.sessionId === "sess-psup"
              ? "psup-revived"
              : "lead-revived";
        const seat = handle?.sessionId === "sess-lead" ? "lead" : "supervisor";
        const labels = { seat, project: hRef.slug, ...(handle?.sessionId === "sess-psup" ? { product: "prod-reopen" } : {}) };
        hRef.agents.push({
          id,
          provider: "pi/zai/glm-5.3",
          title: seat === "lead" ? "Lead" : "Supervisor",
          status: "idle",
          model: "zai/glm-5.3",
          labels,
          archivedAt: null,
          requiresAttention: false,
          attentionReason: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
          cwd: hRef.root,
          persistence: { provider: "pi", sessionId: handle?.sessionId ?? "sess" },
        });
        return {
          ok: true,
          agent: {
            id,
            provider: "pi/zai/glm-5.3",
            model: "zai/glm-5.3",
            status: "idle",
            title: seat === "lead" ? "Lead" : "Supervisor",
            cwd: hRef.root,
            workspaceId: null,
            labels,
            archivedAt: null,
            persistence: { provider: "pi", sessionId: handle?.sessionId ?? "sess" },
          },
        };
      },
    },
  });
  hRef = h;

  // 1. factory.lead.ensure checks revivable-lead.json BEFORE daemon.agents.create
  writeRevivableSeat(
    h.stateDir,
    makeRecord({
      seatKind: "lead",
      projectSlug: h.slug,
      agentId: "lead-old",
      cwd: h.root,
      persistence: { provider: "pi", sessionId: "sess-lead" },
    }),
  );
  const ensureRes = await h.handlers.leadEnsure({ projectRoot: h.root });
  assert.equal(ensureRes.ok, true);
  if (ensureRes.ok) {
    assert.equal(ensureRes.agentId, "lead-revived");
    assert.equal(ensureRes.created, false);
  }
  assert.equal(h.created.length, 0, "daemon.agents.create skipped when revivable-lead.json revived");
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined);

  // 2. factory.seat.reopen on standalone Supervisor
  writeRevivableSeat(
    h.stateDir,
    makeRecord({
      seatKind: "supervisor",
      projectSlug: h.slug,
      agentId: "sup-old",
      cwd: h.root,
      labels: { seat: "supervisor", project: h.slug },
      persistence: { provider: "pi", sessionId: "sess-sup" },
    }),
  );
  const reopenSup = await h.handlers.seatReopen({ projectRoot: h.root, seat: "supervisor" });
  assert.equal(reopenSup.ok, true, reopenSup.ok ? "" : reopenSup.error);
  if (reopenSup.ok) {
    assert.equal(reopenSup.seat, "supervisor");
    assert.equal(reopenSup.agentId, "sup-revived");
    assert.equal(reopenSup.revived, true);
  }
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), undefined);

  // 3. supervisorSessionOpenedUnlocked skips duplicate Turn-1 kickoff while isReviveInFlight is active
  h.agents.push({
    id: "sup-inflight",
    provider: "pi/zai/glm-5.3",
    title: "Supervisor (Factory)",
    status: "idle",
    model: "zai/glm-5.3",
    labels: { seat: "supervisor", project: h.slug },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
    cwd: h.root,
  });
  // Clear current supervisor binding so supervisorSessionOpenedUnlocked would normally adopt/kickoff
  writeProjectRegistration(h.stateDir, h.slug, { root: h.root, supervisor: null });
  const sentBeforeLock = h.sent.length;
  const lockToken = beginInFlightRevive({
    stateDir: h.stateDir,
    seat: "supervisor",
    projectSlug: h.slug,
    agentId: "sup-inflight",
  });
  try {
    await h.handlers.supervisorSessionOpened({ agentId: "sup-inflight", cwd: h.root });
  } finally {
    endInFlightRevive(lockToken);
  }
  assert.equal(h.sent.length, sentBeforeLock, "supervisorSessionOpenedUnlocked skipped duplicate Turn-1 kickoff while revive in flight");

  // 4. factory.seat.reopen on Product Supervisor (with product param; archive live standalone sup first)
  for (const a of h.agents) {
    if (a.labels?.seat === "supervisor") a.archivedAt = "2026-12-16T00:10:00.000Z";
  }
  writeProductRegistration(h.stateDir, {
    schemaVersion: 1,
    slug: "prod-reopen",
    name: "Prod Reopen",
    primaryProject: h.slug,
    members: [{ slug: h.slug, role: "api", dependsOn: [], contractPaths: [], contractPolicy: "read-only" }],
    topologyRevision: 1,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  });
  writeRevivableSeat(
    h.stateDir,
    makeRecord({
      seatKind: "product-supervisor",
      productSlug: "prod-reopen",
      projectSlug: h.slug,
      agentId: "psup-old",
      cwd: h.root,
      labels: { seat: "supervisor", project: h.slug, product: "prod-reopen" },
      persistence: { provider: "pi", sessionId: "sess-psup" },
    }),
  );
  const reopenProdSup = await h.handlers.seatReopen({ product: "prod-reopen", seat: "supervisor" });
  assert.equal(reopenProdSup.ok, true, reopenProdSup.ok ? "" : reopenProdSup.error);
  if (reopenProdSup.ok) {
    assert.equal(reopenProdSup.agentId, "psup-revived");
    assert.equal(reopenProdSup.revived, true);
  }
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "product-supervisor", productSlug: "prod-reopen" }), undefined);
});

test("factory.peer.resume (reopened: true) and factory.peer.hand_back on Closed · Revivable Peer", async (t) => {
  let hRef: ReturnType<typeof makeSurfaceHarness>;
  const h = makeSurfaceHarness(t, {
    reviveBridge: {
      resumeAgent: async ({ handle, overrides }) => {
        const snap: SurfaceAgentSnapshot = {
          id: "peer-resumed-1",
          provider: "pi/zai/glm-5.3",
          title: "Peer · T-PR",
          status: "idle",
          model: "zai/glm-5.3",
          labels: { seat: "agent", project: hRef.slug, task: "T-PR" },
          archivedAt: null,
          requiresAttention: false,
          attentionReason: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
          cwd: String(overrides?.cwd ?? hRef.root),
          persistence: { provider: "pi", sessionId: handle?.sessionId ?? "sess-pr" },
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
            persistence: { provider: "pi", sessionId: handle?.sessionId ?? "sess-pr" },
          },
        };
      },
    },
  });
  hRef = h;

  const pf = h.registry.factoryForProject(h.slug);
  pf.setContract({ task: "T-PR", workspace: h.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir: h.stateDir, workspace: h.root, task: "T-PR" });
  assert.ok(wt.ok);
  pf.requestSpawn({ task: "T-PR", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  writeRevivablePeer(
    h.stateDir,
    makeRecord({
      seatKind: "peer",
      projectSlug: h.slug,
      task: "T-PR",
      agentId: "peer-archived-1",
      cwd: wt.path,
      wasRunningAtArchive: true,
      labels: { seat: "agent", project: h.slug, task: "T-PR" },
      persistence: { provider: "pi", sessionId: "sess-pr" },
    }),
  );

  const resumed = await h.handlers.peerResume({ projectRoot: h.root, task: "T-PR" });
  assert.equal(resumed.ok, true, resumed.ok ? "" : resumed.error);
  if (resumed.ok) {
    assert.equal(resumed.agentId, "peer-resumed-1");
    assert.equal(resumed.reopened, true);
    assert.equal(resumed.fallbackReplaced, false);
  }
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-PR"), undefined);
  assert.ok(h.sent.some((m) => m.id === "peer-resumed-1" && m.text.includes("[Session reopened after UI close]")));

  // Hand back when archived
  pf.setContract({ task: "T-HB", workspace: h.root, gate: "true", artifact: "README.md" });
  const wt2 = prepareTaskWorktree({ stateDir: h.stateDir, workspace: h.root, task: "T-HB" });
  assert.ok(wt2.ok);
  writeFileSync(join(projectStateDir(h.stateDir, h.slug), "peer-handoff-T-HB.md"), "Prior peer notes\n");
  writeRevivablePeer(
    h.stateDir,
    makeRecord({
      seatKind: "peer",
      projectSlug: h.slug,
      task: "T-HB",
      agentId: "peer-hb-arch",
      cwd: wt2.path,
      labels: { seat: "agent", project: h.slug, task: "T-HB" },
    }),
  );
  const hb = await h.handlers.peerHandBack({ projectRoot: h.root, task: "T-HB" });
  assert.equal(hb.ok, true, hb.ok ? "" : hb.error);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-HB"), undefined);
  assert.equal(existsSync(join(projectStateDir(h.stateDir, h.slug), "peer-handoff-T-HB.md")), true);
});

test("revivable records purge on handoff, rotate, reset, adopt, and cross-provider lane switch", async (t) => {
  const h = makeSurfaceHarness(t, { withHandoff: true, withLeadMail: true });

  const seedAll = () => {
    writeRevivableSeat(h.stateDir, makeRecord({ seatKind: "supervisor", projectSlug: h.slug, agentId: "s-1" }));
    writeRevivableSeat(h.stateDir, makeRecord({ seatKind: "lead", projectSlug: h.slug, agentId: "l-1" }));
    writeLeadAutoReviveGuard(h.stateDir, h.slug, {
      version: 1,
      countSinceCompletedTurn: 1,
      lastAutoRevivedAt: "2026-12-16T00:00:00.000Z",
      lastRevivedAgentId: "l-1",
      lastCompletedTurnAt: null,
    });
    writeRevivablePeer(h.stateDir, makeRecord({ seatKind: "peer", projectSlug: h.slug, task: "T-P", agentId: "p-1" }));
  };

  // 1. handoff start / replaceNow
  seedAll();
  await h.handlers.handoff({ projectRoot: h.root, seat: "lead" }, "start");
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined);
  await h.handlers.handoff({ projectRoot: h.root, seat: "supervisor" }, "replaceNow");
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), undefined);
  await h.handlers.handoff({ projectRoot: h.root, seat: "peer:T-P" }, "replaceNow");
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-P"), undefined);

  // 2. rotate (projectRotate / Rotate seats, and leadRotate with live Lead)
  seedAll();
  const rotRes = await h.handlers.projectRotate({ projectRoot: h.root });
  assert.equal(rotRes.ok, true, rotRes.ok ? "" : rotRes.error);
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined);
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), undefined);

  seedAll();
  h.agents.push({
    id: "lead-live-rot",
    provider: "pi/zai/glm-5.3",
    title: "Lead",
    status: "idle",
    model: "zai/glm-5.3",
    labels: { seat: "lead", project: h.slug },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
    cwd: h.root,
  });
  writeProjectRegistration(h.stateDir, h.slug, { root: h.root, lead: "lead-live-rot" });
  const lrRes = await h.handlers.leadRotate({ projectRoot: h.root });
  assert.equal(lrRes.ok, true, lrRes.ok ? "" : lrRes.error);
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined);

  // 3. projectReset
  seedAll();
  await h.handlers.projectReset({ projectRoot: h.root });
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined);
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), undefined);
  assert.equal(readRevivablePeer(h.stateDir, h.slug, "T-P"), undefined);

  // 4. supervisorAdopt
  seedAll();
  h.agents.push({
    id: "cand-sup",
    provider: "pi/zai/glm-5.3",
    title: "Supervisor (Factory)",
    status: "idle",
    model: "zai/glm-5.3",
    labels: {},
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
    cwd: h.root,
  });
  const adoptRes = await h.handlers.supervisorAdopt({ projectRoot: h.root, agentId: "cand-sup" });
  assert.equal(adoptRes.ok, true, adoptRes.ok ? "" : adoptRes.error);
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), undefined);

  // 5. cross-provider lane switch (lanesSet, lanesSetBatch, profilesApply)
  seedAll();
  await h.handlers.lanesSet({ projectRoot: h.root, lane: "lead", value: "claude/sonnet" });
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined);
  assert.ok(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), "untouched seat stays revivable");

  await h.handlers.lanesSetBatch({ projectRoot: h.root, lanes: { supervisor: "claude/sonnet" } });
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), undefined);

  // Profile cross-provider switch
  saveLaneProfile(h.stateDir, {
    name: "Pi Base",
    lanes: {
      supervisor: "pi/zai/glm-5.3",
      lead: "pi/zai/glm-5.3",
      worker: "pi/zai/glm-5.3",
      watch: "pi/zai/glm-5.3",
      freshEyes: "pi/zai/glm-5.3",
    },
  });
  seedAll();
  const profile = saveLaneProfile(h.stateDir, {
    name: "Claude Seats",
    lanes: {
      supervisor: "claude/sonnet",
      lead: "claude/sonnet",
      worker: "pi/zai/glm-5.3",
      watch: "pi/zai/glm-5.3",
      freshEyes: "pi/zai/glm-5.3",
    },
  });
  await h.handlers.profilesApply({ projectRoot: h.root, profileId: profile.id });
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined);
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), undefined);
});
