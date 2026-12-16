import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import { saveLanes } from "../plugin/server/core/lanes.ts";
import { enqueueLeadMail, readLeadMailbox } from "../plugin/server/core/mailbox.ts";
import {
  productHandoffPath,
  productMailboxPath,
  readProductRegistration,
  writeProductRegistration,
} from "../plugin/server/core/products.ts";
import {
  ensureProjectRegistered,
  projectStateDir,
  readProjectRegistration,
  resolveProject,
  writeProjectRegistration,
} from "../plugin/server/core/project.ts";
import {
  beginInFlightRevive,
  endInFlightRevive,
  readLeadAutoReviveGuard,
  readRevivableSeat,
  writeRevivablePeer,
  writeRevivableSeat,
  type RevivableFetchedAgent,
  type ReviveDaemonBridge,
} from "../plugin/server/core/revivable-seats.ts";
import { readProjectUsage } from "../plugin/server/core/usage-status.ts";
import { parseHandoffFile } from "../plugin/server/handoff-text.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { extractAndAbsorbSupervisors } from "../plugin/server/product-handoff.ts";
import { injectSessionEnv } from "../plugin/server/roles.ts";
import { createSurfaceHandlers, type SurfaceAgentSnapshot, type SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { createUsageRuntime } from "../plugin/server/usage-rollup.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

interface FakeSeatAgent {
  id: string;
  provider?: string;
  model?: string | null;
  thinkingOptionId?: string | null;
  status?: string;
  title?: string | null;
  cwd?: string;
  workspaceId?: string | null;
  labels?: Record<string, string>;
  archivedAt?: string | null;
  persistence?: {
    provider: string;
    sessionId: string;
    nativeHandle?: string;
  } | null;
  lastUserMessageAt?: string | null;
  lastUsage?: { contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null;
}

function makeSeatHarness(
  t: TestContext,
  initialAgents: FakeSeatAgent[] = [],
  options?: {
    withUsage?: boolean;
    reviveHandler?: (
      kind: "resume" | "import",
      input: Record<string, unknown>,
    ) => Promise<
      | { ok: true; agent: FakeSeatAgent }
      | { ok: false; error: string; errorCode?: string }
    >;
  },
) {
  const dir = makeTempDir("outside-archive-seats-");
  disposeDir(t, dir);
  const projectRoot = join(dir, "repo");
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, "README.md"), "init\n");
  gitCommitAll(projectRoot);
  const resolved = resolveProject(projectRoot);
  assert.ok(resolved.ok);
  const slug = resolved.slug;

  const home = join(dir, "paseo-home");
  const userHome = join(dir, "user-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  mkdirSync(userHome, { recursive: true });
  const factory = createFactory({ stateDir });
  writeProjectRegistration(stateDir, slug, { root: projectRoot });

  const agents: FakeSeatAgent[] = [...initialAgents];
  const created: Array<{ config: { provider: string; thinkingOptionId?: string }; cwd: string; title?: string; labels?: Record<string, string>; prompt?: string }> = [];
  const sent: Array<{ agentId: string; text: string }> = [];
  const modelSwitches: Array<{ agentId: string; model: string }> = [];
  const thinkingSwitches: Array<{ agentId: string; thinking: string }> = [];
  const resumeCalls: unknown[] = [];
  const importCalls: unknown[] = [];
  const archiveListeners: Array<(agentId: string, wasRunningAtArchive?: boolean) => Promise<void>> = [];

  const toSnapshot = (agent: FakeSeatAgent): SurfaceAgentSnapshot & {
    thinkingOptionId?: string | null;
    workspaceId?: string | null;
    persistence?: FakeSeatAgent["persistence"];
  } => ({
    id: agent.id,
    provider: agent.provider ?? "pi/zcode/glm-5.3",
    model: agent.model ?? null,
    thinkingOptionId: agent.thinkingOptionId ?? null,
    status: agent.status ?? "idle",
    title: agent.title ?? null,
    cwd: agent.cwd ?? projectRoot,
    workspaceId: agent.workspaceId ?? null,
    labels: agent.labels ?? {},
    archivedAt: agent.archivedAt ?? null,
    requiresAttention: false,
    attentionReason: null,
    updatedAt: "2026-12-16T08:00:00.000Z",
    lastUsage: agent.lastUsage ?? null,
    ...(agent.lastUserMessageAt !== undefined ? { lastUserMessageAt: agent.lastUserMessageAt } : {}),
    ...(agent.persistence !== undefined ? { persistence: agent.persistence } : {}),
  });

  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async (opts) => {
        const includeArchived = opts?.filter?.includeArchived === true;
        const labels = opts?.filter?.labels;
        return {
          entries: agents
            .filter((a) => {
              if (!includeArchived && (a.archivedAt ?? null) !== null) return false;
              if (labels !== undefined) {
                for (const [k, v] of Object.entries(labels)) {
                  if (a.labels?.[k] !== v) return false;
                }
              }
              return true;
            })
            .map((a) => ({ agent: toSnapshot(a) })),
        };
      },
      create: async (opts) => {
        created.push({
          config: opts.config,
          cwd: opts.cwd,
          title: opts.title,
          labels: opts.labels,
          prompt: opts.prompt,
        });
        const id = `created-${created.length}`;
        agents.push({
          id,
          provider: opts.config.provider,
          model: opts.config.provider.split("/").slice(1).join("/") || null,
          thinkingOptionId: opts.config.thinkingOptionId ?? null,
          status: "idle",
          title: opts.title ?? null,
          cwd: opts.cwd,
          labels: opts.labels ?? {},
          archivedAt: null,
          persistence: { provider: opts.config.provider.split("/")[0] ?? "pi", sessionId: `sess-${id}` },
        });
        return { id };
      },
      ref: (id) => ({
        send: async (text) => {
          sent.push({ agentId: id, text });
        },
        update: async (patch: { labels?: Record<string, string> }) => {
          const a = agents.find((x) => x.id === id);
          if (a && patch.labels) a.labels = { ...patch.labels };
        },
        archive: async () => {
          const a = agents.find((x) => x.id === id);
          if (a) a.archivedAt = "2026-12-16T08:10:00.000Z";
          for (const listener of [...archiveListeners]) {
            await listener(id, false);
          }
          return { archivedAt: "2026-12-16T08:10:00.000Z" };
        },
        timeline: {
          refetch: async () => ({
            entries: [
              { type: "user_message", text: "Check timeline item 1" },
              { type: "assistant_message", text: "Completed timeline check." },
            ],
          }),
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
      listModels: async () => ({ models: [] }),
    },
  };

  const toFetchedAgent = (agent: FakeSeatAgent): RevivableFetchedAgent => ({
    id: agent.id,
    provider: agent.provider ?? "pi/zcode/glm-5.3",
    model: agent.model ?? null,
    thinkingOptionId: agent.thinkingOptionId ?? null,
    status: agent.status ?? "idle",
    title: agent.title ?? null,
    cwd: agent.cwd ?? projectRoot,
    workspaceId: agent.workspaceId ?? null,
    labels: agent.labels ?? {},
    archivedAt: agent.archivedAt ?? null,
    persistence: agent.persistence ?? null,
  });

  const reviveBridge: ReviveDaemonBridge = {
    fetchAgent: async (agentId: string) => {
      const a = agents.find((x) => x.id === agentId);
      return a ? toFetchedAgent(a) : null;
    },
    resumeAgent: async (input) => {
      resumeCalls.push(input);
      if (options?.reviveHandler) {
        const res = await options.reviveHandler("resume", input as Record<string, unknown>);
        if (!res.ok) return res;
        const existing = agents.find((a) => a.id === res.agent.id);
        if (existing) Object.assign(existing, { ...res.agent, archivedAt: null });
        else agents.push({ ...res.agent, archivedAt: null });
        return {
          ok: true as const,
          agent: toFetchedAgent(existing ?? { ...res.agent, archivedAt: null }),
        };
      }
      const match = agents.find((a) => a.persistence?.sessionId === input.handle?.sessionId);
      if (!match) return { ok: false as const, error: "agent not found", errorCode: "not_found" };
      match.archivedAt = null;
      match.status = "idle";
      if (typeof input.overrides?.model === "string") match.model = input.overrides.model;
      if (typeof input.overrides?.thinkingOptionId === "string") match.thinkingOptionId = input.overrides.thinkingOptionId;
      return {
        ok: true as const,
        agent: toFetchedAgent(match),
      };
    },
    importAgent: async (input) => {
      importCalls.push(input);
      if (options?.reviveHandler) {
        const res = await options.reviveHandler("import", input as Record<string, unknown>);
        if (!res.ok) return res;
        agents.push({ ...res.agent, archivedAt: null });
        return {
          ok: true as const,
          agent: toFetchedAgent({ ...res.agent, archivedAt: null }),
        };
      }
      return { ok: false as const, error: "import unsupported" };
    },
  };

  const usage = options?.withUsage
    ? createUsageRuntime({ factory, stateDir, userHome, daemon: () => daemon })
    : undefined;

  let leadMail!: ReturnType<typeof createLeadMailRuntime>;
  const surface = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon,
    stopAgent: async () => ({ ok: true }),
    handoff: (input) => leadMail.handoff(input),
    onLeadRetired: (input) => leadMail.settleLeadRotation(input.slug),
    onSeatKickoffSent: (input) => leadMail.markKickoffSent(input.agentId),
    isSeatStarted: (agent) => leadMail.isSeatStarted(agent),
    markPluginArchive: (input) => leadMail.markPluginArchive(input.agentId),
    clearPluginArchive: (input) => leadMail.clearPluginArchive(input.agentId),
    leadDispatch: (req) => leadMail.dispatchLead(req),
    resetProjectMailbox: (s) => leadMail.resetProjectMailbox(s),
    rotateProjectMailbox: (s) => leadMail.rotateProjectMailbox(s),
    rotateProductSupervisorMailbox: (ps) => leadMail.rotateProductSupervisorMailbox(ps),
    reopenSeat: (input) => leadMail.reopenSeat(input),
    reviveBridge,
    ...(usage !== undefined ? { usage } : {}),
  });

  leadMail = createLeadMailRuntime({
    factory,
    stateDir,
    home,
    daemon,
    ensureLead: (input) => surface.leadEnsure(input),
    retireLead: (input) => surface.leadRotate(input),
    settleReleasedSupervisor: (input) => surface.settleReleasedSupervisor(input),
    reviveBridge,
    ...(usage !== undefined ? { usage } : {}),
    setAgentModel: async (agentId, model) => {
      modelSwitches.push({ agentId, model });
      return { ok: true as const };
    },
    setAgentThinking: async (agentId, thinking) => {
      thinkingSwitches.push({ agentId, thinking });
      return { ok: true as const };
    },
    onLog: () => {},
  });

  archiveListeners.push((agentId, wasRunningAtArchive) =>
    leadMail.onAgentArchived({ agentId, wasRunningAtArchive }),
  );
  t.after(() => {
    leadMail.stop();
    usage?.stop();
  });

  const emitOutsideArchive = async (agentId: string, wasRunningAtArchive = false) => {
    const a = agents.find((x) => x.id === agentId);
    if (a) {
      a.archivedAt = "2026-12-16T08:05:00.000Z";
      if (wasRunningAtArchive) a.status = "running";
    }
    await leadMail.onAgentArchived({ agentId, wasRunningAtArchive });
  };

  return {
    dir,
    home,
    userHome,
    stateDir,
    projectRoot,
    slug,
    factory,
    agents,
    created,
    sent,
    modelSwitches,
    thinkingSwitches,
    resumeCalls,
    importCalls,
    daemon,
    reviveBridge,
    usage,
    surface,
    leadMail,
    emitOutsideArchive,
  };
}

test("roles.ts injectSessionEnv restores liveRoleContract on import/resume via revivable fallback and respects isReviveInFlight race guard", async (t) => {
  const h = makeSeatHarness(t);
  // 1. Project has cleared bindings after Outside archive, only revivable records exist
  writeProjectRegistration(h.stateDir, h.slug, { root: h.projectRoot, lead: null, supervisor: null });
  writeRevivableSeat(h.stateDir, {
    version: 1,
    seatKind: "lead",
    agentId: "lead-old",
    projectSlug: h.slug,
    provider: "claude-code/claude-sonnet-4-6",
    providerFamily: "claude",
    model: "claude-sonnet-4-6",
    thinkingOptionId: null,
    lane: "claude-code/claude-sonnet-4-6",
    cwd: h.projectRoot,
    workspaceId: null,
    title: "Lead",
    labels: { seat: "lead", project: h.slug },
    persistence: { provider: "claude", sessionId: "sess-claude-lead" },
    wasRunningAtArchive: false,
    archivedAt: "2026-12-16T08:00:00.000Z",
    reason: "outside-archive",
  });

  // import_agent_request opens with fresh agentId, empty env, matching sessionId
  const injected = injectSessionEnv(
    {
      agentId: "lead-imported-1",
      cwd: h.projectRoot,
      env: {} as Record<string, string>,
      provider: "claude-code/claude-sonnet-4-6",
      reason: "import",
      purpose: "interactive",
      sessionId: "sess-claude-lead",
      labels: { seat: "lead", project: h.slug },
    },
    h.stateDir,
    h.userHome,
    { liveRoleContract: true },
  );
  assert.ok(injected, "revivable Lead resolved even with reg.lead === null");
  assert.equal(injected!.env.PASEO_FACTORY_SEAT, "lead");
  assert.equal(injected!.env.PASEO_FACTORY_PROJECT, h.slug);
  assert.equal(injected!.env.PASEO_FACTORY_CONTRACT_MODE, "live");
  assert.ok((injected!.appendSystemPrompt?.length ?? 0) > 0, "live role contract attached on import");

  // Also test revivable Peer fallback via revivable-peer-<task>.json
  writeRevivablePeer(h.stateDir, {
    version: 1,
    seatKind: "peer",
    agentId: "peer-old",
    projectSlug: h.slug,
    task: "T-07",
    provider: "claude-code/claude-sonnet-4-6",
    providerFamily: "claude",
    model: "claude-sonnet-4-6",
    thinkingOptionId: null,
    lane: "claude-code/claude-sonnet-4-6",
    cwd: h.projectRoot,
    workspaceId: null,
    title: "Peer · T-07",
    labels: { seat: "agent", project: h.slug, task: "T-07" },
    persistence: { provider: "claude", sessionId: "sess-claude-peer" },
    wasRunningAtArchive: false,
    archivedAt: "2026-12-16T08:00:00.000Z",
    reason: "outside-archive",
  });
  const peerInjected = injectSessionEnv(
    {
      agentId: "peer-imported-1",
      cwd: h.projectRoot,
      env: {} as Record<string, string>,
      provider: "claude-code/claude-sonnet-4-6",
      reason: "resume",
      purpose: "interactive",
      sessionId: "sess-claude-peer",
      labels: { seat: "agent", project: h.slug, task: "T-07" },
    },
    h.stateDir,
    h.userHome,
    { liveRoleContract: true },
  );
  assert.ok(peerInjected);
  assert.equal(peerInjected!.env.PASEO_FACTORY_SEAT, "agent");
  assert.equal(peerInjected!.env.PASEO_FACTORY_TASK, "T-07");
  assert.equal(peerInjected!.env.PASEO_FACTORY_CONTRACT_MODE, "live");
  assert.ok((peerInjected!.appendSystemPrompt?.length ?? 0) > 0);

  // 2. isReviveInFlight suppresses injectSessionEnv binding AND supervisorSessionOpened auto-bind/kickoff
  const supCandidate: FakeSeatAgent = {
    id: "sup-reviving-1",
    provider: "claude-code/claude-sonnet-4-6",
    title: "Supervisor (Factory)",
    cwd: h.projectRoot,
    labels: { seat: "supervisor", project: h.slug },
  };
  h.agents.push(supCandidate);
  const lock = beginInFlightRevive({
    stateDir: h.stateDir,
    seat: "supervisor",
    projectSlug: h.slug,
    agentId: "sup-reviving-1",
  });
  try {
    injectSessionEnv(
      {
        agentId: "sup-reviving-1",
        cwd: h.projectRoot,
        env: {},
        provider: "claude-code/claude-sonnet-4-6",
        reason: "resume",
        purpose: "interactive",
        title: "Supervisor (Factory)",
        labels: { seat: "supervisor", project: h.slug },
      },
      h.stateDir,
      h.userHome,
      { liveRoleContract: true },
    );
    assert.equal(readProjectRegistration(h.stateDir, h.slug)?.supervisor, undefined, "injectSessionEnv skips binding while revive is in flight");

    await h.surface.supervisorSessionOpened({ agentId: "sup-reviving-1", cwd: h.projectRoot });
    assert.equal(readProjectRegistration(h.stateDir, h.slug)?.supervisor, undefined, "supervisorSessionOpened skips auto-bind while revive is in flight");
    assert.equal(h.sent.length, 0, "no duplicate Turn-1 kickoff sent during in-flight revive");
  } finally {
    endInFlightRevive(lock);
  }

  // Once lock releases, supervisorSessionOpened binds normally
  await h.surface.supervisorSessionOpened({ agentId: "sup-reviving-1", cwd: h.projectRoot });
  assert.equal(readProjectRegistration(h.stateDir, h.slug)?.supervisor, "sup-reviving-1");
});

test("Lead Outside archive: idle stays Closed · Revivable; queued mail or dispatchLead triggers lazy Seat revive with model switch & usage lineage", async (t) => {
  const sessionId = "lead-pi-sess-1";
  const h = makeSeatHarness(
    t,
    [
      {
        id: "lead-1",
        provider: "pi/zcode/glm-5.3",
        model: "glm-5.3",
        thinkingOptionId: "medium",
        status: "idle",
        title: "Lead",
        labels: { seat: "lead", project: "x" },
        persistence: { provider: "pi", sessionId, nativeHandle: "/tmp/lead-1.jsonl" },
      },
    ],
    {
      withUsage: true,
      reviveHandler: async (kind, input) => {
        if (kind === "resume") {
          return {
            ok: true,
            agent: {
              id: "lead-2",
              provider: "pi/zcode/glm-5.3",
              model: "glm-5.3", // pre-switch model so applySameProviderModelSwitch triggers!
              thinkingOptionId: "medium",
              status: "idle",
              title: "Lead",
              cwd: String((input.overrides as { cwd?: string } | undefined)?.cwd ?? ""),
              labels: { seat: "lead" },
              persistence: { provider: "pi", sessionId, nativeHandle: "/tmp/lead-1.jsonl" },
            },
          };
        }
        return { ok: false, error: "unexpected import" };
      },
    },
  );
  h.agents[0]!.cwd = h.projectRoot;
  h.agents[0]!.labels = { seat: "lead", project: h.slug };
  writeProjectRegistration(h.stateDir, h.slug, { root: h.projectRoot, lead: "lead-1" });
  saveLanes(h.stateDir, { lead: "pi/zcode/glm-5.4:high" }, h.slug);
  mkdirSync(projectStateDir(h.stateDir, h.slug), { recursive: true });
  writeFileSync(join(projectStateDir(h.stateDir, h.slug), "lead-handoff.md"), "# Prior\nKeep prior Lead context.");

  // Seed a Pi session file so usage.registerRevivedSession records baseline
  const sessFile = join(h.userHome, ".pi", "agent", "sessions", "-repo-", `2026-12-16_${sessionId}.jsonl`);
  mkdirSync(join(sessFile, ".."), { recursive: true });
  writeFileSync(
    sessFile,
    `${JSON.stringify({ type: "message", message: { role: "assistant", provider: "zcode", model: "glm-5.3", usage: { input: 500, cacheRead: 1000, cacheWrite: 0, output: 100, reasoning: 0 } } })}\n`,
  );

  // 1. Outside archive while idle -> stays Closed · Revivable (no create, no auto-revive)
  await h.emitOutsideArchive("lead-1", true);
  assert.equal(readProjectRegistration(h.stateDir, h.slug)?.lead, undefined);
  assert.equal(h.created.length, 0);
  assert.equal(h.resumeCalls.length, 0);
  const revivable = readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug });
  assert.ok(revivable);
  assert.equal(revivable!.agentId, "lead-1");
  assert.equal(revivable!.wasRunningAtArchive, true);
  assert.equal(revivable!.persistence?.sessionId, sessionId);
  const handoffOnDisk = parseHandoffFile(readFileSync(join(projectStateDir(h.stateDir, h.slug), "lead-handoff.md"), "utf8")).body;
  assert.ok(handoffOnDisk.includes("## Prior Handover"));
  assert.ok(handoffOnDisk.includes("Keep prior Lead context."));

  // 2. dispatchLead triggers lazy Seat revive BEFORE daemon.agents.create, applies same-provider model switch, and records usage lineage
  const dispatched = await h.leadMail.dispatchLead({
    id: "ld-1",
    kind: "lead_dispatch",
    workspace: h.projectRoot,
    message: "Continue wave 2",
    seat: "supervisor",
  });
  assert.equal(dispatched.ok, true);
  assert.equal(h.created.length, 0, "Seat revive preempted daemon.agents.create");
  assert.equal(h.resumeCalls.length, 1);
  assert.equal(readProjectRegistration(h.stateDir, h.slug)?.lead, "lead-2");
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined);
  assert.deepEqual(h.modelSwitches, [{ agentId: "lead-2", model: "zcode/glm-5.4" }]);
  assert.deepEqual(h.thinkingSwitches, [{ agentId: "lead-2", thinking: "high" }]);
  assert.ok(h.sent.some((s) => s.agentId === "lead-2" && s.text.includes("Continue wave 2")));
  const usageFile = readProjectUsage(h.stateDir, h.slug);
  assert.equal(usageFile?.sessions["lead-2"]?.revivedFromAgentId, "lead-1");
  assert.equal(usageFile?.reviveLineage?.[0]?.rawBaseline.totalTokens, 1600);

  // 3. Outside archive with in-flight mail requeues (lead_lost) and immediately triggers lazy revive via drainLeadMailbox
  await h.leadMail.onLeadTurnEnded({ agentId: "lead-2", outcome: { kind: "completed" } });
  await h.leadMail.enqueueLeadMail(h.slug, { from: "supervisor", kind: "directive", text: "In-flight directive" });
  await h.leadMail.pumpProjectLead(h.slug);
  assert.ok(readLeadMailbox(join(projectStateDir(h.stateDir, h.slug), "mailbox.jsonl")).inFlight);

  // Make resume fail so importAgent fallback is also exercised!
  let mode: "import-ok" | "ok" = "import-ok";
  h.reviveBridge.resumeAgent = async () => ({ ok: false, error: "missing handle", errorCode: "missing_handle" });
  h.reviveBridge.importAgent = async (input) => {
    h.importCalls.push(input);
    const imported: FakeSeatAgent = {
      id: "lead-3",
      provider: "pi/zcode/glm-5.4",
      model: "glm-5.4",
      thinkingOptionId: "high",
      status: "idle",
      cwd: h.projectRoot,
      labels: { seat: "lead", project: h.slug },
      persistence: { provider: "pi", sessionId },
      archivedAt: null,
    };
    if (mode === "import-ok") {
      h.agents.push(imported);
      return {
        ok: true,
        agent: {
          id: "lead-3",
          provider: "pi/zcode/glm-5.4",
          model: "glm-5.4",
          thinkingOptionId: "high",
          status: "idle",
          title: "Lead",
          cwd: h.projectRoot,
          workspaceId: null,
          labels: { seat: "lead", project: h.slug },
          archivedAt: null,
          persistence: { provider: "pi", sessionId },
        },
      };
    }
    return { ok: false, error: "fail" };
  };

  await h.emitOutsideArchive("lead-2");
  assert.equal(h.importCalls.length, 1, "importAgent fallback ran after resumeAgent failed");
  assert.equal(readProjectRegistration(h.stateDir, h.slug)?.lead, "lead-3");
  assert.ok(h.sent.some((s) => s.agentId === "lead-3" && s.text.includes("In-flight directive")));
  const mbEvents = readFileSync(join(projectStateDir(h.stateDir, h.slug), "mailbox.jsonl"), "utf8");
  assert.match(mbEvents, /"reason":"lead_lost"/);
});

test("Lead anti-zombie guard: 1st auto-revive allowed, 2nd consecutive Outside archive or failed 1st turn falls back to fresh 0% Lead; completed turn resets guard; explicit reopen bypasses", async (t) => {
  let seq = 1;
  const h = makeSeatHarness(
    t,
    [
      {
        id: "lead-z1",
        provider: "pi/zcode/glm-5.3",
        model: "glm-5.3",
        status: "idle",
        persistence: { provider: "pi", sessionId: "sess-z" },
      },
    ],
    {
      reviveHandler: async () => {
        seq += 1;
        return {
          ok: true,
          agent: {
            id: `lead-z${seq}`,
            provider: "pi/zcode/glm-5.3",
            model: "glm-5.3",
            status: "idle",
            cwd: h.projectRoot,
            labels: { seat: "lead", project: h.slug },
            persistence: { provider: "pi", sessionId: "sess-z" },
          },
        };
      },
    },
  );
  h.agents[0]!.cwd = h.projectRoot;
  h.agents[0]!.labels = { seat: "lead", project: h.slug };
  writeProjectRegistration(h.stateDir, h.slug, { root: h.projectRoot, lead: "lead-z1" });

  // 1st Outside archive + queued mail -> 1st auto-revive allowed (guard count 0 -> 1)
  await h.leadMail.enqueueLeadMail(h.slug, { from: "supervisor", kind: "directive", text: "Directive 1" });
  await h.emitOutsideArchive("lead-z1");
  assert.equal(readProjectRegistration(h.stateDir, h.slug)?.lead, "lead-z2");
  assert.equal(readLeadAutoReviveGuard(h.stateDir, h.slug)?.countSinceCompletedTurn, 1);
  assert.equal(h.created.length, 0);

  // Fail 1st turn (0 completed turns since revive) and suffer 2nd Outside archive -> guard >= 1 blocks auto-revive -> fresh 0% Lead created!
  await h.leadMail.onLeadTurnEnded({ agentId: "lead-z2", outcome: { kind: "failed" } });
  await h.emitOutsideArchive("lead-z2");
  assert.equal(h.created.length, 1, "anti-zombie guard forced fresh 0% Lead fallback");
  const freshId = readProjectRegistration(h.stateDir, h.slug)?.lead;
  assert.equal(freshId, "created-1");
  assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined);

  // Completed turn resets guard countSinceCompletedTurn to 0 -> future auto-revive allowed again
  await h.leadMail.onLeadTurnEnded({ agentId: freshId!, outcome: { kind: "completed" } });
  assert.equal(readLeadAutoReviveGuard(h.stateDir, h.slug)?.countSinceCompletedTurn, 0);

  // Explicit reopenSeat bypasses automatic countSinceCompletedTurn >= 1 block
  const f = h.agents.find((a) => a.id === freshId)!;
  f.persistence = { provider: "pi", sessionId: "sess-z" };
  await h.emitOutsideArchive(freshId!);
  // Simulate guard stuck at 1
  writeFileSync(
    join(projectStateDir(h.stateDir, h.slug), "lead-revive-guard.json"),
    JSON.stringify({ version: 1, countSinceCompletedTurn: 1, lastAutoRevivedAt: "2026-12-16T08:00:00.000Z", lastRevivedAgentId: freshId, lastCompletedTurnAt: null }),
  );
  const reopened = await h.leadMail.reopenSeat({ projectRoot: h.projectRoot, seat: "lead" });
  assert.equal(reopened.ok, true);
  if (reopened.ok) {
    assert.equal(reopened.revived, true, "explicit Reopen bypasses anti-zombie automatic block");
  }
});

test("Lead Outside archive edge cases: handing_over completes immediately, rotation_pending & cross-provider fall back to fresh Lead, and Handoff/Rotate/Reset purge revivable state", async (t) => {
  // Case A: rotationState === "handing_over" skips Closed · Revivable and finishes succession
  {
    const h = makeSeatHarness(t, [
      { id: "lead-ho", provider: "pi/zcode/glm-5.3", status: "idle", persistence: { provider: "pi", sessionId: "s-ho" } },
    ]);
    h.agents[0]!.cwd = h.projectRoot;
    h.agents[0]!.labels = { seat: "lead", project: h.slug };
    writeProjectRegistration(h.stateDir, h.slug, { root: h.projectRoot, lead: "lead-ho", rotationState: "handing_over" });
    await h.emitOutsideArchive("lead-ho");
    assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined, "handing_over never parks in Closed · Revivable");
    assert.equal(readProjectRegistration(h.stateDir, h.slug)?.rotationState, "normal");
    assert.equal(h.created.length, 1, "fresh successor spawned immediately");
  }

  // Case B: cross-provider lane switch skips Seat revive and preserves Active Directive + Prior Handover on fresh Lead
  {
    const h = makeSeatHarness(t, [
      { id: "lead-xp", provider: "pi/zcode/glm-5.3", status: "idle", persistence: { provider: "pi", sessionId: "s-xp" } },
    ]);
    h.agents[0]!.cwd = h.projectRoot;
    h.agents[0]!.labels = { seat: "lead", project: h.slug };
    writeProjectRegistration(h.stateDir, h.slug, { root: h.projectRoot, lead: "lead-xp" });
    mkdirSync(projectStateDir(h.stateDir, h.slug), { recursive: true });
    writeFileSync(join(projectStateDir(h.stateDir, h.slug), "lead-handoff.md"), "# Old\nCross-provider prior.");
    await h.emitOutsideArchive("lead-xp");
    assert.ok(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }));

    // Drift Lead lane from pi -> claude-code before dispatch
    saveLanes(h.stateDir, { lead: "claude-code/claude-sonnet-4-6" }, h.slug);
    await h.leadMail.dispatchLead({ id: "d-xp", kind: "lead_dispatch", workspace: h.projectRoot, message: "Cross-provider directive", seat: "supervisor" });
    assert.equal(h.resumeCalls.length, 0, "cross-provider drift skips Seat revive");
    assert.equal(h.created.length, 1);
    assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined);
    const firstSend = h.sent.find((s) => s.agentId === "created-1")?.text ?? "";
    assert.match(firstSend, /Cross-provider prior\./);
    assert.match(firstSend, /Cross-provider directive/);
  }

  // Case C: rotation_pending skips Seat revive and completes succession
  {
    const h = makeSeatHarness(t, [
      { id: "lead-rp", provider: "pi/zcode/glm-5.3", status: "idle", persistence: { provider: "pi", sessionId: "s-rp" } },
    ]);
    h.agents[0]!.cwd = h.projectRoot;
    h.agents[0]!.labels = { seat: "lead", project: h.slug };
    writeProjectRegistration(h.stateDir, h.slug, { root: h.projectRoot, lead: "lead-rp", rotationState: "rotation_pending" });
    await h.leadMail.enqueueLeadMail(h.slug, { from: "supervisor", kind: "directive", text: "Queued during rotation_pending" });
    await h.emitOutsideArchive("lead-rp");
    assert.equal(h.resumeCalls.length, 0, "rotation_pending skips Seat revive");
    assert.equal(h.created.length, 1);
    assert.equal(readProjectRegistration(h.stateDir, h.slug)?.rotationState, "normal");
  }

  // Case D: Explicit Hand off / Replace now / Rotate seats / Project reset purge revivable-lead.json & guard
  {
    const h = makeSeatHarness(t, []);
    const seedRevivable = () => {
      writeRevivableSeat(h.stateDir, {
        version: 1,
        seatKind: "lead",
        agentId: "lead-dead",
        projectSlug: h.slug,
        provider: "pi/zcode/glm-5.3",
        providerFamily: "pi",
        model: "glm-5.3",
        thinkingOptionId: null,
        lane: "pi/zcode/glm-5.3",
        cwd: h.projectRoot,
        workspaceId: null,
        title: "Lead",
        labels: { seat: "lead", project: h.slug },
        persistence: { provider: "pi", sessionId: "s-dead" },
        wasRunningAtArchive: false,
        archivedAt: "2026-12-16T08:00:00.000Z",
        reason: "outside-archive",
      });
      writeFileSync(
        join(projectStateDir(h.stateDir, h.slug), "lead-revive-guard.json"),
        JSON.stringify({ version: 1, countSinceCompletedTurn: 1, lastAutoRevivedAt: null, lastRevivedAgentId: null, lastCompletedTurnAt: null }),
      );
    };

    seedRevivable();
    await h.leadMail.handoff({ slug: h.slug, seat: "lead", action: "replaceNow" });
    assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined, "replaceNow purges revivable-lead.json");
    assert.equal(readLeadAutoReviveGuard(h.stateDir, h.slug), undefined, "replaceNow purges guard");

    seedRevivable();
    await h.surface.projectRotate({ projectRoot: h.projectRoot });
    assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined, "projectRotate purges revivable-lead.json");
    assert.equal(readLeadAutoReviveGuard(h.stateDir, h.slug), undefined, "projectRotate purges guard");

    seedRevivable();
    await h.surface.projectReset({ projectRoot: h.projectRoot });
    assert.equal(readRevivableSeat(h.stateDir, { seatKind: "lead", projectSlug: h.slug }), undefined, "projectReset purges revivable-lead.json");
    assert.equal(readLeadAutoReviveGuard(h.stateDir, h.slug), undefined, "projectReset purges guard");
  }
});

test("Supervisor & Product Supervisor Outside archive: requeues supervisorInFlight, writes <=4KB handover, never auto-pops, explicit reopenSeat revives or falls back, and Adopt/Rotate/Extract&Absorb supersede", async (t) => {
  // Part 1: Standalone Supervisor
  {
    const h = makeSeatHarness(t, [
      {
        id: "sup-1",
        provider: "pi/zcode/glm-5.3",
        model: "glm-5.3",
        status: "idle",
        title: "Supervisor (Factory)",
        persistence: { provider: "pi", sessionId: "sess-sup-1" },
      },
    ]);
    h.agents[0]!.cwd = h.projectRoot;
    h.agents[0]!.labels = { seat: "supervisor", project: h.slug };
    writeProjectRegistration(h.stateDir, h.slug, { root: h.projectRoot, supervisor: "sup-1" });
    mkdirSync(projectStateDir(h.stateDir, h.slug), { recursive: true });
    writeFileSync(join(projectStateDir(h.stateDir, h.slug), "supervisor-handoff.md"), "1. Owner Goals\n[verified] Keep Supervisor continuity.");

    // Deliver a report to sup-1 so supervisorInFlight is live
    await h.leadMail.enqueueLeadMail(h.slug, { to: "supervisor", from: "lead", kind: "report", text: "In-flight report 1" });
    await h.leadMail.pumpProjectSupervisor(h.slug);
    assert.ok(readLeadMailbox(join(projectStateDir(h.stateDir, h.slug), "mailbox.jsonl")).supervisorInFlight);

    // Outside archive of sup-1
    await h.emitOutsideArchive("sup-1", true);
    assert.equal(readProjectRegistration(h.stateDir, h.slug)?.supervisor, undefined);
    assert.equal(h.created.length, 0, "never auto-pops Supervisor on archive");
    assert.equal(h.resumeCalls.length, 0, "never auto-revives Supervisor on archive");
    const mb = readLeadMailbox(join(projectStateDir(h.stateDir, h.slug), "mailbox.jsonl"));
    assert.equal(mb.supervisorInFlight, null);
    assert.equal(mb.supervisorQueued.length, 1, "supervisorInFlight requeued as supervisor_lost");
    const revSup = readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug });
    assert.ok(revSup);
    assert.equal(revSup!.wasRunningAtArchive, true);
    const supHandoff = readFileSync(join(projectStateDir(h.stateDir, h.slug), "supervisor-handoff.md"), "utf8");
    assert.ok(Buffer.byteLength(supHandoff, "utf8") <= 4 * 1024);
    assert.ok(supHandoff.includes("Keep Supervisor continuity."));

    // Subsequent lead_report_to_supervisor arrival must NOT auto-pop or auto-revive Supervisor
    await h.leadMail.enqueueLeadMail(h.slug, { to: "supervisor", from: "lead", kind: "report", text: "Report 2 while closed" });
    await h.leadMail.pumpProjectSupervisor(h.slug);
    assert.equal(h.created.length, 0);
    assert.equal(h.resumeCalls.length, 0);
    assert.equal(readLeadMailbox(join(projectStateDir(h.stateDir, h.slug), "mailbox.jsonl")).supervisorQueued.length, 2);

    // Explicit reopenSeat revives same-provider Supervisor and pumps held reports
    const reopened = await h.leadMail.reopenSeat({ projectRoot: h.projectRoot, seat: "supervisor" });
    assert.equal(reopened.ok, true);
    if (reopened.ok) {
      assert.equal(reopened.revived, true);
      assert.equal(reopened.agentId, "sup-1");
    }
    assert.equal(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), undefined);
    assert.equal(readProjectRegistration(h.stateDir, h.slug)?.supervisor, "sup-1");
    const supSends = h.sent.filter((s) => s.agentId === "sup-1");
    assert.ok(supSends.some((s) => s.text.includes("In-flight report 1") && s.text.includes("Report 2 while closed")));

    // Supersession via supervisorAdopt clears revivable-supervisor.json
    await h.emitOutsideArchive("sup-1", false);
    assert.ok(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }));
    h.agents.push({ id: "sup-adopt-candidate", provider: "pi/zcode/glm-5.3", status: "idle", cwd: h.projectRoot, labels: {} });
    const adopted = await h.surface.supervisorAdopt({ projectRoot: h.projectRoot, agentId: "sup-adopt-candidate" });
    assert.equal(adopted.ok, true);
    assert.equal(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), undefined, "supervisorAdopt supersedes revivable-supervisor.json");

    // Extract & Absorb supersedes member revivable-supervisor.json
    writeRevivableSeat(h.stateDir, {
      version: 1,
      seatKind: "supervisor",
      agentId: "sup-member-old",
      projectSlug: h.slug,
      provider: "pi/zcode/glm-5.3",
      providerFamily: "pi",
      model: "glm-5.3",
      thinkingOptionId: null,
      lane: "pi/zcode/glm-5.3",
      cwd: h.projectRoot,
      workspaceId: null,
      title: "Supervisor",
      labels: { seat: "supervisor", project: h.slug },
      persistence: { provider: "pi", sessionId: "s-mem" },
      wasRunningAtArchive: false,
      archivedAt: "2026-12-16T08:00:00.000Z",
      reason: "outside-archive",
    });
    await extractAndAbsorbSupervisors({
      stateDir: h.stateDir,
      productSlug: "prod-absorb",
      primaryProject: h.slug,
      absorbedMembers: [],
      includePrimaryMigration: true,
      daemon: h.daemon,
    });
    assert.equal(readRevivableSeat(h.stateDir, { seatKind: "supervisor", projectSlug: h.slug }), undefined, "Extract & Absorb clears member revivable-supervisor.json");
  }

  // Part 2: Product Supervisor Outside archive + cross-provider Reopen fallback
  {
    const h = makeSeatHarness(t, [
      {
        id: "psup-1",
        provider: "pi/zcode/glm-5.3",
        model: "glm-5.3",
        status: "idle",
        title: "Supervisor (Factory)",
        persistence: { provider: "pi", sessionId: "sess-psup-1" },
      },
    ]);
    const repoB = join(h.dir, "repo-b");
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(repoB, "README.md"), "b\n");
    gitCommitAll(repoB);
    const resB = ensureProjectRegistered(h.stateDir, repoB);
    assert.ok(resB.ok);
    const slugB = resB.slug;

    h.agents[0]!.cwd = h.projectRoot;
    h.agents[0]!.labels = { seat: "supervisor", project: h.slug, product: "prod-x" };
    writeProductRegistration(h.stateDir, {
      schemaVersion: 1,
      slug: "prod-x",
      name: "Prod X",
      primaryProject: h.slug,
      supervisor: "psup-1",
      topologyRevision: 1,
      members: [
        { slug: h.slug, dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
        { slug: slugB, dependsOn: [h.slug], contractPaths: [], contractPolicy: "read-only" },
      ],
      createdAt: "2026-12-16T08:00:00.000Z",
      updatedAt: "2026-12-16T08:00:00.000Z",
    });
    const prodHandoff = productHandoffPath(h.stateDir, "prod-x");
    mkdirSync(join(prodHandoff, ".."), { recursive: true });
    writeFileSync(prodHandoff, "1. Owner Goals\n[verified] Coordinate prod-x.");

    // Deliver report in <productDir>/supervisor-mailbox.jsonl
    const prodMbPath = productMailboxPath(h.stateDir, "prod-x");
    enqueueLeadMail(prodMbPath, { to: "supervisor", from: "lead", kind: "report", fromProject: slugB, text: "Product in-flight report" });
    await h.leadMail.pumpProductSupervisor("prod-x");
    assert.ok(readLeadMailbox(prodMbPath).supervisorInFlight);

    // Outside archive of Product Supervisor
    await h.emitOutsideArchive("psup-1", false);
    assert.equal(readProductRegistration(h.stateDir, "prod-x")?.supervisor, undefined);
    assert.equal(h.created.length, 0, "never auto-pops Product Supervisor");
    assert.equal(readLeadMailbox(prodMbPath).supervisorInFlight, null);
    assert.equal(readLeadMailbox(prodMbPath).supervisorQueued.length, 1, "product supervisorInFlight requeued");
    const revProdSup = readRevivableSeat(h.stateDir, { seatKind: "product-supervisor", productSlug: "prod-x" });
    assert.ok(revProdSup);
    assert.equal(revProdSup!.agentId, "psup-1");
    assert.ok(readFileSync(prodHandoff, "utf8").includes("Coordinate prod-x."));

    // Cross-provider drift -> explicit reopenSeat falls back to fresh Supervisor seeded with handover + held mail
    saveLanes(h.stateDir, { supervisor: "claude-code/claude-sonnet-4-6" }, h.slug);
    const reopened = await h.leadMail.reopenSeat({ product: "prod-x", seat: "supervisor" });
    assert.equal(reopened.ok, true);
    if (reopened.ok) {
      assert.equal(reopened.revived, false);
      assert.equal(reopened.agentId, "created-1");
    }
    assert.equal(readRevivableSeat(h.stateDir, { seatKind: "product-supervisor", productSlug: "prod-x" }), undefined);
    assert.equal(readProductRegistration(h.stateDir, "prod-x")?.supervisor, "created-1");
    const freshSend = h.sent.find((s) => s.agentId === "created-1")?.text ?? "";
    assert.match(freshSend, /Coordinate prod-x\./);
    assert.match(freshSend, /Product in-flight report/);
  }
});

test("Lead Outside archive after 2 completed handoffs preserves Wave 2 lead-handoff.md under ## Prior Handover instead of reverting to stale Wave 1 extraction .prior", async (t) => {
  const h = makeSeatHarness(t, [
    {
      id: "lead-w1",
      provider: "pi/zcode/glm-5.3",
      model: "glm-5.3",
      status: "idle",
      cwd: "/tmp",
      labels: {},
      persistence: { provider: "pi", sessionId: "sess-w1" },
    },
  ]);
  h.agents[0]!.cwd = h.projectRoot;
  h.agents[0]!.labels = { seat: "lead", project: h.slug };
  writeProjectRegistration(h.stateDir, h.slug, { root: h.projectRoot, lead: "lead-w1" });

  // Handoff 1: lead-w1 -> created-1 with Wave 1 handover
  const wave1Handover = [
    "1. Current Wave & In-Flight State",
    "[verified] Wave 1 completed baseline.",
    "",
    "2. Open Questions & Owner Decisions",
    "None",
  ].join("\n");
  await h.leadMail.handoff({ slug: h.slug, seat: "lead", action: "start", reason: "owner" });
  await h.leadMail.onLeadTurnEnded({
    agentId: "lead-w1",
    outcome: { kind: "completed" },
    timeline: [{ type: "assistant_message", text: wave1Handover }],
  });
  const leadW2Id = readProjectRegistration(h.stateDir, h.slug)?.lead;
  assert.ok(leadW2Id && leadW2Id !== "lead-w1");

  // Handoff 2: created-1 -> created-2 with Wave 2 handover (lead-handoff-extraction.json .prior now holds Wave 1, lead-handoff.md holds Wave 2)
  const wave2Handover = [
    "1. Current Wave & In-Flight State",
    "[verified] Wave 2 shipped auth & gate passed.",
    "",
    "2. Open Questions & Owner Decisions",
    "None",
  ].join("\n");
  await h.leadMail.handoff({ slug: h.slug, seat: "lead", action: "start", reason: "owner" });
  await h.leadMail.onLeadTurnEnded({
    agentId: leadW2Id!,
    outcome: { kind: "completed" },
    timeline: [{ type: "assistant_message", text: wave2Handover }],
  });
  const leadW3Id = readProjectRegistration(h.stateDir, h.slug)?.lead;
  assert.ok(leadW3Id && leadW3Id !== leadW2Id);

  const extraction = JSON.parse(
    readFileSync(join(projectStateDir(h.stateDir, h.slug), "lead-handoff-extraction.json"), "utf8"),
  ) as { prior?: string };
  assert.match(extraction.prior ?? "", /Wave 1 completed baseline/);

  // Advance lastLeadTurnAt for leadW3Id past lead-handoff.md writtenAt so Outside archive rebuilds Substitute handover
  await new Promise((r) => setTimeout(r, 15));
  await h.leadMail.onLeadTurnEnded({ agentId: leadW3Id!, outcome: { kind: "completed" } });

  // Outside archive of leadW3Id must preserve Wave 2 under ## Prior Handover and NOT revert to stale Wave 1 .prior
  await h.emitOutsideArchive(leadW3Id!, false);
  const substituteBody = parseHandoffFile(
    readFileSync(join(projectStateDir(h.stateDir, h.slug), "lead-handoff.md"), "utf8"),
  ).body;
  assert.match(substituteBody, /## Prior Handover/);
  assert.match(substituteBody, /Wave 2 shipped auth & gate passed\./);
  assert.doesNotMatch(substituteBody, /Wave 1 completed baseline\./);
});
