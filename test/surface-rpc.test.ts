import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { existsSync, chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { sealVaultBuffer } from "../src/index.ts";
import { CorrelationRegistry } from "../src/correlations.ts";
import type { VaultRunner, VaultRunnerCall } from "../src/index.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { resolveProject } from "../plugin/server/core/project.ts";
import { createSurfaceHandlers, sanitizeLaneWithProviders } from "../plugin/server/surface-rpc.ts";
import type { ProviderEntry, SurfaceAgentSnapshot, SurfaceDaemonApi, SurfaceDeps } from "../plugin/server/surface-rpc.ts";
import { handleSpoolRequest } from "../plugin/server/spool.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { LEAD_ROTATE_TOKENS, PEER_CONTEXT_MARK_TOKENS, SUPERVISOR_HANDOFF_MARK_TOKENS } from "../plugin/server/handoff-limits.ts";
import {
  BRIDGE_TIMEOUT_MS,
  checkDaemonPluginUpdates,
  cleanupDaemonWorkspacesAndProjectsViaWs,
  getCachedPluginUpdateStatus,
  installDaemonPlugin,
  listDaemonPlugins,
  manageDaemonPlugin,
  PLUGIN_IO_TIMEOUT_MS,
  PLUGIN_LIST_TTL_MS,
  readPluginVersionFromDisk,
  setAgentModelViaCli,
  setAgentThinkingViaCli,
} from "../plugin/server/daemon-cli.ts";
import type { DaemonPluginItem } from "../plugin/server/daemon-cli.ts";
import { foldCompanions, foldCorePlugin, foldTasks } from "../plugin/server/view.ts";
import { factoryEnvFor, injectRoleOnCreate, injectSessionEnv, renderAgentContract, renderSeatBootstrap, renderSeatContract } from "../plugin/server/roles.ts";
import type { AgentCreateRequest } from "../plugin/server/roles.ts";
import { discoverProjects, listProjectRegistrations, readProjectRegistration, writeProjectRegistration } from "../plugin/server/projects.ts";
import { readProjectSettings, readReleaseRequest, readReleaseSettings, readStoreReleaseRequest, readStoreReleaseSettings, setProjectStoreReleaseSettings, setReleaseRequest, setStoreReleaseRequest, writeProjectSettings } from "../plugin/server/core/project-settings.ts";
import { resolvePeerHelperMcpPartitions } from "../plugin/server/core/helper-mcp-sync.ts";
import { builtinVaultRunner, clearGhAuthCache } from "../plugin/server/core/vault-transport.ts";
import { DatabaseSync } from "node:sqlite";
import { lanesPath, loadLanes, saveLanes } from "../src/lanes.ts";
import { CORE_FACTORY_SKILLS } from "../plugin/server/core/companion-tools.ts";
import { FACTORY_ROLE_PROVIDERS } from "../src/role-providers.ts";
import { prepareTaskWorktree, taskWorktreePath } from "../src/workspace.ts";
import { readHandoffProgress, writeHandoffProgress } from "../plugin/server/handoff-progress.ts";
import { setupProposalApprove, setupProposalDecline, setupProposalDismiss, storeReleaseWrite } from "../plugin/shared/rpc.ts";
import { PANEL_NEEDS_YOU_KINDS } from "../plugin/shared/view.ts";
import {
  classifySetupActionTier,
  computeSetupActionsHash,
  readSetupAudit,
  readSetupProposal,
  writeSetupProposal,
} from "../plugin/server/core/factory-setup.ts";
import type { FactorySetupAction, SetupProposalRecord } from "../plugin/server/core/factory-setup.ts";
import { withProjectIngressLock } from "../plugin/server/core/project-ingress-lock.ts";
import { deliverLeadMail, enqueueLeadMail } from "../src/mailbox.ts";
import { disposeDir, gitCommitAll, makeTempDir, writeLanes } from "./helpers.ts";

/**
 * The Factory surface's in-process single-writer RPC handlers (v0.0.13,
 * ADR 0009 §2/§4) against a real factory on a temp state dir and a fake
 * daemon shaped exactly like the PaseoApi slice the handlers call. The
 * Owner acts (accept, retro, lanes.set, supervisor ensure/revoke) must land
 * in-process — the ledger's single writer is the plugin's own factory, never
 * a spool round trip.
 */

// ---- the fake daemon — the structural slice surface-rpc.ts names ------------------------

interface FakeAgent {
  id: string;
  title?: string;
  status?: string;
  provider?: string;
  model?: string | null;
  thinkingOptionId?: string | null;
  lastError?: string | null;
  labels?: Record<string, string>;
  attentionReason?: string | null;
  requiresAttention?: boolean;
  seqEnd?: number;
  cwd?: string;
  /** The Paseo parent link (v0.6.1, ADR 0057 §4) — a pre-v0.6.1 Lead still parented to its Supervisor. */
  parentAgentId?: string | null;
  /** The live usage slice the 128k Lead sensor reads (ticket 07's SurfaceAgentSnapshot extension). */
  lastUsage?: { contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null;
  /** The Paseo Workspace the agent's session lives in (v0.0.31, ADR 0017 §5). */
  workspaceId?: string | null;
  lastUserMessageAt?: string | null;
  updatedAt?: string;
  persistence?: { nativeHandle?: string; sessionId?: string };
}

/**
 * The host's create law (`@getpaseo/client` ≥ 0.15 `parseProviderModel`):
 * `config.provider` must be `provider/model` with both halves non-empty, or
 * the SDK throws before the request reaches the daemon. A bare role id like
 * `factory-supervisor` is refused here exactly as the real host refuses it.
 */
function assertHostProviderModel(selection: string): void {
  const separator = selection.indexOf("/");
  if (separator <= 0 || separator === selection.length - 1) {
    throw new Error('Expected config.provider in "provider/model" format');
  }
}

function fakeDaemon(agents: FakeAgent[]) {
  const created: { config: { provider: string; thinkingOptionId?: string }; cwd: string; title: string; labels: Record<string, string>; prompt?: string }[] = [];
  const sent: { agentId: string; text: string }[] = [];
  const archived: string[] = [];
  const timelineReads: string[] = [];
  /** Test hooks: observe a daemon list read, or fail one agent's archive. */
  const hooks: { onList?: () => void; failArchive?: (id: string) => string | undefined } = {};
  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async (options) => {
        hooks.onList?.();
        const filter = options?.filter;
        const kept = agents.filter((agent) => {
          if (filter?.labels !== undefined) {
            for (const [key, value] of Object.entries(filter.labels)) {
              if (agent.labels?.[key] !== value) return false;
            }
          }
          return true;
        });
        return {
          entries: kept.map((agent) => ({
            agent: {
              id: agent.id,
              provider: agent.provider ?? "pi/zai/glm-5.3",
              title: agent.title ?? null,
              status: agent.status ?? "idle",
              model: agent.model ?? null,
              ...(agent.thinkingOptionId === undefined ? {} : { thinkingOptionId: agent.thinkingOptionId }),
              ...(agent.lastError === undefined ? {} : { lastError: agent.lastError }),
              labels: agent.labels ?? {},
              archivedAt: null,
              requiresAttention: agent.requiresAttention ?? false,
              attentionReason: agent.attentionReason ?? null,
              updatedAt: agent.updatedAt ?? "2026-10-15T00:00:00.000Z",
              cwd: agent.cwd ?? "/tmp",
              ...(agent.parentAgentId === undefined ? {} : { parentAgentId: agent.parentAgentId }),
              ...(agent.workspaceId === undefined ? {} : { workspaceId: agent.workspaceId }),
              ...(agent.lastUserMessageAt === undefined ? {} : { lastUserMessageAt: agent.lastUserMessageAt }),
              ...(agent.lastUsage === undefined ? {} : { lastUsage: agent.lastUsage }),
              ...(agent.persistence === undefined ? {} : { persistence: agent.persistence }),
            },
          })),
          pageInfo: {},
        };
      },
      create: async (options) => {
        assertHostProviderModel(options.config.provider);
        created.push({ config: options.config, cwd: options.cwd, title: options.title ?? "", labels: options.labels ?? {}, prompt: options.prompt });
        const id = `agent-created-${created.length}`;
        agents.push({
          id,
          title: options.title ?? undefined,
          provider: options.config.provider,
          ...(options.config.thinkingOptionId === undefined ? {} : { thinkingOptionId: options.config.thinkingOptionId }),
          labels: options.labels,
        });
        return { id };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sent.push({ agentId: id, text });
        },
        archive: async () => {
          const failure = hooks.failArchive?.(id);
          if (failure !== undefined) throw new Error(failure);
          archived.push(id);
          const at = agents.findIndex((agent) => agent.id === id);
          if (at !== -1) agents.splice(at, 1); // archived agents leave the includeArchived:false listing
          return { archivedAt: new Date().toISOString() };
        },
        timeline: {
          refetch: async () => {
            timelineReads.push(id);
            const agent = agents.find((a) => a.id === id);
            return { entries: [{ seqEnd: agent?.seqEnd ?? 0 }] };
          },
        },
      }),
    },
    providers: {
      listAvailable: async () => ({
        providers: [
          { provider: "pi", available: true },
          { provider: "copilot", available: true },
          { provider: "claude", available: false, error: "not authenticated" },
        ],
      }),
      listModels: async () => ({ models: [] }),
    },
  };
  return { daemon, created, sent, archived, hooks };
}

/** A factory plus handlers over a temp state dir and home. */
function makeSurface(t: TestContext, agents: FakeAgent[] = [], plugins: DaemonPluginItem[] = [], vaultRunner?: VaultRunner) {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const fake = fakeDaemon(agents);
  const modelSyncs: { agentId: string; model: string }[] = [];
  const thinkingSyncs: { agentId: string; thinkingOptionId: string }[] = [];
  const stopped: string[] = [];
  // The Lead-rotation settle hook (v0.0.38): the live-seat transition law's
  // retire arm fires `onLeadRetired` so queued mail requeues — captured here.
  const leadRetired: { slug: string; agentId: string }[] = [];
  // The plugin lifecycle overrides (v0.0.17): the daemon's plugin list is
  // mutable so a test can seed installed companions, and every capture array
  // records the `home` the handler targeted — the ADR 0012 §4 isolation proof.
  const listedPlugins: DaemonPluginItem[] = [...plugins];
  const pluginListHomes: string[] = [];
  const pluginInstalls: { home: string; input: { id: string; source: string; ref?: string } }[] = [];
  const pluginManages: { home: string; pluginId: string; action: string }[] = [];
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fake.daemon,
    usagePaths: { userHome: dir, stateDir },
    setAgentModel: async (agentId, model) => {
      modelSyncs.push({ agentId, model });
      return { ok: true };
    },
    setAgentThinking: async (agentId, thinkingOptionId) => {
      thinkingSyncs.push({ agentId, thinkingOptionId });
      return { ok: true };
    },
    stopAgent: async (agentId) => {
      stopped.push(agentId);
      return { ok: true };
    },
    onLeadRetired: (input) => {
      leadRetired.push(input);
    },
    listPlugins: async (listHome) => {
      pluginListHomes.push(listHome);
      return { ok: true, plugins: listedPlugins };
    },
    installPlugin: async (installHome, input) => {
      pluginInstalls.push({ home: installHome, input });
      // A faithful daemon: the installed plugin joins the list the next read sees.
      listedPlugins.push({ id: input.id, path: `/plugins/${input.id}`, enabled: true, status: "running" });
      return { ok: true, plugin: { id: input.id, path: `/plugins/${input.id}`, enabled: true, status: "running" } };
    },
    managePlugin: async (manageHome, pluginId, action) => {
      pluginManages.push({ home: manageHome, pluginId, action });
      return { ok: true };
    },
    // The vault transport seam (v0.0.21, ADR 0014 §2): tests inject a fake
    // `VaultRunner` so the four factory.vault.* handlers run end-to-end with
    // zero network — the same law listPlugins/installPlugin carry.
    ...(vaultRunner === undefined ? {} : { vaultRunner }),
  });
  return { dir, home, stateDir, factory, handlers, fake, modelSyncs, thinkingSyncs, stopped, leadRetired, listedPlugins, pluginListHomes, pluginInstalls, pluginManages };
}

/**
 * `makeSurface` plus the real Lead-mailbox runtime wired in — Rotate seats clears the
 * mailbox's own state (`rotateProjectMailbox`), so its tests run against the runtime
 * that owns it, not a stub.
 */
function makeRotateSurface(t: TestContext, agents: FakeAgent[] = [], options: { registry?: boolean; vaultRunner?: VaultRunner; listPlugins?: SurfaceDeps["listPlugins"] } = {}) {
  const base = makeSurface(t, agents, [], options.vaultRunner);
  const registry = options.registry === true ? createFactoryRegistry({ stateDir: base.stateDir, root: base.factory }) : undefined;
  if (registry !== undefined) t.after(() => registry.stop());
  const handlers = createSurfaceHandlers({
    factory: base.factory,
    ...(registry === undefined ? {} : { registry }),
    stateDir: base.stateDir,
    home: base.home,
    daemon: base.fake.daemon,
    stopAgent: async (agentId) => {
      base.stopped.push(agentId);
      return { ok: true };
    },
    onLeadRetired: (input) => leadMail.settleLeadRotation(input.slug),
    handoff: (input) => leadMail.handoff(input),
    handoffPending: (slug) => leadMail.hasPendingHandoff(slug),
    onSeatKickoffSent: (input) => leadMail.markKickoffSent(input.agentId),
    isSeatStarted: (agent) => leadMail.isSeatStarted(agent),
    rotateProjectMailbox: (slug) => leadMail.rotateProjectMailbox(slug),
    ...(options.vaultRunner === undefined ? {} : { vaultRunner: options.vaultRunner }),
    ...(options.listPlugins === undefined ? {} : { listPlugins: options.listPlugins }),
  });
  const leadMail = createLeadMailRuntime({
    factory: base.factory,
    ...(registry === undefined ? {} : { registry }),
    stateDir: base.stateDir,
    daemon: base.fake.daemon,
    ensureLead: (input) => handlers.leadEnsure(input),
    retireLead: (input) => handlers.leadRotate(input),
  });
  t.after(() => leadMail.stop());
  return { ...base, handlers, leadMail, registry };
}

/** Appends a green task's whole ledger slice + files, the fold's richest input. */
function seedGreenTask(factory: ReturnType<typeof createFactory>, stateDir: string, task: string, workspace: string): void {
  factory.ledger.append({ event: "contract_set", task, workspace, gate: "npm test", artifact: "src/format.ts", base: "base0001", scope: ["src"], description: "Do the thing." });
  factory.ledger.append({ event: "spawn_dispatched", task, provider: "pi/zai/glm-5.3", arity: 1 });
  factory.ledger.append({ event: "claim_reported", task, attempt: 1, sha: "full0001", agent: "agent-worker-1" });
  factory.ledger.append({ event: "gate_started", task, attempt: 1, cmd: "npm test" });
  const gateLog = join(stateDir, `gate-${task}-1.log`);
  writeFileSync(gateLog, "ok 5 tests\n");
  factory.ledger.append({ event: "gate_finished", task, attempt: 1, exit: 0, verdict: "green", note: "5/5", sha: "full0001", outputPath: gateLog });
  factory.ledger.append({ event: "fresh_eyes_written", task, attempt: 1, model: "pi/zai/glm-5.3", outcome: "clear", finding: "Nothing to add.", durationMs: 900 });
  factory.ledger.append({ event: "watch_written", task, attempt: 1, model: "pi/zai/glm-5.3", outcome: "written", answers: { "scope-creep": 0.12 }, durationMs: 800 });
  const report = join(stateDir, `report-${task}-1.md`);
  writeFileSync(report, `# Report ${task} 1\n\nGREEN\n`);
  factory.ledger.append({ event: "report_written", task, attempt: 1, path: report });
  factory.ledger.append({
    event: "meter_written",
    task,
    provider: "pi/zai/glm-5.3",
    usage: { inputTokens: 1200, cachedInputTokens: 300, outputTokens: 500, totalCostUsd: 0.04 },
    agent: "agent-worker-1",
  });
}

// ---- the snapshot ------------------------------------------------------------------------

test("snapshot: versioned view folding ledger + lanes + daemon agents + providers", async (t) => {
  const { stateDir, factory, handlers } = makeSurface(t, [
    { id: "agent-sup-1", title: "Supervisor (paseo-factory)", provider: "pi/zai/glm-5.3", labels: { seat: "supervisor" }, seqEnd: 41 },
    { id: "agent-worker-1", title: "T1", provider: "pi/zai/glm-5.3", status: "running", seqEnd: 17 },
    { id: "agent-stranger", title: "Unrelated", provider: "claude/opus-4-8" },
  ]);
  const workspace = join(stateDir, "..", "..", "ws");
  seedGreenTask(factory, stateDir, "T1", workspace);

  const snap = await handlers.snapshot({});
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  const view = snap.view;
  assert.equal(view.version, 5);
  assert.equal(view.lanes.worker, "pi/zcode/glm-5.3", "the lanes table rides the snapshot");
  assert.equal(view.kpis.readyToAccept, 1, "one green unaccepted task");
  assert.equal(view.kpis.accepted, 0);
  assert.equal(view.kpis.totalCostUsd, 0.04, "the metered dollars sum");
  assert.equal(view.kpis.totalTokens, 2000, "the metered tokens sum across input + cachedInput + output");

  // v0.6.0 W4 (ADR 0056): the snapshot carries no Task list, Timeline/Ledger
  // stream, Retro proposals, or all-projects fold — only the counts survive.
  const keys = Object.keys(view);
  for (const gone of ["tasks", "ledger", "retro", "projects"]) {
    assert.equal(keys.includes(gone), false, `view.${gone} must not ride the snapshot`);
  }

  // Agents: the supervisor (seat-labeled) plus the ledger-bound worker; the
  // stranger stays out — the surface shows the factory's seats, not the daemon's census.
  assert.ok(view.supervisor !== null && view.supervisor.id === "agent-sup-1", "the seat=supervisor agent is the supervisor");
  assert.equal(view.supervisor.seat, "supervisor");
  assert.equal("seqEnd" in view.supervisor, false, "the Timeline Oracle seqEnd no longer rides the agent view");
  const worker = view.agents.find((agent) => agent.id === "agent-worker-1")!;
  assert.equal(worker.task, "T1", "a ledger-named agent is bound to its task");
  assert.equal(view.agents.some((agent) => agent.id === "agent-stranger"), false);

  assert.deepEqual(
    view.providers.map((entry) => [entry.provider, entry.available]).sort(),
    [["claude", false], ["copilot", true], ["pi", true]],
    "the lane picker's provider list rides the snapshot",
  );
  assert.equal(view.daemonError, null);
});

test("snapshot: providersLoading is true while the first provider listing is slow, then the list lands and the flag clears (08)", async (t) => {
  const { handlers, fake } = makeSurface(t);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  fake.daemon.providers = {
    listAvailable: async () => { await gate; return { providers: [{ provider: "pi", available: true }] }; },
    listModels: async () => ({ models: [{ id: "glm-5.3", label: "GLM 5.3" }] }),
  };
  // resolveProviders gives the first listing 2s, then answers []: that empty list means "not loaded yet".
  const slow = await handlers.snapshot({});
  assert.ok(slow.ok, slow.ok ? "" : slow.error);
  assert.deepEqual(slow.view.providers, []);
  assert.equal(slow.view.providersLoading, true, "an empty list with the listing still in flight reports loading");
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const loaded = await handlers.snapshot({});
  assert.ok(loaded.ok, loaded.ok ? "" : loaded.error);
  assert.deepEqual(loaded.view.providers.map((entry) => entry.provider), ["pi"]);
  assert.equal(loaded.view.providersLoading, undefined, "the flag is omitted once a list is cached");
});

test("snapshot: the companion catalog rides the view — not_installed when the daemon lists only paseo-factory", async (t) => {
  const { handlers } = makeSurface(t, [], [{ id: "paseo-factory", path: "/plugins/paseo-factory", enabled: true, status: "running" }]);
  const snap = await handlers.snapshot({});
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  const view = snap.view;
  // Exactly the live official companions, catalog order — the spec's own literals;
  // the daemon's own paseo-factory entry is a stranger to the catalog, never a card.
  assert.deepEqual(view.companions.map((companion) => companion.id), ["factory-release-lab"]);

  const lab = view.companions[0]!;
  assert.equal(lab.title, "Release Lab");
  assert.equal(lab.canonicalSource, "git:daymanondev/factory-release-lab:plugin");
  assert.equal(lab.sidebarLabel, "Release Lab");
  assert.equal(lab.sidebarIcon, "Rocket");
  assert.deepEqual(lab.capabilities, ["7-Phase Release Pipeline", "ASC & Google Play IAP Sync", "Signing & Firebase SHA Bridge", "Screenshot Studio"]);
  assert.ok(lab.tagline.length > 0, "the card's tagline is prose, not a blank");
  assert.ok(lab.description.length > 0, "the card's description is prose, not a blank");

  // The degraded arm: no daemon plugin list → every card is not_installed with
  // null install identity (spec §Implementation Decisions 2's unavailable default).
  for (const companion of view.companions) {
    assert.equal(companion.status, "not_installed");
    assert.equal(companion.enabled, false);
    assert.equal(companion.installKind, null);
    assert.equal(companion.installedSource, null);
    assert.equal(companion.currentRevision, null);
    assert.equal(companion.error, null);
  }
});

// ---- the companion fold (v0.0.17, ADR 0012 §2) ----------------------------------------------

// The fold is pure over the daemon's plugin.list entries (the DaemonAgentsInput
// precedent — surface-rpc.ts gathers, view.ts never calls the daemon), so its
// listed-state mapping is exercised directly; the snapshot seam carries the
// same join once the live lister lands (ticket 03).

test("companion fold: listed daemon plugins map onto the cards with install identity; strangers gain no card and absent entries degrade", () => {
  const folded = foldCompanions([
    // A non-companion plugin on the same daemon — never a card.
    { id: "paseo-factory", enabled: true, status: "running" },
    {
      id: "factory-release-lab",
      enabled: true,
      status: "running",
      installation: { identity: { kind: "git", remote: "https://github.com/daymanondev/factory-release-lab", pluginPath: "plugin" }, currentRevision: "abc1234def5678" },
    },
  ]);
  assert.equal(folded.length, 1, "the catalog fixes the card count");

  const lab = folded[0]!;
  assert.equal(lab.title, "Release Lab");
  assert.equal(lab.status, "running");
  assert.equal(lab.enabled, true);
  assert.equal(lab.installKind, "git");
  assert.equal(lab.installedSource, "https://github.com/daymanondev/factory-release-lab");
  assert.equal(lab.currentRevision, "abc1234def5678");
  assert.equal(lab.error, null);

  const dirFolded = foldCompanions([
    {
      id: "factory-release-lab",
      enabled: false,
      status: "disabled",
      installation: { identity: { kind: "directory", path: "/Users/dev/code/factory-release-lab" } },
    },
  ]);
  const dirLab = dirFolded[0]!;
  assert.equal(dirLab.status, "disabled");
  assert.equal(dirLab.enabled, false);
  assert.equal(dirLab.installKind, "directory");
  assert.equal(dirLab.installedSource, "/Users/dev/code/factory-release-lab");
  assert.equal(dirLab.currentRevision, null, "no revision anywhere on the entry → null, never a fabricated sha");
  assert.equal(dirLab.error, null);
});

test("companion fold: failed carries the daemon error, npm names its package, revision falls back to the legacy commit", () => {
  const folded = foldCompanions([
    {
      id: "factory-release-lab",
      enabled: true,
      status: "failed",
      error: "entry point factory.mjs missing",
      commit: "deadbee",
      installation: { identity: { kind: "npm", packageName: "@daymanondev/factory-release-lab", pluginPath: "." } },
    },
  ]);
  const lab = folded[0]!;
  assert.equal(lab.status, "failed");
  assert.equal(lab.installKind, "npm", "the install identity's kind is the truth — the legacy source enum has no npm arm");
  assert.equal(lab.installedSource, "@daymanondev/factory-release-lab");
  assert.equal(lab.currentRevision, "deadbee", "installation.currentRevision wins; the legacy commit fills when absent");
  assert.equal(lab.error, "entry point factory.mjs missing");

  // An absent catalog entry degrades to not_installed even when the list itself answered.
  const emptyFolded = foldCompanions([]);
  const missingLab = emptyFolded[0]!;
  assert.equal(missingLab.status, "not_installed");
  assert.equal(missingLab.enabled, false);
  assert.equal(missingLab.installKind, null);
  assert.equal(missingLab.installedSource, null);
  assert.equal(missingLab.currentRevision, null);
  assert.equal(missingLab.error, null);
});

test("snapshot: the companions fold joins the live daemon plugin list — running and disabled carry their install identity", async (t) => {
  const { handlers, home, pluginListHomes } = makeSurface(
    t,
    [],
    [
      // A non-companion plugin on the same daemon — never a card.
      { id: "paseo-factory", path: "/plugins/paseo-factory", enabled: true, status: "running" },
      {
        id: "factory-release-lab",
        path: "/plugins/factory-release-lab",
        enabled: false,
        status: "disabled",
        installation: { identity: { kind: "directory", path: "/Users/dev/code/factory-release-lab" } },
      },
    ],
  );
  const snap = await handlers.snapshot({});
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(pluginListHomes, [home], "the list call targets strictly the surface's home — trial and production never cross-contaminate");

  const lab = snap.view.companions.find((companion) => companion.id === "factory-release-lab")!;
  assert.equal(lab.status, "disabled");
  assert.equal(lab.enabled, false);
  assert.equal(lab.installKind, "directory");
  assert.equal(lab.installedSource, "/Users/dev/code/factory-release-lab");
  assert.equal(lab.currentRevision, null);
  assert.equal(lab.error, null);
});

test("snapshot: a failed companion carries the daemon's error and npm identity; an unlisted companion degrades to not_installed", async (t) => {
  const { handlers } = makeSurface(t, [], [
    {
      id: "factory-release-lab",
      path: "/plugins/factory-release-lab",
      enabled: true,
      status: "failed",
      error: "missing requirement: store release manifest",
      commit: "legacy0001",
      installation: { identity: { kind: "npm", packageName: "@daymanondev/factory-release-lab", pluginPath: "." } },
    },
  ]);
  const snap = await handlers.snapshot({});
  assert.ok(snap.ok, snap.ok ? "" : snap.error);

  const lab = snap.view.companions.find((companion) => companion.id === "factory-release-lab")!;
  assert.equal(lab.status, "failed");
  assert.equal(lab.error, "missing requirement: store release manifest", "the daemon's error string rides the card (spec §User Story 10)");
  assert.equal(lab.installKind, "npm", "the install identity's kind is the truth — the legacy source enum has no npm arm");
  assert.equal(lab.installedSource, "@daymanondev/factory-release-lab");
  assert.equal(lab.currentRevision, "legacy0001", "installation.currentRevision wins; the legacy commit fills when absent");
});

test("snapshot: an unavailable daemon plugin list degrades to the all-not_installed default — never a refusal", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fakeDaemon([]).daemon,
    listPlugins: async () => ({ ok: false, reason: "no daemon is running at this home" }),
  });
  const snap = await handlers.snapshot({});
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(
    snap.view.companions.map((companion) => [companion.id, companion.status]),
    [
      ["factory-release-lab", "not_installed"],
    ],
    "the degrade law — an unavailable list folds every catalog entry to not_installed (spec §Implementation Decisions 2)",
  );
});

test("snapshot: the status fold reaches the KPI counts — running, needs-human, accepted, red", async (t) => {
  const { stateDir, factory, handlers } = makeSurface(t);
  // T-run: an open attempt (claim without report).
  factory.ledger.append({ event: "contract_set", task: "T-RUN", workspace: "/w", gate: "true", artifact: "a" });
  factory.ledger.append({ event: "claim_reported", task: "T-RUN", attempt: 1, sha: "s" });
  // T-stuck: a needs_human as the latest state marker.
  factory.ledger.append({ event: "contract_set", task: "T-STUCK", workspace: "/w2", gate: "true", artifact: "a" });
  factory.ledger.append({ event: "repoke_dispatched", task: "T-STUCK", agent: "ag" });
  factory.ledger.append({ event: "needs_human", task: "T-STUCK", reason: "silent-after-repoke", evidence: { denial: 2, repoke: 1 } });
  // T-done: accepted.
  factory.ledger.append({ event: "contract_set", task: "T-DONE", workspace: "/w3", gate: "true", artifact: "a" });
  factory.ledger.append({ event: "claim_reported", task: "T-DONE", attempt: 1, sha: "s" });
  factory.ledger.append({ event: "gate_finished", task: "T-DONE", attempt: 1, exit: 0, verdict: "green", note: "" });
  factory.ledger.append({ event: "report_written", task: "T-DONE", attempt: 1, path: "/r" });
  factory.ledger.append({ event: "attempt_accepted", task: "T-DONE", attempt: 1, accepted_by: "owner" });
  // T-red: latest verdict red.
  factory.ledger.append({ event: "contract_set", task: "T-RED", workspace: "/w4", gate: "true", artifact: "a" });
  factory.ledger.append({ event: "claim_reported", task: "T-RED", attempt: 1, sha: "s" });
  factory.ledger.append({ event: "gate_finished", task: "T-RED", attempt: 1, exit: 1, verdict: "red", note: "fail" });
  factory.ledger.append({ event: "report_written", task: "T-RED", attempt: 1, path: "/r" });
  // T-respawn: attempt 1 red, then respawn_dispatched landed with no verdict since → running.
  factory.ledger.append({ event: "contract_set", task: "T-RESPAWN", workspace: "/w5", gate: "true", artifact: "a" });
  factory.ledger.append({ event: "claim_reported", task: "T-RESPAWN", attempt: 1, sha: "s" });
  factory.ledger.append({ event: "gate_finished", task: "T-RESPAWN", attempt: 1, exit: 1, verdict: "red", note: "fail" });
  factory.ledger.append({ event: "report_written", task: "T-RESPAWN", attempt: 1, path: "/r" });
  factory.ledger.append({ event: "respawn_dispatched", task: "T-RESPAWN", provider: "pi/zai/glm-5.3", died_agent: "ag1" });

  const snap = await handlers.snapshot({});
  assert.ok(snap.ok);
  assert.deepEqual(
    { needsHuman: snap.view.kpis.needsHuman, running: snap.view.kpis.running, accepted: snap.view.kpis.accepted, readyToAccept: snap.view.kpis.readyToAccept },
    { needsHuman: 1, running: 2, accepted: 1, readyToAccept: 0 },
  );
});

// ---- the Owner acts (in-process single writer) --------------------------------------------

test("lanes.set: writes lanes.json, syncs a live supervisor's model and thinking level, refuses invalid values", async (t) => {
  const { stateDir, handlers, modelSyncs, thinkingSyncs } = makeSurface(t, [
    { id: "agent-sup-1", labels: { seat: "supervisor" }, provider: "pi/zai/glm-5.3" },
  ]);
  const reply = await handlers.lanesSet({ lane: "supervisor", value: "claude/opus-4-8" });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.lanes.supervisor, "claude/opus-4-8");
  const reread = loadLanes(stateDir);
  assert.ok(reread.ok && reread.lanes.supervisor === "claude/opus-4-8", "lanes.json is the config of record");
  assert.deepEqual(JSON.parse(readFileSync(lanesPath(stateDir), "utf8")), { supervisor: "claude/opus-4-8" }, "a lane-card save persists only the lane it names — defaults never materialize");
  assert.deepEqual(modelSyncs, [{ agentId: "agent-sup-1", model: "opus-4-8" }], "the live supervisor's modelId (stripped of provider prefix) was synced");
  assert.deepEqual(thinkingSyncs, [], "no thinking suffix means no thinking sync call");

  const withThinking = await handlers.lanesSet({ lane: "supervisor", value: "pi/zcode/glm-5.3:max" });
  assert.ok(withThinking.ok, withThinking.ok ? "" : withThinking.error);
  assert.equal(withThinking.lanes.supervisor, "pi/zcode/glm-5.3:max");
  assert.deepEqual(modelSyncs[1], { agentId: "agent-sup-1", model: "zcode/glm-5.3" });
  assert.deepEqual(thinkingSyncs, [{ agentId: "agent-sup-1", thinkingOptionId: "max" }], "a :thinking suffix live-syncs the thinking option too");

  // No live supervisor → the sync is skipped, named, never a failure.
  const skipped = await handlers.lanesSet({ lane: "worker", value: "copilot/gpt-5.4" });
  assert.ok(skipped.ok);
  assert.match(skipped.modelSync, /skipped/);
  assert.equal(modelSyncs.length, 2);
  assert.deepEqual(
    JSON.parse(readFileSync(lanesPath(stateDir), "utf8")),
    { supervisor: "pi/zcode/glm-5.3:max", worker: "copilot/gpt-5.4" },
    "the second single-lane save keeps the first named lane and adds nothing else",
  );

  const bad = await handlers.lanesSet({ lane: "watch", value: "auto" });
  assert.ok(!bad.ok);
  assert.equal(bad.code, "invalid-lane");
  const unchanged = loadLanes(stateDir);
  assert.ok(unchanged.ok && unchanged.lanes.watch === "pi/zcode/glm-5.3", "a refused set leaves the file untouched");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(lanesPath(stateDir), "utf8"))).sort(), ["supervisor", "worker"]);
});

// ---- the per-Project seat bridges (v0.0.14, ADR 0010 §1–§2) ---------------------------------

test("supervisor.ensure: seats the agent AT the project root — no AGENTS.md write, labels, lane, bootstrap — and dispatches", async (t) => {
  const { home, handlers, fake, stateDir } = makeSurface(t, []);
  const project = makeProject(t, "ensure-sup");
  writeLanes(stateDir, { supervisor: "copilot/gpt-5.4" });

  const reply = await handlers.supervisorEnsure({ projectRoot: project.root, message: "Check the T1 verdict." });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.created, true);
  assert.match(reply.agentId, /agent-created-/);
  assert.equal(reply.projectRoot, project.root);
  assert.equal(reply.slug, project.slug);

  // The ADR 0010 §1 law: nothing under <project-root> is ever written — the
  // role rides the create's system prompt + bootstrap, and the repo's own
  // AGENTS.md / CLAUDE.md load natively.
  assert.equal(existsSync(join(project.root, "AGENTS.md")), false, "<project-root>/AGENTS.md is never written");
  assert.equal(existsSync(join(project.root, "CLAUDE.md")), false, "<project-root>/CLAUDE.md is never written");
  assert.equal(existsSync(join(dirname(home), `${basename(home)}-supervisor`)), false, "the retired <home>-supervisor folder stays retired");

  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0]!.config.provider, "copilot/gpt-5.4", "spawned under the configured supervisor lane");
  assert.deepEqual(fake.created[0]!.labels, { seat: "supervisor", project: project.slug }, "the seat + project labels are how every later ensure finds it");
  assert.equal(fake.created[0]!.title, "Supervisor");
  assert.equal(fake.created[0]!.cwd, project.root, "the seat stands at cwd = <project-root>");
  assert.equal(fake.created[0]!.prompt, undefined, "seat creation is silent — no bootstrap prompt inside agents.create (v0.0.28, ADR 0018 §2)");
  // v0.6.1 (ADR 0057 §5): an explicit first message to a fresh seat carries the
  // Seat kickoff packet with it — the dispatch rides the same first turn.
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0]!.agentId, reply.agentId);
  assert.match(fake.sent[0]!.text, /\[paseo-factory seat kickoff packet · role=supervisor/);
  assert.ok(fake.sent[0]!.text.endsWith("Check the T1 verdict."));

  // The durable registration records the slug→root + seat id.
  const registration = readProjectRegistration(stateDir, project.slug);
  assert.equal(registration?.root, project.root);
  assert.equal(registration?.supervisor, reply.agentId);
});

test("supervisor.ensure: an existing live seat for the Project is reused, not duplicated; other Projects' seats are not", async (t) => {
  const project = makeProject(t, "reuse-sup");
  const other = makeProject(t, "other-sup");
  const { handlers, fake } = makeSurface(t, [
    { id: "agent-sup-9", labels: { seat: "supervisor", project: project.slug }, title: "Supervisor (paseo-factory)" },
  ]);
  const reply = await handlers.supervisorEnsure({ projectRoot: project.root, message: "Status?" });
  assert.ok(reply.ok);
  assert.equal(reply.created, false);
  assert.equal(reply.agentId, "agent-sup-9");
  assert.equal(fake.created.length, 0, "no second supervisor while one lives");
  assert.deepEqual(fake.sent, [{ agentId: "agent-sup-9", text: "Status?" }]);

  // A different Project's supervisor is a different seat: ensure creates its own.
  const otherReply = await handlers.supervisorEnsure({ projectRoot: other.root });
  assert.ok(otherReply.ok, otherReply.ok ? "" : otherReply.error);
  assert.equal(otherReply.created, true, "each Project seats its own supervisor");
  assert.notEqual(otherReply.agentId, "agent-sup-9");
});

test("supervisor.ensure: a projectRoot git cannot answer for is a named refusal", async (t) => {
  const { handlers } = makeSurface(t);
  const outside = makeTempDir();
  disposeDir(t, outside);
  const reply = await handlers.supervisorEnsure({ projectRoot: outside });
  assert.ok(!reply.ok);
  assert.equal(reply.code, "unknown-project");
});

// ---- the native-picker seats (v0.0.27, ADR 0017 §2) -----------------------------------------

test("snapshot: a native unlabeled factory-supervisor session bound in project.json renders its live state and stays revocable — never a vacant hint (v0.0.27, ADR 0017 §2)", async (t) => {
  const project = makeProject(t, "native-snap");
  const other = makeProject(t, "native-snap-other");
  const { stateDir, handlers, stopped, fake } = makeSurface(t, [
    // The native New Chat path: the user's message is the title, labels stay
    // empty, and only the session_open binding names the seat.
    { id: "native-sup-1", provider: "factory-supervisor", title: "Hãy xây dựng một tựa game 3D", cwd: project.root },
    { id: "neighbor-sup", provider: "factory-supervisor", title: "a neighbor chat", cwd: other.root },
  ]);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "native-sup-1" });

  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.ok(snap.view.supervisor !== null && snap.view.supervisor.id === "native-sup-1", "the bound native session is the Project's supervisor");
  assert.equal(snap.view.supervisor.seat, "supervisor", "the recognized seat rides the AgentView the Header and Seat Graph render");
  assert.ok(snap.view.agents.some((agent) => agent.id === "native-sup-1"), "the native session is in scope as an agent card");
  assert.equal(snap.view.agents.some((agent) => agent.id === "neighbor-sup"), false, "a neighbor Project's native seat stays out");

  const revoked = await handlers.supervisorRevoke({ projectRoot: project.root });
  assert.ok(revoked.ok, revoked.ok ? "" : revoked.error);
  assert.equal(revoked.agentId, "native-sup-1");
  assert.deepEqual(stopped, ["native-sup-1"], "Revoke finds the native session by identity");
  assert.deepEqual(fake.archived, ["native-sup-1"], "then archives it");
});

test("supervisor.ensure: a project.json-bound factory-supervisor session is the Project's seat — never duplicated, retired, or displaced (v0.0.27, ADR 0017 §2)", async (t) => {
  const project = makeProject(t, "native-ensure");
  const { stateDir, handlers, fake } = makeSurface(t, [
    { id: "native-sup-1", provider: "factory-supervisor", title: "any first message", cwd: project.root },
  ]);
  writeLanes(stateDir, { supervisor: "opencode/opencode/glm-5.1" });
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "native-sup-1" });

  const reply = await handlers.supervisorEnsure({ projectRoot: project.root });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.created, false, "the native session is reused as the Project's supervisor");
  assert.equal(reply.agentId, "native-sup-1");
  assert.equal(fake.created.length, 0, "no duplicate supervisor is spawned under the raw lane");
  assert.deepEqual(fake.archived, [], "the user's live native chat is never archived as an 'unhealthy' seat over a factory-* provider id");
  assert.equal(readProjectRegistration(stateDir, project.slug)?.supervisor, "native-sup-1", "the project.json binding is not displaced");
});

test("supervisor.revoke: stops and archives the Project's supervisor; none is a named refusal", async (t) => {
  const project = makeProject(t, "revoke-sup");
  const { handlers, stopped, fake } = makeSurface(t, [{ id: "agent-sup-9", labels: { seat: "supervisor", project: project.slug } }]);
  const reply = await handlers.supervisorRevoke({ projectRoot: project.root });
  assert.ok(reply.ok);
  assert.equal(reply.agentId, "agent-sup-9");
  assert.deepEqual(stopped, ["agent-sup-9"], "cancel first");
  assert.deepEqual(fake.archived, ["agent-sup-9"], "then archive");

  const none = await handlers.supervisorRevoke({ projectRoot: project.root });
  assert.ok(!none.ok);
  assert.equal(none.code, "no-supervisor");
});

test("v0.6.1 (ADR 0057 §4): Supervisor cross-family changes are refused until its handoff runtime is available", async (t) => {
  const project = makeProject(t, "lanes-sup-unparented");
  const agents: FakeAgent[] = [
    { id: "agent-sup-x", labels: { seat: "supervisor", project: project.slug }, provider: "pi/zai/glm-5.3" },
    { id: "agent-lead-x", labels: { seat: "lead", project: project.slug }, provider: "pi/zai/glm-5.3" },
  ];
  const { stateDir, handlers, stopped, fake } = makeSurface(t, agents);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "agent-sup-x", lead: "agent-lead-x" });

  const retired = await handlers.lanesSet({ lane: "supervisor", value: "claude/opus-4-8", projectRoot: project.root });
  assert.ok(retired.ok, retired.ok ? "" : retired.error);
  assert.match(retired.modelSync, /refused.*previous lane is restored/);
  assert.deepEqual(stopped, []);
  assert.deepEqual(fake.archived, []);
  assert.ok(agents.some((agent) => agent.id === "agent-lead-x"), "the unparented Lead stays live — no cascade can reach it");
  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.lead, "agent-lead-x", "the Lead keeps its binding through the Supervisor swap");
  assert.equal(reg?.supervisor, "agent-sup-x");
});

test("v0.6.1 (ADR 0057 §4): replacing a Supervisor whose live Lead is parented to it releases it — archived only after that Lead's next handoff, and the record survives a restart", async (t) => {
  const project = makeProject(t, "released-sup");
  const agents: FakeAgent[] = [
    { id: "agent-sup-parent", labels: { seat: "supervisor", project: project.slug }, provider: "pi/zai/glm-5.3" },
    { id: "agent-lead-parented", labels: { seat: "lead", project: project.slug }, provider: "pi/zai/glm-5.3", parentAgentId: "agent-sup-parent" },
  ];
  const { stateDir, home, factory, handlers, fake, stopped } = makeSurface(t, agents);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "agent-sup-parent", lead: "agent-lead-parented" });

  // (1) A direct revoke with a parented live Lead: the binding clears but the
  // old Supervisor is RELEASED, never archived — a Paseo archive would
  // cascade onto the pre-v0.6.1 parented Lead.
  const released = await handlers.supervisorRevoke({ projectRoot: project.root });
  assert.ok(released.ok, released.ok ? "" : released.error);
  assert.equal(released.agentId, "agent-sup-parent");
  assert.equal(stopped.length, 0, "a released Supervisor is never cancelled");
  assert.equal(fake.archived.length, 0, "a released Supervisor is never archived");
  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.supervisor, undefined, "the Supervisor binding clears");
  assert.equal(reg?.releasedSupervisors?.length, 1, "the release is recorded in Project state");
  assert.equal(reg?.releasedSupervisors?.[0]?.agentId, "agent-sup-parent", "the release is recorded in Project state");
  assert.equal(reg?.releasedSupervisors?.[0]?.waitingOnLead, "agent-lead-parented", "with the Lead id it waits on");
  assert.ok(typeof reg?.releasedSupervisors?.[0]?.releasedAt === "string", "and a release timestamp");
  assert.ok(agents.some((agent) => agent.id === "agent-lead-parented"), "the parented Lead stays live");
  assert.ok(agents.some((agent) => agent.id === "agent-sup-parent"), "the released old Supervisor stays live too");

  // (2) The seat is vacant: a Supervisor ensure creates a fresh seat and the
  // duplicate sweep never archives the released old one.
  const ensured = await handlers.supervisorEnsure({ projectRoot: project.root });
  assert.ok(ensured.ok, ensured.ok ? "" : ensured.error);
  assert.equal(ensured.created, true, "the released Supervisor is not the seat — a fresh one is created");
  assert.equal(ensured.agentId, "agent-created-1");
  assert.equal(fake.archived.length, 0, "the duplicate sweep never archives the released Supervisor");
  assert.ok(agents.some((agent) => agent.id === "agent-sup-parent"), "the released Supervisor survives the new seat's sweep");

  // (3) A plugin restart (a fresh handlers instance over the same stateDir):
  // the release record survives on disk.
  const restarted = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fake.daemon,
    stopAgent: async () => ({ ok: true }),
  });
  assert.equal(readProjectRegistration(stateDir, project.slug)?.releasedSupervisors?.[0]?.agentId, "agent-sup-parent");

  // (4) The parented Lead's own handoff archives it (the Lead retire door the
  // handoff rides): the waiting record fires, then clears.
  const rotated = await restarted.leadRotate({ projectRoot: project.root });
  assert.ok(rotated.ok, rotated.ok ? "" : rotated.error);
  assert.ok(fake.archived.includes("agent-lead-parented"), "the Lead archives through its own handoff door");
  assert.ok(fake.archived.includes("agent-sup-parent"), "the released Supervisor archives once its Lead is archived");
  assert.equal(readProjectRegistration(stateDir, project.slug)?.releasedSupervisors, undefined, "the waiting record clears after the archive");
  assert.equal(readProjectRegistration(stateDir, project.slug)?.lead, undefined, "the Lead binding cleared with the rotation");
});

test("v0.6.1 review fix: two duplicate Supervisors each parented to a live Lead both release — the records accumulate, and each settles on its own Lead", async (t) => {
  const project = makeProject(t, "released-sup-duplicate");
  const agents: FakeAgent[] = [
    { id: "agent-sup-a", labels: { seat: "supervisor", project: project.slug }, provider: "pi/zai/glm-5.3" },
    { id: "agent-sup-b", labels: { seat: "supervisor", project: project.slug }, provider: "pi/zai/glm-5.3" },
    { id: "agent-lead-a", labels: { seat: "lead", project: project.slug }, provider: "pi/zai/glm-5.3", parentAgentId: "agent-sup-a" },
    { id: "agent-lead-b", labels: { seat: "lead", project: project.slug }, provider: "pi/zai/glm-5.3", parentAgentId: "agent-sup-b" },
  ];
  const { stateDir, home, factory, handlers, fake } = makeSurface(t, agents);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "agent-sup-a", lead: "agent-lead-a" });

  // The duplicate-supervisor anomaly (the state the ensure sweep normally
  // prevents): the revoke loop visits BOTH live Supervisors, and each has its
  // own parented live Lead.
  const released = await handlers.supervisorRevoke({ projectRoot: project.root });
  assert.ok(released.ok, released.ok ? "" : released.error);
  assert.deepEqual(released.releasedAgentIds.sort(), ["agent-sup-a", "agent-sup-b"], "both duplicates release");
  const reg = readProjectRegistration(stateDir, project.slug);
  const byAgent = new Map((reg?.releasedSupervisors ?? []).map((record) => [record.agentId, record]));
  assert.equal(byAgent.get("agent-sup-a")?.waitingOnLead, "agent-lead-a", "the first release survives the second write");
  assert.equal(byAgent.get("agent-sup-b")?.waitingOnLead, "agent-lead-b", "the second release is recorded beside it");
  assert.equal(fake.archived.length, 0, "neither released Supervisor is archived while its Lead lives");
  assert.ok(agents.every((agent) => agents.includes(agent)), "all four agents stay live");

  // A restart keeps the accumulated list — no record was lost to an overwrite.
  const restarted = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fake.daemon,
    stopAgent: async () => ({ ok: true }),
  });

  // Each release settles on its OWN Lead: archiving Lead B (an outside-style
  // archive through the settle door) archives only Supervisor B; Lead A's
  // release stands until Lead A archives too.
  await restarted.settleReleasedSupervisor({ slug: project.slug, leadAgentId: "agent-lead-b" });
  assert.ok(fake.archived.includes("agent-sup-b"), "Supervisor B settles once its own Lead is archived");
  assert.ok(!fake.archived.includes("agent-sup-a"), "Supervisor A does not settle on Lead B's archive");
  const afterB = new Map((readProjectRegistration(stateDir, project.slug)?.releasedSupervisors ?? []).map((record) => [record.agentId, record]));
  assert.ok(afterB.has("agent-sup-a"), "Supervisor A's record stands after B settles");
  assert.ok(!afterB.has("agent-sup-b"), "Supervisor B's record cleared");

  await restarted.settleReleasedSupervisor({ slug: project.slug, leadAgentId: "agent-lead-a" });
  assert.ok(fake.archived.includes("agent-sup-a"), "Supervisor A settles once its own Lead archives");
  assert.equal(readProjectRegistration(stateDir, project.slug)?.releasedSupervisors, undefined, "the release list empties after both settle");
  assert.ok(fake.archived.indexOf("agent-sup-b") < fake.archived.indexOf("agent-sup-a"), "each settle fires in its own Lead's order");
});

test("supervisor.revoke without a projectRoot: one live supervisor is the legacy global act; two or more is a named refusal", async (t) => {
  const project = makeProject(t, "global-sup-a");
  const other = makeProject(t, "global-sup-b");
  const { handlers, stopped, fake } = makeSurface(t, [
    { id: "agent-sup-a", labels: { seat: "supervisor", project: project.slug } },
    { id: "agent-sup-b", labels: { seat: "supervisor", project: other.slug } },
  ]);

  const ambiguous = await handlers.supervisorRevoke({});
  assert.ok(!ambiguous.ok);
  assert.equal(ambiguous.code, "ambiguous-supervisor", "the global act refuses to pick between Projects' seats");
  assert.match(ambiguous.error, /pass projectRoot/);
  assert.match(ambiguous.error, new RegExp(project.slug));
  assert.match(ambiguous.error, new RegExp(other.slug));
  assert.deepEqual(stopped, [], "neither seat was touched");
  assert.deepEqual(fake.archived, [], "nothing was archived");

  // The single-supervisor case keeps the legacy global act working.
  const single = makeSurface(t, [{ id: "agent-sup-solo", labels: { seat: "supervisor", project: project.slug } }]);
  const legacy = await single.handlers.supervisorRevoke({});
  assert.ok(legacy.ok, legacy.ok ? "" : legacy.error);
  assert.equal(legacy.agentId, "agent-sup-solo");
  assert.deepEqual(single.stopped, ["agent-sup-solo"]);
  assert.deepEqual(single.fake.archived, ["agent-sup-solo"]);
});

test("lead.ensure: seats the Lead at the project root under lanes.lead with the Lead skill footer", async (t) => {
  const { stateDir, handlers, fake } = makeSurface(t, []);
  const project = makeProject(t, "ensure-lead");
  writeLanes(stateDir, { lead: "claude/opus-4-8" });

  const reply = await handlers.leadEnsure({ projectRoot: project.root, message: "Split the directive." });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.created, true);
  assert.equal(reply.slug, project.slug);
  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0]!.config.provider, "claude/opus-4-8", "spawned under the configured lead lane");
  assert.equal(fake.created[0]!.cwd, project.root);
  assert.deepEqual(fake.created[0]!.labels, { seat: "lead", project: project.slug });
  assert.equal(fake.created[0]!.title, "Lead");
  assert.equal(fake.created[0]!.prompt, undefined, "seat creation is silent — no bootstrap prompt inside agents.create (v0.0.28, ADR 0018 §2)");
  assert.deepEqual(fake.sent, [{ agentId: reply.agentId, text: "Split the directive." }]);

  // An existing Lead is reused (find-or-create).
  const reuse = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(reuse.ok);
  assert.equal(reuse.created, false);
  assert.equal(fake.created.length, 1);
});

test("lead.rotate: cancels + archives the active Lead and clears its registration; none is a named refusal", async (t) => {
  const project = makeProject(t, "rotate-lead");
  const { stateDir, handlers, stopped, fake } = makeSurface(t, [{ id: "agent-lead-4", labels: { seat: "lead", project: project.slug } }]);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "agent-lead-4" });

  const reply = await handlers.leadRotate({ projectRoot: project.root });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.agentId, "agent-lead-4");
  assert.deepEqual(stopped, ["agent-lead-4"], "cancel first");
  assert.deepEqual(fake.archived, ["agent-lead-4"], "then archive — the next dispatch starts a fresh Lead");
  assert.equal(readProjectRegistration(stateDir, project.slug)?.lead, undefined, "the registration forgets the retired Lead");

  const none = await handlers.leadRotate({ projectRoot: project.root });
  assert.ok(!none.ok);
  assert.equal(none.code, "no-lead");
});

test("lanes.set: a project-scoped seat save follows the Live-Seat Transition Law — same family syncs in place, an unwired family-change handoff preserves the live Lead (v0.0.38, ADR 0026 §3/§4)", async (t) => {
  const project = makeProject(t, "lanes-lead");
  const { stateDir, handlers, modelSyncs, thinkingSyncs, stopped, fake, leadRetired } = makeSurface(t, [
    { id: "agent-lead-2", labels: { seat: "lead", project: project.slug }, provider: "pi/zai/glm-5.3" },
  ]);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "agent-lead-2" });

  // Same provider family (pi → pi): the live Lead's model updates in place —
  // no stop, no archive, the session and its conversation survive.
  const inPlace = await handlers.lanesSet({ lane: "lead", value: "pi/zcode/glm-5.3:max", projectRoot: project.root });
  assert.ok(inPlace.ok, inPlace.ok ? "" : inPlace.error);
  assert.equal(inPlace.lanes.lead, "pi/zcode/glm-5.3:max");
  assert.match(inPlace.modelSync, /applied — agent agent-le.*in place/);
  assert.deepEqual(modelSyncs, [{ agentId: "agent-lead-2", model: "zcode/glm-5.3" }], "the live Lead's modelId (provider prefix stripped) was synced");
  assert.deepEqual(thinkingSyncs, [{ agentId: "agent-lead-2", thinkingOptionId: "max" }]);
  assert.deepEqual(stopped, [], "a same-family change never cancels the live session");
  assert.deepEqual(fake.archived, [], "a same-family change never archives the live session");

  // The save landed in the Project's override file alone — the machine table
  // was never seeded, so a project-scoped save must not materialize it.
  assert.equal(existsSync(lanesPath(stateDir)), false, "a project-scoped save never materializes machine lanes");
  const override = JSON.parse(readFileSync(join(stateDir, "projects", project.slug, "lanes.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(override, { lead: "pi/zcode/glm-5.3:max" });

  // Cross provider family (pi → claude): the live Lead retires through the
  // leadRotate door — cancel + archive, the registration binding clears, and
  // onLeadRetired fires so queued Lead mail requeues for the next Lead.
  writeFileSync(
    join(stateDir, "projects", project.slug, "mailbox.jsonl"),
    `${JSON.stringify({ id: "mail-1", from: "owner", text: "queued directive", state: "queued" })}\n`,
  );
  const retired = await handlers.lanesSet({ lane: "lead", value: "claude/opus-4-8", projectRoot: project.root });
  assert.ok(retired.ok, retired.ok ? "" : retired.error);
  assert.equal(retired.lanes.lead, "pi/zcode/glm-5.3:max", "unavailable handoff restores the previous lane");
  assert.match(retired.modelSync, /refused.*handoff unavailable/);
  assert.deepEqual(stopped, []);
  assert.deepEqual(fake.archived, []);
  assert.equal(readProjectRegistration(stateDir, project.slug)?.lead, "agent-lead-2");
  assert.deepEqual(leadRetired, []);
  assert.equal(modelSyncs.length, 1, "no model push ever lands on a session whose adapter family changed");
  assert.ok(existsSync(join(stateDir, "projects", project.slug, "mailbox.jsonl")), "the queued Lead mail file survives the rotation");

  // No live Lead → skipped, named.
  const other = makeProject(t, "lanes-lead-other");
  const skipped = await handlers.lanesSet({ lane: "lead", value: "copilot/gpt-5.4", projectRoot: other.root });
  assert.ok(skipped.ok);
  assert.match(skipped.modelSync, /skipped — no live lead agent for project/);
  assert.equal(modelSyncs.length, 1);
});

test("snapshot: a projectRoot scopes lanes, seats, and the task counts to the Project — no Project list rides the view", async (t) => {
  const project = makeProject(t, "snap-a");
  const other = makeProject(t, "snap-b");
  const { stateDir, factory, handlers } = makeSurface(t, [
    { id: "agent-sup-1", labels: { seat: "supervisor", project: project.slug }, seqEnd: 41, cwd: project.root },
    { id: "agent-lead-1", labels: { seat: "lead", project: project.slug }, cwd: project.root },
    { id: "agent-other-sup", labels: { seat: "supervisor", project: other.slug }, cwd: other.root },
  ]);
  // A project override lane so the scoped snapshot proves the merge.
  writeLanes(stateDir, { worker: "copilot/gpt-5.4" });
  saveLanes(stateDir, { supervisor: "claude/opus-4-8" }, project.slug);
  // Two tasks: one contracted inside the project, one outside.
  seedGreenTask(factory, stateDir, "IN1", join(project.root, "pkg"));
  seedGreenTask(factory, stateDir, "OUT1", join(other.root, "pkg"));

  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  const view = snap.view;
  assert.equal(view.version, 5);
  assert.deepEqual(view.project, {
    slug: project.slug,
    name: basename(project.root),
    root: project.root,
    commonDir: join(project.root, ".git"),
    supervisorId: "agent-sup-1",
    leadId: "agent-lead-1",
  });
  assert.equal(view.lanes.supervisor, "claude/opus-4-8", "the Project override lane wins");
  assert.equal(view.lanes.worker, "copilot/gpt-5.4", "the machine table fills the rest");
  assert.ok(view.supervisor !== null && view.supervisor.id === "agent-sup-1", "the Project's supervisor is the snapshot's supervisor");
  assert.ok(view.lead !== null && view.lead.id === "agent-lead-1", "the Project's Lead rides the snapshot");
  assert.equal(view.agents.some((agent) => agent.id === "agent-other-sup"), false, "other Projects' seats stay out");
  assert.equal(view.kpis.readyToAccept, 1, "only in-Project tasks count");

  // Unscoped: the global view, every task and every seat.
  const global = await handlers.snapshot({});
  assert.ok(global.ok);
  assert.equal(global.view.project, null);
  assert.ok(global.view.supervisor !== null, "the global view still finds a supervisor");
  assert.equal("projects" in global.view, false, "no all-projects fold rides the unscoped view");

  // An unresolvable scope degrades to the global view, never a failure.
  const outside = join(makeTempDir(), "nonexistent-scope");
  const degraded = await handlers.snapshot({ projectRoot: outside });
  assert.ok(degraded.ok);
  assert.equal(degraded.view.project, null, "an unresolvable scope renders the global view");
});

// ---- the Lead telemetry join (v0.0.20, ADR 0013 §6, ticket 08) ------------------------------

test("snapshot: the Lead view carries the Lead-mark telemetry — lastUsage tokens, project.json rotationState, and the mailbox fold's queued count; other seats carry context but leave Lead state unset", async (t) => {
  const project = makeProject(t, "lead-telemetry");
  const { stateDir, handlers } = makeSurface(t, [
    { id: "agent-sup-t", labels: { seat: "supervisor", project: project.slug }, cwd: project.root },
    {
      id: "agent-lead-t",
      labels: { seat: "lead", project: project.slug },
      cwd: project.root,
      lastUsage: { contextWindowUsedTokens: 94_400, contextWindowMaxTokens: 200_000 },
    },
  ]);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "agent-lead-t", rotationState: "rotation_pending" });
  // The mailbox seed: three queued, one of them delivered — the count folds
  // the present (2 queued), never the history (3 events).
  const mailbox = join(stateDir, "projects", project.slug, "mailbox.jsonl");
  const first = enqueueLeadMail(mailbox, { from: "supervisor", kind: "directive", text: "Ship the roadmap." });
  enqueueLeadMail(mailbox, { from: "peer", kind: "verdict", task: "T1", text: "T1 is green." });
  enqueueLeadMail(mailbox, { from: "owner", kind: "directive", text: "One more." });
  deliverLeadMail(mailbox, { mailIds: [first.mailId], toAgentId: "agent-lead-t" });

  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.ok(snap.view.lead !== null && snap.view.lead.id === "agent-lead-t", "the Project's Lead rides the snapshot");
  const lead = snap.view.lead!;
  assert.equal(lead.contextUsedTokens, 94_400, "the live lastUsage used-tokens ride the Lead view");
  assert.equal(lead.contextMaxTokens, 200_000, "the live lastUsage max-tokens ride the Lead view");
  assert.equal(lead.rotationState, "rotation_pending", "project.json's rotationState rides the Lead view");
  assert.equal(lead.queuedMailCount, 2, "the mailbox fold's queued count rides the Lead view — a delivered item no longer counts");

  // Context is visible on every seat; rotation and queued Lead mail stay Lead-only.
  assert.ok(snap.view.supervisor !== null && snap.view.supervisor.id === "agent-sup-t");
  const supervisor = snap.view.supervisor!;
  assert.equal(supervisor.contextUsedTokens, null, "a seat without a reading remains unknown");
  assert.equal(supervisor.contextMaxTokens, null);
  assert.equal(supervisor.rotationState, undefined);
  assert.equal(supervisor.queuedMailCount, undefined);
  for (const agent of snap.view.agents) {
    if (agent.id === "agent-lead-t") continue;
    assert.equal(agent.contextUsedTokens, null, `agent ${agent.id} has unknown context`);
    assert.equal(agent.contextMaxTokens, null);
    assert.equal(agent.rotationState, undefined);
    assert.equal(agent.queuedMailCount, undefined);
  }
});

test("snapshot: a Lead with no usage, no rotation on record, and no mailbox degrades honestly — null tokens, no rotationState, zero queued", async (t) => {
  const project = makeProject(t, "lead-telemetry-bare");
  const { handlers } = makeSurface(t, [
    // No lastUsage from the daemon, no project.json, no mailbox.jsonl on disk.
    { id: "agent-lead-bare", labels: { seat: "lead", project: project.slug }, cwd: project.root },
  ]);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  const lead = snap.view.lead!;
  assert.equal(lead.contextUsedTokens, null, "no lastUsage → null, never a fabricated number");
  assert.equal(lead.contextMaxTokens, null);
  assert.equal(lead.rotationState, undefined, "no rotationState on record → the key stays unset (absent reads as normal)");
  assert.equal(lead.queuedMailCount, 0, "no mailbox yet → zero queued, still a number the card can trust");
});

// ---- historical Retro lines stay tolerated (v0.6.0 W4, ADR 0056) -----------------------------

test("snapshot: a Ledger holding historical retro_written lines still folds — the Retro is gone, its history is not", async (t) => {
  const { stateDir, factory, handlers } = makeSurface(t);
  seedGreenTask(factory, stateDir, "OLD1", "/w/old");
  factory.ledger.append({ event: "retro_written", model: "pi/zai/glm-5.3", outcome: "written", durationMs: 10, proposalsPath: join(stateDir, "retro-2026-10-01.md"), proposalCount: 2 });
  const snap = await handlers.snapshot({});
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.kpis.readyToAccept, 1, "the task fold is unaffected by the factory-level retro line");
  assert.equal("retro" in snap.view, false, "no Retro proposals ride the snapshot");
});

// ---- the role-contract layer (v0.0.14, ADR 0010 §1–§2/§6) ----------------------------------

/**
 * A fake operator home for the Pi harness-home seam (v0.0.16, ADR 0011): the
 * `<home>/.pi/agent` under it carries the operator's real-world contamination
 * — 21 interactive packages, a TUI extension, the `APPEND_SYSTEM.md`
 * auto-delegation rules, and an `mcp.json` with legacy `"auth": "oauth"`
 * strings — but seeded with defaults no real home could coincidentally match
 * (`fake-op`/`fake-model-9`/`fake-high`), so every assertion provably reads
 * this fake, never the real `~/.pi/agent`. `sessions/` is deliberately NOT
 * seeded: the provisioner's ensure must land inside this fake source.
 */
function makeFakeUserHome(t: TestContext): string {
  const home = makeTempDir("paseo-factory-fake-home-");
  disposeDir(t, home);
  const piAgent = join(home, ".pi", "agent");
  mkdirSync(join(piAgent, "extensions"), { recursive: true });
  writeFileSync(join(piAgent, "extensions", "cmux.ts"), "// tui extension\n");
  writeFileSync(join(piAgent, "APPEND_SYSTEM.md"), "# Auto-Delegation Rules\n");
  writeFileSync(join(piAgent, "SYSTEM.md"), "# global operator system\n");
  writeFileSync(join(piAgent, "auth.json"), '{"keys":{"zai":"sk-fake"}}');
  writeFileSync(join(piAgent, "models.json"), "{}");
  writeFileSync(
    join(piAgent, "settings.json"),
    JSON.stringify(
      {
        defaultProvider: "fake-op",
        defaultModel: "fake-model-9",
        defaultThinkingLevel: "fake-high",
        packages: [
          "npm:context-mode",
          "npm:pi-subagents",
          "npm:pi-powerline-footer",
          "npm:pi-mcp-adapter",
          "npm:pi-trees",
          "npm:pi-spell",
          "npm:pi-git-tools",
          ...Array.from({ length: 14 }, (_, i) => `npm:rpiv-${String(i + 1).padStart(2, "0")}`),
        ],
        quietStartup: false,
        defaultProjectTrust: "never",
        subagents: { oracle: { model: "fake-op/fake-model-8" } },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(piAgent, "mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          "legacy-http": { url: "https://x", auth: "oauth" },
          "stdio-ok": { command: "npx", args: ["-y", "mcp"] },
          "modern-oauth": { url: "https://y", auth: { provider: "anthropic" } },
        },
      },
      null,
      2,
    ),
  );
  return home;
}

/** The clean-room settings every session-bearing role home enforces (spec §Implementation Decisions 2). */
function cleanRoomSettings(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    defaultProvider: "fake-op",
    defaultModel: "fake-model-9",
    defaultThinkingLevel: "fake-high",
    packages: [],
    extensions: ["-builtin:llama.cpp", "-builtin:codemode", "-builtin:tool-search"],
    quietStartup: true,
    defaultProjectTrust: "always",
    ...extra,
  };
}


/** A real git repo to seat projects in — resolveProject needs a worktree git answers for. */
function makeProject(t: TestContext, name: string): { root: string; slug: string } {
  const root = makeTempDir();
  disposeDir(t, root);
  writeFileSync(join(root, "README.md"), `# ${name}\n`);
  gitCommitAll(root, `seed ${name}`);
  const project = resolveProject(root);
  assert.ok(project.ok, project.ok ? "" : project.reason);
  return { root: project.root, slug: project.slug };
}

test("roles: the seat contracts carry the role law and the 1-line skill trigger index footer", () => {
  const supervisor = renderSeatContract("supervisor", { root: "/w/repo", slug: "repo-abc123" });
  assert.match(supervisor, /Supervisor for this project \(repo-abc123, rooted at \/w\/repo\): sole Owner door/);
  assert.match(supervisor, /AGENTS\.md` or `<project-root>\/CONTEXT\.md/);
  assert.match(supervisor, /If paseo_factory MCP is absent, use the factory CLI fallback via factory --help\./);
  assert.match(supervisor, /paseo-factory role skills: grilling, domain-modeling$/);

  const lead = renderSeatContract("lead", { root: "/w/repo", slug: "repo-abc123" });
  assert.match(lead, /Lead for this project \(repo-abc123, rooted at \/w\/repo\)/);
  assert.match(lead, /lead_merge/);
  assert.match(lead, /If paseo_factory MCP is absent, use the factory CLI fallback via factory --help\./);
  assert.match(lead, /paseo-factory role skills: codebase-design, domain-modeling, tdd$/);

  const agent = renderAgentContract("T1", "repo-abc123");
  assert.match(agent, /task T1, project repo-abc123/);
  assert.match(agent, /Never edit `AGENTS\.md`\/`CLAUDE\.md`\/`CONTEXT\.md` unless in `Contract\.scope`/);
  // Topology-blind reporting boundary (ADR 0069): names only the Peer's own
  // reporting tools without leaking Owner/Supervisor/Driver/Factory CLI narration.
  assert.match(agent, /use only `agent_ask`\/`agent_claim` \(`factory-claim`\)/);
  assert.doesNotMatch(agent, /\b(Owner|Supervisor|Driver)\b|Factory CLI/);
  assert.match(agent, /paseo-factory role skills: tdd, diagnosing-bugs, codebase-design$/);
});

test("roles: the seat bootstrap orients with resolved paths, day-one commands, and the footer", () => {
  const bootstrap = renderSeatBootstrap({
    seat: "supervisor",
    home: "/h/paseo-home",
    stateDir: "/h/plugin-state/paseo-factory",
    pluginDir: "/h/plugins/paseo-factory",
    nodePath: "/usr/local/bin/node",
    path: "/usr/local/bin",
    lane: "copilot/gpt-5.4",
    project: { root: "/w/repo", slug: "repo-abc123" },
  });
  assert.match(bootstrap, /Project root \(your cwd\): \/w\/repo/);
  assert.match(bootstrap, /\/h\/plugins\/paseo-factory\/bin\/factory\.mjs/);
  assert.match(bootstrap, /lead dispatch --workspace "<project-root>" --message "<directive>"/);
  assert.match(bootstrap, /lanes\.json → supervisor\): copilot\/gpt-5\.4/);
  assert.match(bootstrap, /never overwrite them/);
  assert.match(bootstrap, /paseo-factory role skills: grilling, domain-modeling$/);
});

test("roles: agent.create injection appends system prompts additively, idempotently, and leaves strangers alone", (t) => {
  const { stateDir } = makeSurface(t);
  const userHome = makeFakeUserHome(t);
  const project = makeProject(t, "seats");

  // A seat create: the role contract lands in systemPrompt, the env names the seat.
  const seatCreate: AgentCreateRequest = { config: { provider: "pi/zai/glm-5.3", cwd: project.root, title: "Supervisor (paseo-factory)" } };
  const seatRequest = injectRoleOnCreate(seatCreate, stateDir, userHome);
  assert.ok(seatRequest !== undefined, "a seat-titled create is injected");
  assert.match(seatRequest.config.systemPrompt!, /paseo-factory role skills: grilling, domain-modeling/);
  assert.match(seatRequest.config.systemPrompt!, /Supervisor for this project/);
  assert.equal(seatRequest.env?.PASEO_FACTORY_SEAT, "supervisor");
  assert.equal(seatRequest.env?.PASEO_FACTORY_PROJECT, project.slug);
  assert.equal(seatRequest.env?.PASEO_FACTORY_PROJECT_ROOT, project.root);
  assert.equal(seatRequest.env?.PASEO_FACTORY_STATE_DIR, stateDir);

  // An existing system prompt is APPENDED to, never replaced.
  const ownCreate: AgentCreateRequest = { config: { provider: "pi/zai/glm-5.3", cwd: project.root, title: "Lead (paseo-factory)", systemPrompt: "repo harness rules" } };
  const withOwn = injectRoleOnCreate(ownCreate, stateDir, userHome);
  assert.ok(withOwn !== undefined);
  assert.match(withOwn.config.systemPrompt!, /^repo harness rules/);
  assert.match(withOwn.config.systemPrompt!, /paseo-factory role skills: codebase-design, domain-modeling, tdd/);

  // Idempotent: a second pass over an injected request changes nothing.
  assert.equal(injectRoleOnCreate(seatRequest, stateDir, userHome), undefined);

  // A working agent in its managed task worktree gets the Agent contract.
  const worktree = join(stateDir, "projects", project.slug, "worktrees", "T1");
  const agentCreate: AgentCreateRequest = { config: { provider: "pi/zai/glm-5.3", cwd: worktree, title: "T1" } };
  const agentRequest = injectRoleOnCreate(agentCreate, stateDir, userHome);
  assert.ok(agentRequest !== undefined, "a managed-worktree create is injected");
  assert.match(agentRequest.config.systemPrompt!, /paseo-factory role skills: tdd, diagnosing-bugs, codebase-design/);
  assert.equal(agentRequest.env?.PASEO_FACTORY_TASK, "T1");
  assert.equal(agentRequest.env?.PASEO_FACTORY_SEAT, "agent");

  // A stranger in an unrelated directory passes through untouched.
  const strangerCreate: AgentCreateRequest = { config: { provider: "pi/zai/glm-5.3", cwd: "/tmp", title: "Notes" } };
  assert.equal(injectRoleOnCreate(strangerCreate, stateDir, userHome), undefined);
});

test("roles: session_open env re-carries the seat identity from the project registry on every launch", (t) => {
  const { stateDir } = makeSurface(t);
  const userHome = makeFakeUserHome(t);
  const project = makeProject(t, "env");
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "agent-sup-7", lead: "agent-lead-7" });

  const supervisorSession = injectSessionEnv({ agentId: "agent-sup-7", cwd: project.root, env: { PATH: "/bin" } } as { agentId: string; cwd: string; env: Record<string, string> }, stateDir, userHome);
  assert.ok(supervisorSession !== undefined);
  assert.equal(supervisorSession.env.PASEO_FACTORY_SEAT, "supervisor");
  assert.equal(supervisorSession.env.PASEO_FACTORY_PROJECT, project.slug);
  assert.equal(supervisorSession.env.PATH, "/bin", "the overlay is additive over the daemon's env");

  const worktree = join(stateDir, "projects", project.slug, "worktrees", "T2");
  const agentSession = injectSessionEnv({ agentId: "agent-worker-9", cwd: worktree, env: {} } as { agentId: string; cwd: string; env: Record<string, string> }, stateDir, userHome);
  assert.ok(agentSession !== undefined);
  assert.equal(agentSession.env.PASEO_FACTORY_TASK, "T2");
  assert.equal(agentSession.env.PASEO_FACTORY_SEAT, "agent");

  // An unregistered agent at the project root (a stranger) gets nothing.
  const strangerSession: { agentId: string; cwd: string; env: Record<string, string> } = { agentId: "agent-stranger", cwd: project.root, env: {} };
  assert.equal(injectSessionEnv(strangerSession, stateDir, userHome), undefined);
});

test("roles: factoryEnvFor provisions the role's Pi harness home on demand and carries PI_CODING_AGENT_DIR (v0.0.16, ADR 0011)", (t) => {
  const { stateDir } = makeSurface(t);
  const userHome = makeFakeUserHome(t);
  const project = makeProject(t, "pi-env");

  const env = factoryEnvFor("supervisor", { stateDir, project, userHome });
  assert.equal(env.PI_CODING_AGENT_DIR, join(stateDir, "pi-agent", "supervisor"));
  assert.equal(env.PASEO_FACTORY_SEAT, "supervisor");
  assert.equal(env.PASEO_FACTORY_PROJECT, project.slug);
  assert.equal(env.PASEO_FACTORY_STATE_DIR, stateDir);
  assert.equal(env.PASEO_FACTORY_PROJECT_ROOT, project.root);
  assert.ok(!("PASEO_FACTORY_TASK" in env), "no task, no PASEO_FACTORY_TASK");
  assert.ok(existsSync(join(stateDir, "pi-agent", "supervisor", "settings.json")), "the harness home is materialized on demand");
  assert.deepEqual(
    JSON.parse(readFileSync(join(stateDir, "pi-agent", "supervisor", "settings.json"), "utf8")),
    cleanRoomSettings({ defaultProjectTrust: "never", defaultTools: ["read", "bash", "grep", "find", "ls"] }),
    "the generated settings come from the fake operator home — never the real one",
  );

  // The working agent's synthetic identity: no project root, its task rides along.
  const agentEnv = factoryEnvFor("agent", { stateDir, project: { root: "", slug: project.slug }, task: "T9", userHome });
  assert.equal(agentEnv.PI_CODING_AGENT_DIR, join(stateDir, "projects", project.slug, "pi-agent", "agent", "tasks", "T9"));
  assert.equal(agentEnv.PASEO_FACTORY_TASK, "T9");
  assert.ok(!("PASEO_FACTORY_PROJECT_ROOT" in agentEnv), "no known root, no PASEO_FACTORY_PROJECT_ROOT");
});

test("roles: agent.create injection launches every seat and working agent in its isolated Pi harness home (v0.0.16, ADR 0011)", (t) => {
  const { stateDir } = makeSurface(t);
  const userHome = makeFakeUserHome(t);
  const project = makeProject(t, "pi-seats");
  const source = join(userHome, ".pi", "agent");
  // The seed pins the operator-contamination scenario the spec names: 21 packages.
  assert.equal(JSON.parse(readFileSync(join(source, "settings.json"), "utf8")).packages.length, 21);

  // Every seat-titled create and every managed-worktree create carries its
  // role's isolated home as PI_CODING_AGENT_DIR.
  const supervisorCreate: AgentCreateRequest = { config: { provider: "pi/zai/glm-5.3", cwd: project.root, title: "Supervisor (paseo-factory)" } };
  const supervisorRequest = injectRoleOnCreate(supervisorCreate, stateDir, userHome);
  assert.ok(supervisorRequest !== undefined);
  assert.equal(supervisorRequest.env?.PI_CODING_AGENT_DIR, join(stateDir, "pi-agent", "supervisor"));

  const leadCreate: AgentCreateRequest = { config: { provider: "pi/zai/glm-5.3", cwd: project.root, title: "Lead (paseo-factory)" } };
  const leadRequest = injectRoleOnCreate(leadCreate, stateDir, userHome);
  assert.ok(leadRequest !== undefined);
  assert.equal(leadRequest.env?.PI_CODING_AGENT_DIR, join(stateDir, "pi-agent", "lead"));

  const worktree = join(stateDir, "projects", project.slug, "worktrees", "T5");
  const agentCreate: AgentCreateRequest = { config: { provider: "pi/zai/glm-5.3", cwd: worktree, title: "T5" } };
  const agentRequest = injectRoleOnCreate(agentCreate, stateDir, userHome);
  assert.ok(agentRequest !== undefined);
  assert.equal(agentRequest.env?.PI_CODING_AGENT_DIR, join(stateDir, "projects", project.slug, "pi-agent", "agent", "tasks", "T5"));

  // The materialized homes are clean rooms built from the FAKE operator home:
  // zero packages, the clean-room extension denylist (ADR 0011, ADR 0084), quiet startup,
  // always-trusted projects, and only the operator's model/thinking defaults.
  assert.deepEqual(
    JSON.parse(readFileSync(join(stateDir, "pi-agent", "supervisor", "settings.json"), "utf8")),
    cleanRoomSettings({ defaultProjectTrust: "never", defaultTools: ["read", "bash", "grep", "find", "ls"] }),
  );
  assert.deepEqual(
    JSON.parse(readFileSync(join(stateDir, "pi-agent", "lead", "settings.json"), "utf8")),
    cleanRoomSettings({
      defaultProjectTrust: "never",
      defaultTools: ["read", "bash", "grep", "find", "ls"],
      skills: ["!*", "+~/.agents/skills/codebase-design", "+~/.agents/skills/domain-modeling", "+~/.agents/skills/tdd"],
    }),
  );
  // Supervisor stays unfiltered; Lead gets its three skills and the Peer gets Core.
  assert.ok(!("skills" in JSON.parse(readFileSync(join(stateDir, "pi-agent", "supervisor", "settings.json"), "utf8"))), "supervisor skills unfiltered");
  assert.deepEqual(
    JSON.parse(readFileSync(join(stateDir, "projects", project.slug, "pi-agent", "agent", "tasks", "T5", "settings.json"), "utf8")),
    cleanRoomSettings({ skills: ["!*", "+~/.agents/skills/tdd", "+~/.agents/skills/diagnosing-bugs", "+~/.agents/skills/codebase-design", "+~/.agents/skills/frontend-design", "+~/.agents/skills/web-design-guidelines", "+~/.agents/skills/code-review", "+~/.agents/skills/grilling", "+~/.agents/skills/domain-modeling", "+~/.agents/skills/grill-with-docs", "+~/.agents/skills/research", "+~/.agents/skills/factory"] }),
  );
});

test("roles: session_open re-carries PI_CODING_AGENT_DIR and keeps the harness home a hermetic clean room (v0.0.16, ADR 0011)", (t) => {
  const { stateDir } = makeSurface(t);
  const userHome = makeFakeUserHome(t);
  const source = join(userHome, ".pi", "agent");
  const project = makeProject(t, "pi-sessions");
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "agent-sup-11", lead: "agent-lead-11" });

  // Every launch of a seat or working-agent shell re-carries its isolated home.
  const supervisorSession = injectSessionEnv({ agentId: "agent-sup-11", cwd: project.root, env: {} } as { agentId: string; cwd: string; env: Record<string, string> }, stateDir, userHome);
  assert.ok(supervisorSession !== undefined);
  assert.equal(supervisorSession.env.PI_CODING_AGENT_DIR, join(stateDir, "pi-agent", "supervisor"));

  const leadSession = injectSessionEnv({ agentId: "agent-lead-11", cwd: project.root, env: {} } as { agentId: string; cwd: string; env: Record<string, string> }, stateDir, userHome);
  assert.ok(leadSession !== undefined);
  assert.equal(leadSession.env.PI_CODING_AGENT_DIR, join(stateDir, "pi-agent", "lead"));

  const worktree = join(stateDir, "projects", project.slug, "worktrees", "T3");
  const agentSession = injectSessionEnv({ agentId: "agent-worker-3", cwd: worktree, env: {} } as { agentId: string; cwd: string; env: Record<string, string> }, stateDir, userHome);
  assert.ok(agentSession !== undefined);
  assert.equal(agentSession.env.PI_CODING_AGENT_DIR, join(stateDir, "projects", project.slug, "pi-agent", "agent", "tasks", "T3"));

  // The operator's prompt contamination never lands in a harness home; the
  // supervisor home's APPEND_SYSTEM.md is the MANAGED role contract
  // (v0.0.20, ADR 0013), never the operator's — and this fake home seeds no
  // prompts/ or skills/, so supervisor keeps both stripped here.
  const roleHome = join(stateDir, "pi-agent", "supervisor");
  for (const forbidden of ["SYSTEM.md", "extensions", "prompts", "skills"]) {
    assert.ok(!existsSync(join(roleHome, forbidden)), `${forbidden} never lands in the harness home`);
  }
  assert.ok(
    !readFileSync(join(roleHome, "APPEND_SYSTEM.md"), "utf8").includes("Auto-Delegation"),
    "the operator's APPEND_SYSTEM.md content never lands in the harness home",
  );
  // Shared state — auth, custom models, sessions — symlinks back to the FAKE
  // source home; the provisioner's sessions ensure landed inside that fake
  // only, never the real ~/.pi/agent (the seed deliberately omits sessions/).
  assert.ok(existsSync(join(source, "sessions")), "the sessions ensure landed inside the fake source home");
  for (const name of ["auth.json", "models.json", "sessions"]) {
    const link = join(roleHome, name);
    assert.ok(lstatSync(link).isSymbolicLink(), `${name} is a symlink`);
    assert.equal(realpathSync(link), realpathSync(join(source, name)), `${name} points at the fake source home`);
  }
  // The synchronized mcp.json strips legacy "auth": "oauth" strings while
  // preserving server definitions and valid object auth, plus paseo_factory (v0.0.26).
  const mcp = JSON.parse(readFileSync(join(roleHome, "mcp.json"), "utf8"));
  assert.deepEqual(mcp, {
    mcpServers: {
      paseo_factory: {
        command: process.execPath,
        args: [join(stateDir, "bin", "bridge.mjs"), "--role", "supervisor", "--state-dir", stateDir],
        exposure: "direct",
        timeout: 600,
      },
    },
  });
  // The source home itself keeps its legacy string — sanitization copies, never rewrites the operator.
  assert.equal(JSON.parse(readFileSync(join(source, "mcp.json"), "utf8")).mcpServers["legacy-http"].auth, "oauth");
});

test("projects: the registration records the slug→root binding and both seat ids, merged field-wise", (t) => {
  const { stateDir } = makeSurface(t);
  const project = makeProject(t, "registry");
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "agent-sup-1" });
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "agent-lead-1" });

  const registration = readProjectRegistration(stateDir, project.slug);
  assert.deepEqual(registration, { slug: project.slug, root: project.root, supervisor: "agent-sup-1", lead: "agent-lead-1" });

  // A rotate clears the lead id without clobbering the supervisor's.
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: null });
  const afterRotate = readProjectRegistration(stateDir, project.slug);
  assert.equal(afterRotate?.lead, undefined);
  assert.equal(afterRotate?.supervisor, "agent-sup-1");

  // Discovery lists the registered project plus live seat agents it has never seated,
  // plus non-archived git projects from Paseo's <home>/projects/projects.json.
  const paseoProject = makeProject(t, "paseo-ui");
  const homeDir = makeTempDir();
  disposeDir(t, homeDir);
  mkdirSync(join(homeDir, "projects"), { recursive: true });
  writeFileSync(
    join(homeDir, "projects", "projects.json"),
    JSON.stringify([
      { projectId: "p1", rootPath: paseoProject.root, kind: "git", archivedAt: null },
      { projectId: "p2", rootPath: "/nonexistent/archived", kind: "git", archivedAt: "2026-01-01T00:00:00Z" },
    ]),
  );
  const discovered = discoverProjects(stateDir, [{ id: "agent-other-lead", labels: { seat: "lead", project: "other-xyz789" }, cwd: "/w/other" }], homeDir);
  assert.deepEqual(
    discovered,
    [
      {
        slug: "other-xyz789",
        name: "other",
        root: "/w/other",
        commonDir: "/w/other/.git",
        supervisorId: null,
        leadId: "agent-other-lead",
        activeTaskCount: 0,
      },
      {
        slug: paseoProject.slug,
        name: basename(paseoProject.root),
        root: paseoProject.root,
        commonDir: join(paseoProject.root, ".git"),
        supervisorId: null,
        leadId: null,
        activeTaskCount: 0,
      },
      {
        slug: project.slug,
        name: basename(project.root),
        root: project.root,
        commonDir: join(project.root, ".git"),
        supervisorId: "agent-sup-1",
        leadId: null,
        activeTaskCount: 0,
      },
    ].sort((a, b) => a.slug.localeCompare(b.slug)),
    "registry files, live seat agents, and Paseo's projects.json all feed the Project Selector, slug order",
  );
});

// ---- the daemon plugin bridge (v0.0.17, ADR 0012 §2–§4) -----------------------------------

// ---- the mock daemon — a hand-rolled RFC6455 server over the bridge's session protocol -------

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Decodes complete client frames from a buffer — text payloads plus the unconsumed rest. */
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

/** Encodes one unmasked server text frame. */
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

/** One session message the fake daemon received. */
interface FakeDaemonFrame {
  type: string;
  message: Record<string, unknown>;
}

/**
 * A fake Paseo daemon speaking the bridge's exact session protocol (hello →
 * server_info → session envelopes) over a hermetic temp home seeded with
 * `<home>/paseo.pid` + `<home>/local-credential`. No `ws` dependency is
 * installed, so this is a hand-rolled upgrade server — loopback only, never
 * the network. `reply` scripts each session message's answer; null stays
 * silent. Every received session message is recorded for wire assertions.
 */
async function startFakeDaemon(t: TestContext, reply: (message: Record<string, unknown>) => Record<string, unknown> | null) {
  const frames: FakeDaemonFrame[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer();
  server.on("upgrade", (req, socket) => {
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const decoded = decodeWsFrames(Buffer.concat([pending, chunk]));
      pending = decoded.rest;
      for (const text of decoded.texts) {
        const envelope = JSON.parse(text) as Record<string, unknown>;
        if (envelope.type === "hello") {
          const configPath = join(home, "config.json");
          if (existsSync(configPath)) {
            try {
              const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
                agents?: { providers?: Record<string, { extends?: string; command?: unknown }> };
              };
              const validBuiltins = new Set(["claude", "codex", "copilot", "opencode", "pi", "omp"]);
              for (const [key, entry] of Object.entries(parsed.agents?.providers ?? {})) {
                if (!key.startsWith("factory-") && !key.startsWith("sw2-")) continue;
                const ext = entry?.extends ?? "";
                const validAcp =
                  ext === "acp" &&
                  Array.isArray(entry?.command) &&
                  entry.command.length > 0 &&
                  entry.command.every((part) => typeof part === "string");
                if (!validBuiltins.has(ext) && !validAcp) {
                  // Mirror Paseo 0.13.0's new Session() -> loadPersistedConfig failure: close with 4002 ("Invalid hello").
                  socket.write(Buffer.from([0x88, 0x02, 0x0f, 0xa2]));
                  socket.end();
                  return;
                }
              }
            } catch {
              // ignore non-JSON in tests that explicitly test corrupt config
            }
          }
          socket.write(
            encodeWsText(
              JSON.stringify({
                type: "session",
                message: { type: "status", payload: { status: "server_info", features: { pluginSourceInstallation: true, pluginSourceUpdates: true } } },
              }),
            ),
          );
          continue;
        }
        if (envelope.type !== "session" || typeof envelope.message !== "object" || envelope.message === null) continue;
        const message = envelope.message as Record<string, unknown>;
        frames.push({ type: String(message.type), message });
        const answer = reply(message);
        if (answer !== null) socket.write(encodeWsText(JSON.stringify({ type: "session", message: answer })));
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
  if (address === null || typeof address === "string") throw new Error("the fake daemon did not get a port");
  const home = makeTempDir("paseo-factory-fake-daemon-");
  disposeDir(t, home);
  writeFileSync(join(home, "paseo.pid"), `${JSON.stringify({ listen: `127.0.0.1:${address.port}` })}\n`);
  writeFileSync(join(home, "local-credential"), "test-local-credential\n");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { home, frames };
}

test("daemon plugin bridge: listDaemonPlugins speaks plugin.list.request over the session WebSocket and returns the payload", async (t) => {
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "plugin.list.request") {
      return {
        type: "plugin.list.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            { id: "paseo-factory", path: "/plugins/paseo-factory", enabled: true, status: "running" },
            {
              id: "factory-burn-lab",
              path: "/plugins/factory-burn-lab",
              enabled: true,
              status: "running",
              installation: { identity: { kind: "git", remote: "https://github.com/daymanondev/factory-burn-lab", pluginPath: "plugin" }, currentRevision: "abc1234def5678" },
            },
          ],
        },
      };
    }
    return null;
  });

  const reply = await listDaemonPlugins(daemon.home);
  assert.ok(reply.ok, reply.ok ? "" : reply.reason);
  assert.deepEqual(
    reply.plugins.map((plugin) => [plugin.id, plugin.status]),
    [["paseo-factory", "running"], ["factory-burn-lab", "running"]],
    "the response payload's plugins array rides the reply — the payload-returning bridge",
  );
  assert.equal(reply.plugins[1]!.installation?.currentRevision, "abc1234def5678");
  assert.equal(daemon.frames.length, 1, "one session message — the bridge's own hello/status frames stay out");
  assert.equal(daemon.frames[0]!.type, "plugin.list.request");
  assert.equal(daemon.frames[0]!.message.requestId !== undefined, true, "the bridge stamps a requestId on the request");
  assert.deepEqual(Object.keys(daemon.frames[0]!.message).sort(), ["requestId", "type"], "the list request carries only type + requestId");
});

test("daemon plugin bridge: the payload timeouts stay pinned — 30s default, 300s for plugin install/update", () => {
  assert.equal(BRIDGE_TIMEOUT_MS, 30_000, "every non-install request keeps the 30s bridge default");
  assert.equal(PLUGIN_IO_TIMEOUT_MS, 300_000, "a remote Git clone/fetch never times out prematurely (spec §Implementation Decisions 4)");
});

// ---- the list cache (v0.0.20, ADR 0013 §1) — single-flight + 15s TTL over the fake daemon ----

/** The one-item list the cache proofs' fake daemon answers every `plugin.list.request` with. */
function fakeListReply(message: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "plugin.list.response",
    payload: {
      requestId: message.requestId,
      plugins: [{ id: "paseo-factory", path: "/plugins/paseo-factory", enabled: true, status: "running" }],
    },
  };
}

test("daemon plugin bridge: listDaemonPlugins single-flights concurrent calls and serves the 15s TTL from the cache", async (t) => {
  assert.equal(PLUGIN_LIST_TTL_MS, 15_000, "the list TTL stays pinned at 15s (spec §Implementation Decisions 1, paseo-factory bullet 1)");
  const daemon = await startFakeDaemon(t, (message) => (message.type === "plugin.list.request" ? fakeListReply(message) : null));

  const concurrent = await Promise.all([listDaemonPlugins(daemon.home), listDaemonPlugins(daemon.home), listDaemonPlugins(daemon.home)]);
  for (const reply of concurrent) {
    assert.ok(reply.ok, reply.ok ? "" : reply.reason);
    assert.deepEqual(reply.plugins.map((plugin) => plugin.id), ["paseo-factory"], "every concurrent caller rides the same payload");
  }
  const requests = (): number => daemon.frames.filter((frame) => frame.type === "plugin.list.request").length;
  assert.equal(requests(), 1, "concurrent callers share one WebSocket plugin.list.request — the inFlight map");

  const again = await listDaemonPlugins(daemon.home);
  assert.ok(again.ok, again.ok ? "" : again.reason);
  assert.deepEqual(again.plugins.map((plugin) => plugin.id), ["paseo-factory"]);
  assert.equal(requests(), 1, "a second call well inside the 15s TTL flies no new request");
});

test("daemon plugin bridge: only ok replies are cached — a failed list retries on the next call", async (t) => {
  const daemon = await startFakeDaemon(t, (message) => ({
    type: "rpc_error",
    payload: { requestId: message.requestId, error: "the daemon plugin list is busy" },
  }));

  for (let i = 0; i < 2; i++) {
    const reply = await listDaemonPlugins(daemon.home);
    assert.ok(!reply.ok, "the rpc_error answers ok:false both times");
    assert.equal(reply.reason, "the daemon plugin list is busy");
  }
  assert.equal(
    daemon.frames.filter((frame) => frame.type === "plugin.list.request").length,
    2,
    "a { ok: false } answer is never cached — the degrade law keeps retrying on the next snapshot",
  );
});

test("daemon plugin bridge: installDaemonPlugin and manageDaemonPlugin invalidate the home's list cache at entry", async (t) => {
  const daemon = await startFakeDaemon(t, (message) => {
    const type = String(message.type);
    if (type === "plugin.list.request") return fakeListReply(message);
    if (type === "plugin.directory.install.request") {
      return {
        type: "plugin.directory.install.response",
        payload: { requestId: message.requestId, plugin: { id: "factory-burn-lab", path: "/plugins/factory-burn-lab", enabled: true, status: "running" } },
      };
    }
    if (type === "plugin.disable.request") {
      return {
        type: "plugin.disable.response",
        payload: { requestId: message.requestId, plugin: { id: "paseo-factory", path: "/plugins/paseo-factory", enabled: false, status: "disabled" } },
      };
    }
    return null;
  });

  const first = await listDaemonPlugins(daemon.home);
  assert.ok(first.ok, first.ok ? "" : first.reason);
  const second = await listDaemonPlugins(daemon.home);
  assert.ok(second.ok, second.ok ? "" : second.reason);
  assert.equal(daemon.frames.filter((frame) => frame.type === "plugin.list.request").length, 1, "the second read rides the 15s TTL entry");

  const install = await installDaemonPlugin(daemon.home, { id: "factory-burn-lab", source: "/tmp/custom-plugin" });
  assert.ok(install.ok, install.ok ? "" : install.reason);
  const afterInstall = await listDaemonPlugins(daemon.home);
  assert.ok(afterInstall.ok, afterInstall.ok ? "" : afterInstall.reason);
  assert.equal(
    daemon.frames.filter((frame) => frame.type === "plugin.list.request").length,
    2,
    "installDaemonPlugin drops the home's cache entry — the next list flies a fresh plugin.list.request",
  );

  const disable = await manageDaemonPlugin(daemon.home, "paseo-factory", "disable");
  assert.ok(disable.ok, disable.ok ? "" : disable.reason);
  const afterManage = await listDaemonPlugins(daemon.home);
  assert.ok(afterManage.ok, afterManage.ok ? "" : afterManage.reason);
  assert.equal(
    daemon.frames.filter((frame) => frame.type === "plugin.list.request").length,
    3,
    "manageDaemonPlugin drops the home's cache entry too — no reader ever sees a pre-mutation list",
  );
});

test("daemon plugin bridge: the list cache keys per home — a second daemon's home keeps its own entry", async (t) => {
  const daemonA = await startFakeDaemon(t, (message) => (message.type === "plugin.list.request" ? fakeListReply(message) : null));
  const daemonB = await startFakeDaemon(t, (message) => (message.type === "plugin.list.request" ? fakeListReply(message) : null));

  for (const daemon of [daemonA, daemonB]) {
    const first = await listDaemonPlugins(daemon.home);
    assert.ok(first.ok, first.ok ? "" : first.reason);
    const second = await listDaemonPlugins(daemon.home);
    assert.ok(second.ok, second.ok ? "" : second.reason);
  }
  assert.equal(
    daemonA.frames.filter((frame) => frame.type === "plugin.list.request").length,
    1,
    "home A's cache entry answers its second read without a new request",
  );
  assert.equal(
    daemonB.frames.filter((frame) => frame.type === "plugin.list.request").length,
    1,
    "home B never rides home A's entry — trial and production plugin state never cross-contaminate",
  );
});

/** A fake `paseo` CLI first on PATH — records every argv, answers fixed stdout (the CLI fallback seam). */
function fakePaseoCli(t: TestContext, stdout: string, opts: { code?: number; stderr?: string } = {}) {
  const binDir = makeTempDir("paseo-factory-fake-cli-");
  disposeDir(t, binDir);
  const argvLog = join(binDir, "argv.log");
  const script = [
    "#!/usr/bin/env node",
    `require("node:fs").appendFileSync(process.env.FAKE_PASEO_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    `process.stdout.write(${JSON.stringify(stdout)});`,
    opts.stderr === undefined ? "" : `process.stderr.write(${JSON.stringify(opts.stderr)});`,
    `process.exitCode = ${opts.code ?? 0};`,
  ]
    .filter((line) => line !== "")
    .join("\n");
  writeFileSync(join(binDir, "paseo"), `${script}\n`);
  chmodSync(join(binDir, "paseo"), 0o755);
  const savedPath = process.env.PATH;
  const savedLog = process.env.FAKE_PASEO_LOG;
  process.env.PATH = `${binDir}${delimiter}${savedPath ?? ""}`;
  process.env.FAKE_PASEO_LOG = argvLog;
  t.after(() => {
    process.env.PATH = savedPath;
    if (savedLog === undefined) delete process.env.FAKE_PASEO_LOG;
    else process.env.FAKE_PASEO_LOG = savedLog;
  });
  const argvs = (): string[][] =>
    existsSync(argvLog)
      ? readFileSync(argvLog, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as string[])
      : [];
  return { argvs };
}

test("daemon plugin bridge: installDaemonPlugin routes a git source to plugin.source.install.request and returns the plugin", async (t) => {
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "plugin.source.install.request") {
      return {
        type: "plugin.source.install.response",
        payload: {
          requestId: message.requestId,
          plugin: {
            id: message.id,
            path: "/plugins/factory-burn-lab",
            enabled: true,
            status: "running",
            installation: { identity: { kind: "git", remote: "https://github.com/daymanondev/factory-burn-lab", pluginPath: "plugin" }, currentRevision: "abc1234def5678" },
          },
        },
      };
    }
    return null;
  });

  const reply = await installDaemonPlugin(daemon.home, { id: "factory-burn-lab", source: "git:daymanondev/factory-burn-lab:plugin" });
  assert.ok(reply.ok, reply.ok ? "" : reply.reason);
  assert.equal(reply.plugin.id, "factory-burn-lab");
  assert.equal(reply.plugin.status, "running");
  assert.equal(reply.plugin.installation?.identity.kind, "git");
  assert.equal(daemon.frames.length, 1);
  const frame = daemon.frames[0]!;
  assert.equal(frame.type, "plugin.source.install.request");
  assert.deepEqual(
    Object.keys(frame.message).sort(),
    ["id", "requestId", "source", "type"],
    "the canonical source ride as { source, id } — ref only when given, never a probed local sibling",
  );
  assert.equal(frame.message.source, "git:daymanondev/factory-burn-lab:plugin");
  assert.equal(frame.message.id, "factory-burn-lab");
});

test("daemon plugin bridge: installDaemonPlugin forwards a custom ref and classifies local paths as directory installs", async (t) => {
  const daemon = await startFakeDaemon(t, (message) => {
    if (String(message.type).endsWith(".request")) {
      const type = String(message.type).replace(".request", ".response");
      return {
        type,
        payload: {
          requestId: message.requestId,
          plugin: { id: message.id ?? message.pluginId, path: "/plugins/x", enabled: true, status: "running" },
        },
      };
    }
    return null;
  });

  const fork = await installDaemonPlugin(daemon.home, { id: "factory-burn-lab", source: "git:myfork/factory-burn-lab:plugin", ref: "feat/x" });
  assert.ok(fork.ok, fork.ok ? "" : fork.reason);
  assert.equal(daemon.frames[0]!.type, "plugin.source.install.request");
  assert.equal(daemon.frames[0]!.message.ref, "feat/x", "a custom branch/tag/commit ref forwards verbatim");

  // The spec's exact local-path arms: "/", ".", "~", and a Windows drive path.
  const localSources = ["/tmp/custom-plugin", "./checkouts/factory-burn-lab", "~/plugins/factory-burn-lab", "C:\\dev\\factory-burn-lab"];
  for (const source of localSources) {
    const reply = await installDaemonPlugin(daemon.home, { id: "factory-burn-lab", source });
    assert.ok(reply.ok, reply.ok ? "" : reply.reason);
  }
  const directoryFrames = daemon.frames.slice(1);
  assert.deepEqual(
    directoryFrames.map((frame) => frame.type),
    localSources.map(() => "plugin.directory.install.request"),
    "every explicit local path routes to the directory install request",
  );
  for (let i = 0; i < localSources.length; i++) {
    assert.deepEqual(
      Object.keys(directoryFrames[i]!.message).sort(),
      ["id", "path", "requestId", "type"],
      "the directory install carries { path, id } — the path stays literal (the daemon resolves ~)",
    );
    assert.equal(directoryFrames[i]!.message.path, localSources[i]);
    assert.equal(directoryFrames[i]!.message.id, "factory-burn-lab");
  }
});

test("daemon plugin bridge: a daemon rpc_error surfaces as the named reason", async (t) => {
  const daemon = await startFakeDaemon(t, (message) => ({
    type: "rpc_error",
    payload: { requestId: message.requestId, error: "plugin source installs need a newer host" },
  }));

  const reply = await installDaemonPlugin(daemon.home, { id: "factory-burn-lab", source: "git:daymanondev/factory-burn-lab:plugin" });
  assert.ok(!reply.ok);
  assert.equal(reply.reason, "plugin source installs need a newer host");
});

test("daemon plugin bridge: with no paseo.pid the install falls back to the paseo CLI", async (t) => {
  const home = makeTempDir("paseo-factory-no-daemon-"); // no paseo.pid — the WebSocket bridge declines
  disposeDir(t, home);
  const cli = fakePaseoCli(t, `${JSON.stringify({ id: "factory-burn-lab", path: "/plugins/factory-burn-lab", enabled: true, status: "running" })}\n`);

  const reply = await installDaemonPlugin(home, { id: "factory-burn-lab", source: "git:daymanondev/factory-burn-lab:plugin", ref: "feat/x" });
  assert.ok(reply.ok, reply.ok ? "" : reply.reason);
  assert.equal(reply.plugin.id, "factory-burn-lab");
  assert.deepEqual(
    cli.argvs(),
    [["--home", home, "plugin", "install", "git:daymanondev/factory-burn-lab:plugin", "--id", "factory-burn-lab", "--ref", "feat/x", "--json"]],
    "the fallback spells 'paseo --home <home> plugin install <source> --id <id> [--ref <ref>] --json'",
  );

  const bare = await installDaemonPlugin(home, { id: "factory-burn-lab", source: "git:daymanondev/factory-burn-lab:plugin" });
  assert.ok(bare.ok, bare.ok ? "" : bare.reason);
  assert.deepEqual(
    cli.argvs()[1],
    ["--home", home, "plugin", "install", "git:daymanondev/factory-burn-lab:plugin", "--id", "factory-burn-lab", "--json"],
    "no --ref flag when no ref was given",
  );
});

test("daemon plugin bridge: a failing CLI fallback reports the CLI's first error line", async (t) => {
  const home = makeTempDir("paseo-factory-no-daemon-");
  disposeDir(t, home);
  const cli = fakePaseoCli(t, "", { code: 1, stderr: "Error: no such source: git:nope/x:plugin\nsecond line\n" });

  const reply = await installDaemonPlugin(home, { id: "factory-burn-lab", source: "git:nope/x:plugin" });
  assert.ok(!reply.ok);
  assert.equal(reply.reason, "Error: no such source: git:nope/x:plugin");
  assert.equal(cli.argvs().length, 1);
});

test("daemon plugin bridge: manageDaemonPlugin dispatches enable, disable, reload, remove, and update", async (t) => {
  const proposal = {
    id: "factory-burn-lab",
    expected: {
      identity: { kind: "git" as const, remote: "https://github.com/daymanondev/factory-burn-lab", pluginPath: "plugin" },
      installationRoot: "/plugins/factory-burn-lab",
      revision: "abc1234",
    },
    target: { kind: "git" as const, commit: "def5678" },
  };
  const daemon = await startFakeDaemon(t, (message) => {
    const type = String(message.type);
    if (type === "plugin.source.update.preview.request") {
      return {
        type: "plugin.source.update.preview.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            {
              id: "factory-burn-lab",
              outcome: "update",
              current: {
                identity: { kind: "git", remote: "https://github.com/daymanondev/factory-burn-lab", pluginPath: "plugin" },
                currentRevision: "abc1234",
              },
              target: { kind: "git", commit: "def5678" },
              links: [],
              proposal,
            },
            { id: "some-other-plugin", outcome: "current", links: [] },
          ],
        },
      };
    }
    if (type === "plugin.source.update.apply.request") {
      return {
        type: "plugin.source.update.apply.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            {
              id: "factory-burn-lab",
              outcome: "updated",
              plugin: {
                id: "factory-burn-lab",
                path: "/plugins/factory-burn-lab",
                enabled: true,
                status: "running",
                installation: {
                  identity: { kind: "git", remote: "https://github.com/daymanondev/factory-burn-lab", pluginPath: "plugin" },
                  currentRevision: "def5678",
                },
              },
            },
          ],
        },
      };
    }
    if (type.endsWith(".request")) {
      const responseType = type.replace(".request", ".response");
      return {
        type: responseType,
        // remove responses carry requestId only (no plugin payload); the rest carry the plugin item
        payload: {
          requestId: message.requestId,
          ...(responseType === "plugin.remove.response"
            ? {}
            : { plugin: { id: message.pluginId, path: "/plugins/x", enabled: responseType === "plugin.enable.response", status: "running" } }),
        },
      };
    }
    return null;
  });

  const enable = await manageDaemonPlugin(daemon.home, "factory-burn-lab", "enable");
  assert.ok(enable.ok, enable.ok ? "" : enable.reason);
  assert.equal(enable.plugin?.id, "factory-burn-lab");
  assert.equal(enable.plugin?.enabled, true);
  const disable = await manageDaemonPlugin(daemon.home, "factory-burn-lab", "disable");
  assert.ok(disable.ok, disable.ok ? "" : disable.reason);
  const reload = await manageDaemonPlugin(daemon.home, "factory-burn-lab", "reload");
  assert.ok(reload.ok, reload.ok ? "" : reload.reason);
  const remove = await manageDaemonPlugin(daemon.home, "factory-burn-lab", "remove");
  // A remove's success is the frame arriving — the response carries no plugin payload.
  assert.ok(remove.ok, remove.ok ? "" : remove.reason);
  const update = await manageDaemonPlugin(daemon.home, "factory-burn-lab", "update");
  assert.ok(update.ok, update.ok ? "" : update.reason);
  assert.equal(update.update?.previousCommit, "abc1234");
  assert.equal(update.update?.currentCommit, "def5678", "the update answer is the row matching the pluginId — the payload is an array");
  assert.equal(update.update?.updated, true);

  assert.deepEqual(
    daemon.frames.map((frame) => frame.type),
    [
      "plugin.enable.request",
      "plugin.disable.request",
      "plugin.reload.request",
      "plugin.remove.request",
      "plugin.source.update.preview.request",
      "plugin.source.update.apply.request",
    ],
  );
  for (const frame of daemon.frames.slice(0, 5)) {
    assert.deepEqual(Object.keys(frame.message).sort(), ["pluginId", "requestId", "type"]);
    assert.equal(frame.message.pluginId, "factory-burn-lab", "every manage request names its plugin — an update without pluginId would update every plugin");
  }
  const applyFrame = daemon.frames[5]!;
  assert.deepEqual(Object.keys(applyFrame.message).sort(), ["proposals", "requestId", "type"]);
  assert.deepEqual(applyFrame.message.proposals, [proposal]);
});

test("daemon plugin bridge: with no paseo.pid the list falls back to the paseo CLI", async (t) => {
  const home = makeTempDir("paseo-factory-no-daemon-");
  disposeDir(t, home);
  const cli = fakePaseoCli(t, `${JSON.stringify([{ id: "paseo-factory", path: "/plugins/paseo-factory", enabled: true, status: "running" }])}\n`);

  const reply = await listDaemonPlugins(home);
  assert.ok(reply.ok, reply.ok ? "" : reply.reason);
  assert.deepEqual(
    reply.plugins.map((plugin) => [plugin.id, plugin.status]),
    [["paseo-factory", "running"]],
  );
  assert.deepEqual(cli.argvs(), [["--home", home, "plugin", "ls", "--json"]], "the fallback spells 'paseo --home <home> plugin ls --json'");
});

test("daemon plugin bridge: with no paseo.pid the manage actions fall back to the paseo CLI", async (t) => {
  const home = makeTempDir("paseo-factory-no-daemon-");
  disposeDir(t, home);
  const cli = fakePaseoCli(t, `${JSON.stringify({ plugins: [] })}\n`);

  const enable = await manageDaemonPlugin(home, "factory-burn-lab", "enable");
  assert.ok(enable.ok, enable.ok ? "" : enable.reason);
  const update = await manageDaemonPlugin(home, "factory-burn-lab", "update");
  assert.ok(update.ok, update.ok ? "" : update.reason);
  assert.deepEqual(cli.argvs(), [
    ["--home", home, "plugin", "enable", "factory-burn-lab", "--json"],
    ["--home", home, "plugin", "update", "factory-burn-lab", "--yes", "--json"],
  ]);
});

test("daemon agent rpc: setAgentModelViaCli and setAgentThinkingViaCli succeed over daemonWsRequest", async (t) => {
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "set_agent_model_request") {
      return {
        type: "set_agent_model_response",
        payload: { requestId: message.requestId },
      };
    }
    if (message.type === "set_agent_thinking_request") {
      return {
        type: "set_agent_thinking_response",
        payload: { requestId: message.requestId },
      };
    }
    return null;
  });

  const modelReply = await setAgentModelViaCli("agent-42", "zcode/glm-5.3", daemon.home);
  assert.deepEqual(modelReply, { ok: true });

  const thinkingReply = await setAgentThinkingViaCli("agent-42", "high", daemon.home);
  assert.deepEqual(thinkingReply, { ok: true });

  assert.equal(daemon.frames.length, 2);
  assert.equal(daemon.frames[0]!.type, "set_agent_model_request");
  assert.equal(daemon.frames[0]!.message.agentId, "agent-42");
  assert.equal(daemon.frames[0]!.message.modelId, "zcode/glm-5.3");
  assert.equal(daemon.frames[1]!.type, "set_agent_thinking_request");
  assert.equal(daemon.frames[1]!.message.agentId, "agent-42");
  assert.equal(daemon.frames[1]!.message.thinkingOptionId, "high");
});

test("daemon agent rpc: setAgentModelViaCli and setAgentThinkingViaCli return { ok: false, reason } without spawning CLI when paseo.pid/local-credential are missing", async (t) => {
  const home = makeTempDir("paseo-factory-no-daemon-");
  disposeDir(t, home);
  // Even with a failing fake `paseo` binary on PATH, neither call spawns a subprocess.
  const cli = fakePaseoCli(t, "", { code: 1, stderr: "should not be invoked\n" });

  const modelReply = await setAgentModelViaCli("agent-42", "zcode/glm-5.3", home);
  assert.equal(modelReply.ok, false);
  if (!modelReply.ok) {
    assert.match(modelReply.reason, /no daemon socket credentials/i);
    assert.match(modelReply.reason, /paseo\.pid or local-credential unavailable/);
  }

  const thinkingReply = await setAgentThinkingViaCli("agent-42", "high", home);
  assert.equal(thinkingReply.ok, false);
  if (!thinkingReply.ok) {
    assert.match(thinkingReply.reason, /no daemon socket credentials/i);
    assert.match(thinkingReply.reason, /paseo\.pid or local-credential unavailable/);
  }

  assert.deepEqual(cli.argvs(), [], "WebSocket-only callers must never spawn the paseo CLI");
});

test("daemon agent rpc: setAgentModelViaCli and setAgentThinkingViaCli return { ok: false, reason } cleanly when home and PASEO_HOME are unset", async (t) => {
  const savedHome = process.env.PASEO_HOME;
  delete process.env.PASEO_HOME;
  t.after(() => {
    if (savedHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = savedHome;
  });

  const modelReply = await setAgentModelViaCli("agent-42", "zcode/glm-5.3");
  assert.equal(modelReply.ok, false);
  if (!modelReply.ok) {
    assert.match(modelReply.reason, /no daemon home/i);
  }

  const thinkingReply = await setAgentThinkingViaCli("agent-42", "high", "   ");
  assert.equal(thinkingReply.ok, false);
  if (!thinkingReply.ok) {
    assert.match(thinkingReply.reason, /no daemon home/i);
  }
});

test("daemon agent rpc: setAgentModelViaCli and setAgentThinkingViaCli resolve { ok: false, reason } cleanly when paseo.pid has a malformed listen address", async (t) => {
  const home = makeTempDir("paseo-factory-bad-listen-");
  disposeDir(t, home);
  writeFileSync(join(home, "paseo.pid"), JSON.stringify({ listen: "not a valid host:99999" }));
  writeFileSync(join(home, "local-credential"), "test-local-credential\n");

  const modelReply = await setAgentModelViaCli("agent-42", "zcode/glm-5.3", home);
  assert.equal(modelReply.ok, false);
  if (!modelReply.ok) {
    assert.match(modelReply.reason, /invalid daemon socket address/i);
  }

  const thinkingReply = await setAgentThinkingViaCli("agent-42", "high", home);
  assert.equal(thinkingReply.ok, false);
  if (!thinkingReply.ok) {
    assert.match(thinkingReply.reason, /invalid daemon socket address/i);
  }
});

// ---- the companion lifecycle handlers (v0.0.17, ADR 0012 §3) --------------------------------

test("pluginsInstall: a named target installs from the catalog's canonical source — never a probed sibling path", async (t) => {
  const { runner } = fakeVaultRunner((call) => {
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      return Buffer.from(JSON.stringify({ hosts: { "github.com": { login: "daymanondev", state: "success" } } }));
    }
    return Buffer.alloc(0);
  });
  const { handlers, home, pluginInstalls } = makeSurface(t, [], [], runner);
  const reply = await handlers.pluginsInstall({ target: "factory-release-lab" });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.deepEqual(reply.installed, ["factory-release-lab"]);
  assert.equal(reply.summary, "installed factory-release-lab from git:daymanondev/factory-release-lab:plugin");
  assert.deepEqual(
    pluginInstalls,
    [{ home, input: { id: "factory-release-lab", source: "git:daymanondev/factory-release-lab:plugin" } }],
    "the install rides the canonical GitHub source (spec §User Story 4) — no ../factory-release-lab probing, no ref when none was given",
  );
});

test("pluginsInstall: v0.0.30 target all covers only the public companions — with only private companions in catalog it is nothing to do", async (t) => {
  const { handlers, pluginInstalls } = makeSurface(t, [], [
    { id: "paseo-factory", path: "/plugins/paseo-factory", enabled: true, status: "running" },
  ]);
  // factory-release-lab is deliberately absent — it is access: "private", so a
  // fully-public batch is complete without it (spec §Testing Decisions 2).
  const reply = await handlers.pluginsInstall({ target: "all" });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.deepEqual(reply.installed, [], "every PUBLIC companion is already installed — the private lab never rides Install All");
  assert.equal(reply.summary, "every companion is already installed — nothing to do");
  assert.deepEqual(pluginInstalls, [], "nothing dispatches — not even the not_installed private lab");
});

test("pluginsInstall: target all with nothing installed never dispatches private factory-release-lab", async (t) => {
  const { handlers, pluginInstalls } = makeSurface(t);
  const reply = await handlers.pluginsInstall({ target: "all" });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.deepEqual(reply.installed, []);
  assert.equal(reply.summary, "every companion is already installed — nothing to do");
  assert.ok(
    pluginInstalls.every((call) => call.input.id !== "factory-release-lab"),
    "no machine without pull access ever hits a private-repo clone failure mid-batch",
  );
});

test("pluginsInstall: a custom source and ref forward verbatim to the bridge", async (t) => {
  const { runner } = fakeVaultRunner((call) => {
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      return Buffer.from(JSON.stringify({ hosts: { "github.com": { login: "daymanondev", state: "success" } } }));
    }
    return Buffer.alloc(0);
  });
  const { handlers, pluginInstalls } = makeSurface(t, [], [], runner);
  const reply = await handlers.pluginsInstall({ target: "factory-release-lab", source: "git:myfork/factory-release-lab:plugin", ref: "feat/x" });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.deepEqual(reply.installed, ["factory-release-lab"]);
  assert.equal(reply.summary, "installed factory-release-lab from git:myfork/factory-release-lab:plugin at ref feat/x");
  assert.deepEqual(
    pluginInstalls.map((call) => call.input),
    [{ id: "factory-release-lab", source: "git:myfork/factory-release-lab:plugin", ref: "feat/x" }],
    "the custom Git URL/branch forwards untouched (spec §User Story 7) — the bridge's local-path routing does the rest",
  );
});

test("pluginsInstall: a custom source with target all refuses — one custom source cannot name every companion", async (t) => {
  const { handlers, pluginInstalls } = makeSurface(t);
  const reply = await handlers.pluginsInstall({ target: "all", source: "git:myfork/factory-release-lab:plugin" });
  assert.ok(!reply.ok);
  assert.equal(reply.code, "invalid-target");
  assert.deepEqual(pluginInstalls, [], "nothing dispatches");
});

// ---- v0.0.30: the private/invite-only factory-release-lab tier (spec §Testing Decisions 1–3) ----

/** A fake `VaultRunner` whose `gh` leg always answers "not logged in" — keeps snapshot vault probes hermetic. */
function unauthenticatedGhRunner(): { runner: VaultRunner; calls: VaultRunnerCall[] } {
  return fakeVaultRunner((call) => {
    if (call.command === "gh" && call.args[1] === "status") {
      throw new Error("You are not logged into any accounts. Run gh auth login to authenticate.");
    }
    return Buffer.alloc(0);
  });
}

test("v0.0.30 seam 1 — catalog fold: the access tier rides every card (corePlugin public, lab private)", async (t) => {
  const { handlers } = makeSurface(t, [], [], unauthenticatedGhRunner().runner);
  const snap = await withVaultPassphrase(undefined, () => handlers.snapshot({}));
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.corePlugin.access, "public", "the Core plugin card carries the public tier");
  assert.deepEqual(
    snap.view.companions.map((companion) => [companion.id, companion.access]),
    [
      ["factory-release-lab", "private"],
    ],
    "foldCompanions populates access straight from COMPANION_CATALOG (spec §Testing Decisions 1)",
  );
});

test("v0.0.30 seam 3 — explicit Release Lab install, authorized user: gh auth setup-git then git ls-remote precede the daemon install", async (t) => {
  const { runner, calls } = fakeVaultRunner((call) => {
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      return Buffer.from(JSON.stringify({ hosts: { "github.com": { login: "daymanondev", state: "success" } } }));
    }
    if (call.command === "git" && call.args[0] === "ls-remote") {
      return Buffer.from("a91c3f2222\t\trefs/heads/main\n");
    }
    return Buffer.alloc(0);
  });
  const { handlers, pluginInstalls } = makeSurface(t, [], [], runner);
  const reply = await handlers.pluginsInstall({ target: "factory-release-lab" });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.deepEqual(reply.installed, ["factory-release-lab"]);
  assert.deepEqual(
    calls.map((call) => [call.command, ...call.args]),
    [
      ["gh", "auth", "status", "--json", "hosts"],
      ["gh", "auth", "setup-git", "--hostname", "github.com"],
      ["git", "ls-remote", "--heads", "--", "https://github.com/daymanondev/factory-release-lab.git"],
    ],
    "the pre-flight order (spec §Testing Decisions 3): probe gh auth, wire the credential helper, verify pull access",
  );
  assert.deepEqual(
    pluginInstalls.map((call) => call.input),
    [{ id: "factory-release-lab", source: "git:daymanondev/factory-release-lab:plugin" }],
    "only after ls-remote succeeds does the daemon install dispatch",
  );
});

test("v0.0.30 seam 3 — logged-in @friend without collaborator access: private-companion-access-denied names @friend and the repo, install never dispatched", async (t) => {
  const { runner, calls } = fakeVaultRunner((call) => {
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      return Buffer.from(JSON.stringify({ hosts: { "github.com": { login: "friend", state: "success" } } }));
    }
    if (call.command === "git" && call.args[0] === "ls-remote") {
      throw new Error("remote: Repository not found.\nfatal: Repository not found.");
    }
    return Buffer.alloc(0);
  });
  const { handlers, pluginInstalls } = makeSurface(t, [], [], runner);
  const reply = await handlers.pluginsInstall({ target: "factory-release-lab" });
  assert.ok(!reply.ok);
  assert.equal(reply.code, "private-companion-access-denied");
  assert.equal(
    reply.error,
    "GitHub account @friend does not have pull access to private repository daymanondev/factory-release-lab. Ask the repository owner to invite @friend as a collaborator.",
    "the refusal names @friend and daymanondev/factory-release-lab and says whom to invite (spec §User Story 6)",
  );
  assert.deepEqual(pluginInstalls, [], "the daemon install never dispatches on a failed probe");
  assert.ok(
    calls.some((call) => call.command === "gh" && call.args[0] === "auth" && call.args[1] === "setup-git"),
    "a logged-in machine still gets its credential helper wired before the probe",
  );
});

test("v0.0.30 seam 3 — unauthenticated machine: private-companion-access-denied instructs gh auth login, install never dispatched", async (t) => {
  const { runner, calls } = fakeVaultRunner((call) => {
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      throw new Error("You are not logged into any accounts. Run gh auth login to authenticate.");
    }
    if (call.command === "git" && call.args[0] === "ls-remote") {
      throw new Error("fatal: could not read Username for 'https://github.com': terminal prompts disabled");
    }
    return Buffer.alloc(0);
  });
  const { handlers, pluginInstalls } = makeSurface(t, [], [], runner);
  const reply = await handlers.pluginsInstall({ target: "factory-release-lab" });
  assert.ok(!reply.ok);
  assert.equal(reply.code, "private-companion-access-denied");
  assert.equal(
    reply.error,
    'daymanondev/factory-release-lab is a private repository. Run "gh auth login --web -p https" with an authorized GitHub account before installing.',
    "the unauthenticated refusal explains the repository and the exact login command (spec §User Story 5)",
  );
  assert.deepEqual(pluginInstalls, [], "the daemon install never dispatches on a failed probe");
  assert.ok(
    !calls.some((call) => call.command === "gh" && call.args[0] === "auth" && call.args[1] === "setup-git"),
    "setup-git only runs for an authenticated gh — an unauthenticated machine goes straight to the login guidance",
  );
});

test("v0.0.30 seam 3 — local directory source: the GitHub pre-flight is skipped entirely and installPlugin dispatches directly", async (t) => {
  const { runner, calls } = fakeVaultRunner(() => Buffer.alloc(0));
  const { handlers, pluginInstalls } = makeSurface(t, [], [], runner);
  const reply = await handlers.pluginsInstall({ target: "factory-release-lab", source: "/tmp/local-release-lab" });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.deepEqual(reply.installed, ["factory-release-lab"]);
  assert.deepEqual(calls, [], "a local path never touches gh or git — offline directory installs work (spec §User Story 7)");
  assert.deepEqual(
    pluginInstalls.map((call) => call.input),
    [{ id: "factory-release-lab", source: "/tmp/local-release-lab" }],
  );
});

test("v0.0.30 seam 3 — ssh:// custom source: the pre-flight probes the SSH remote itself before the daemon install", async (t) => {
  const { runner, calls } = fakeVaultRunner((call) => {
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      return Buffer.from(JSON.stringify({ hosts: { "github.com": { login: "daymanondev", state: "success" } } }));
    }
    if (call.command === "git" && call.args[0] === "ls-remote") {
      return Buffer.from("a91c3f2222\t\trefs/heads/main\n");
    }
    return Buffer.alloc(0);
  });
  const { handlers, pluginInstalls } = makeSurface(t, [], [], runner);
  const reply = await handlers.pluginsInstall({ target: "factory-release-lab", source: "ssh://git@github.com/daymanondev/factory-release-lab.git" });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.deepEqual(reply.installed, ["factory-release-lab"]);
  assert.deepEqual(
    calls.map((call) => [call.command, ...call.args]),
    [
      ["gh", "auth", "status", "--json", "hosts"],
      ["gh", "auth", "setup-git", "--hostname", "github.com"],
      ["git", "ls-remote", "--heads", "--", "ssh://git@github.com/daymanondev/factory-release-lab.git"],
    ],
    "an ssh:// GitHub source gets the pull-access pre-flight too — probed on its own SSH transport, not rewritten to HTTPS",
  );
  assert.deepEqual(
    pluginInstalls.map((call) => call.input),
    [{ id: "factory-release-lab", source: "ssh://git@github.com/daymanondev/factory-release-lab.git" }],
  );
});

test("v0.0.30 seam 3 — scp-style custom source without access: private-companion-access-denied names the repo, install never dispatched", async (t) => {
  const { runner, calls } = fakeVaultRunner((call) => {
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      throw new Error("You are not logged into any accounts. Run gh auth login to authenticate.");
    }
    if (call.command === "git" && call.args[0] === "ls-remote") {
      throw new Error("git@github.com: Permission denied (publickey).");
    }
    return Buffer.alloc(0);
  });
  const { handlers, pluginInstalls } = makeSurface(t, [], [], runner);
  const reply = await handlers.pluginsInstall({ target: "factory-release-lab", source: "git@github.com:daymanondev/factory-release-lab.git" });
  assert.ok(!reply.ok);
  assert.equal(reply.code, "private-companion-access-denied");
  assert.equal(
    reply.error,
    'daymanondev/factory-release-lab is a private repository. Run "gh auth login --web -p https" with an authorized GitHub account before installing.',
    "the scp-style source normalizes to the owner/repo slug the refusal names",
  );
  assert.deepEqual(pluginInstalls, [], "the daemon install never dispatches on a failed probe");
  assert.ok(
    calls.some((call) => call.command === "git" && call.args[0] === "ls-remote" && call.args.includes("git@github.com:daymanondev/factory-release-lab.git")),
    "the probe runs against the scp-style remote itself",
  );
});

test("pluginsInstall: a daemon failure refuses as data — { ok: false, code: 'daemon_failed', error }", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fakeDaemon([]).daemon,
    installPlugin: async () => ({ ok: false, reason: "clone failed: repository not found" }),
  });
  const reply = await handlers.pluginsInstall({ target: "factory-release-lab", source: "/tmp/local-release-lab" });
  assert.ok(!reply.ok);
  assert.equal(reply.code, "daemon_failed");
  assert.equal(reply.error, "clone failed: repository not found");
});

test("pluginsManage: dispatches enable, disable, reload, update, and remove over the bridge", async (t) => {
  const { handlers, home, pluginManages } = makeSurface(t);
  const actions = ["enable", "disable", "reload", "update", "remove"] as const;
  const expected: { home: string; pluginId: string; action: string }[] = [];
  // Every catalog companion rides the same five acts (v0.0.21, ADR 0014 §1).
  for (const pluginId of ["factory-release-lab"] as const) {
    for (const action of actions) {
      const reply = await handlers.pluginsManage({ pluginId, action });
      assert.ok(reply.ok, `${pluginId} ${action}: ${reply.ok ? "" : reply.error}`);
      assert.equal(reply.pluginId, pluginId);
      assert.equal(reply.action, action);
      assert.ok(reply.summary.length > 0, "each action answers a one-sentence summary");
      expected.push({ home, pluginId, action });
    }
  }
  assert.deepEqual(
    pluginManages,
    expected,
    "the five lifecycle acts ride the bridge against strictly the surface's home",
  );
});

test("pluginsManage: a daemon error refuses as data — { ok: false, code: 'daemon_failed', error }", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fakeDaemon([]).daemon,
    managePlugin: async () => ({ ok: false, reason: "plugin factory-release-lab is not installed" }),
  });
  const reply = await handlers.pluginsManage({ pluginId: "factory-release-lab", action: "enable" });
  assert.ok(!reply.ok);
  assert.equal(reply.code, "daemon_failed");
  assert.equal(reply.error, "plugin factory-release-lab is not installed");
});

test("companion lifecycle over the wire: the handlers bind the daemon bridge by default — list, directory install, and enable speak the exact frames", async (t) => {
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "plugin.list.request") {
      return {
        type: "plugin.list.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            {
              id: "factory-release-lab",
              path: "/plugins/factory-release-lab",
              enabled: true,
              status: "running",
              installation: { identity: { kind: "git", remote: "https://github.com/daymanondev/factory-release-lab", pluginPath: "plugin" }, currentRevision: "abc1234def5678" },
            },
          ],
        },
      };
    }
    if (String(message.type).endsWith(".request")) {
      const type = String(message.type).replace(".request", ".response");
      return {
        type,
        payload: {
          requestId: message.requestId,
          ...(type === "plugin.remove.response"
            ? {}
            : type === "plugin.directory.install.response"
              ? { plugin: { id: message.id, path: "/plugins/factory-release-lab", enabled: true, status: "running" } }
              : { plugin: { id: message.pluginId, path: "/plugins/factory-release-lab", enabled: true, status: "running" } }),
        },
      };
    }
    return null;
  });
  // Handlers over the fake daemon's home with NO plugin overrides — the real
  // bridge (paseo.pid + local-credential in the temp home) is the default.
  const stateDir = join(daemon.home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({ factory, stateDir, home: daemon.home, daemon: fakeDaemon([]).daemon });

  const snap = await handlers.snapshot({});
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.companions.find((companion) => companion.id === "factory-release-lab")!.status, "running", "the live fold rides the wire answer");

  const install = await handlers.pluginsInstall({ target: "factory-release-lab", source: "/tmp/custom-plugin" });
  assert.ok(install.ok, install.ok ? "" : install.error);
  assert.deepEqual(install.installed, ["factory-release-lab"]);

  const enable = await handlers.pluginsManage({ pluginId: "factory-release-lab", action: "enable" });
  assert.ok(enable.ok, enable.ok ? "" : enable.error);

  assert.deepEqual(
    daemon.frames.map((frame) => frame.type),
    ["plugin.list.request", "plugin.directory.install.request", "plugin.enable.request"],
    "the exact wire order: the snapshot's list, the local-path directory install, the manage act",
  );
  const directory = daemon.frames[1]!;
  assert.equal(directory.message.path, "/tmp/custom-plugin", "an explicit local path routes to plugin.directory.install.request (ticket-02's classification)");
  assert.equal(directory.message.id, "factory-release-lab");
});

test("surface deps: the plugin bridge overrides ride createSurfaceHandlers like the seat bridges", async (t) => {
  const pluginCalls: string[] = [];
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fakeDaemon([]).daemon,
    listPlugins: async () => {
      pluginCalls.push("list");
      return { ok: true, plugins: [] };
    },
    installPlugin: async () => {
      pluginCalls.push("install");
      return { ok: true, plugin: { id: "factory-burn-lab", path: "/plugins/factory-burn-lab", enabled: true, status: "running" } };
    },
    managePlugin: async () => {
      pluginCalls.push("manage");
      return { ok: true };
    },
  });

  const snap = await handlers.snapshot({});
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(pluginCalls, ["list"], "the snapshot's live companions fold fires the list override");

  // The real bridge functions satisfy the override slots — the defaults the handlers ticket will bind.
  const defaults: Partial<SurfaceDeps> = { listPlugins: listDaemonPlugins, installPlugin: installDaemonPlugin, managePlugin: manageDaemonPlugin };
  assert.equal(typeof defaults.listPlugins, "function");
  assert.equal(typeof defaults.installPlugin, "function");
  assert.equal(typeof defaults.managePlugin, "function");
});

// ---- the Private vault surface (v0.0.21, ADR 0014 §4) ----------------------------------------
//
// The four factory.vault.* handlers run end-to-end through createSurfaceHandlers
// against the real vendored core (plugin/server/core/vault.ts) on the seam's own
// temp home, with an injected fake `VaultRunner` answering every external CLI
// call from in-memory fixtures — zero network, zero prompts, `~/.paseo` never
// touched (spec §Testing Decisions 2).

/** Runs `run` with FACTORY_VAULT_PASSPHRASE pinned (deleted when undefined), restoring after — the hasPassphrase chain's third leg must not leak from the dev shell. */
function withVaultPassphrase<T>(value: string | undefined, run: () => T): T {
  const prior = process.env.FACTORY_VAULT_PASSPHRASE;
  if (value === undefined) delete process.env.FACTORY_VAULT_PASSPHRASE;
  else process.env.FACTORY_VAULT_PASSPHRASE = value;
  try {
    return run();
  } finally {
    if (prior === undefined) delete process.env.FACTORY_VAULT_PASSPHRASE;
    else process.env.FACTORY_VAULT_PASSPHRASE = prior;
  }
}

/** One ustar header with a real checksum — the minimal archive the core's in-memory tar parser walks. */
function vaultTarHeader(name: string, size: number, typeflag: "0" | "5"): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "utf8");
  header.write("0000000\0", 108, 8, "utf8");
  header.write("0000000\0", 116, 8, "utf8");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
  header.write("00000000000\0", 136, 12, "utf8");
  header.write("        ", 148, 8, "latin1");
  header.write(typeflag, 156, 1, "latin1");
  header.write("ustar", 257, 5, "latin1");
  header.write("00", 263, 2, "latin1");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  return header;
}

/** A GitHub-shaped gzipped tarball: one top-level `<owner>-<repo>-<sha>/` prefix over the vault files. */
function buildVaultTarball(entries: Array<{ path: string; data: Buffer | string }>, topDir = "acme-factory-vault-abc1234"): Buffer {
  const file = (name: string, data: Buffer): Buffer => {
    const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
    return Buffer.concat([vaultTarHeader(name, data.length, "0"), data, padding]);
  };
  const parts: Buffer[] = [vaultTarHeader(`${topDir}/`, 0, "5")];
  for (const entry of entries) {
    const data = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : entry.data;
    const dir = dirname(entry.path);
    if (dir !== "." && dir !== topDir) parts.push(vaultTarHeader(`${dir}/`, 0, "5"));
    parts.push(file(entry.path, data));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

/** An in-memory `VaultRunner` answering every call through `answer` — zero network, calls recorded. */
function fakeVaultRunner(answer: (call: VaultRunnerCall) => Buffer): { runner: VaultRunner; calls: VaultRunnerCall[] } {
  const calls: VaultRunnerCall[] = [];
  return {
    calls,
    runner: async (call) => {
      calls.push(call);
      return answer(call);
    },
  };
}

test("vault snapshot: view.vault rides the factory view — a fresh home's honest defaults, alongside all companions", async (t) => {
  const { handlers } = makeSurface(t);
  const snap = await withVaultPassphrase(undefined, () => handlers.snapshot({}));
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  // The snapshot carries the vault half beside the companion half — one view, both surfaces (spec §Testing Decisions 2).
  assert.deepEqual(
    snap.view.companions.map((companion) => companion.id),
    ["factory-release-lab"],
  );
  const vault = snap.view.vault;
  assert.equal(vault.configured, false, "no vault-config.json yet — the card says so, never guesses");
  assert.equal(vault.repo, null);
  assert.equal(vault.branch, "main", "the default branch renders before any save");
  assert.ok(typeof vault.nodeId === "string" && vault.nodeId.length > 0, "the hostname-derived nodeId renders");
  assert.ok(/^[a-z0-9-]+$/.test(vault.nodeId), "the nodeId is a legal [a-z0-9-] segment");
  assert.equal(vault.hasPassphrase, false);
  assert.equal(vault.cloneExists, false, "no <home>/vault/.git on a fresh home");
  assert.equal(vault.lastHydratedAt, null);
  assert.equal(vault.lastHydrateMode, null);
  assert.equal(vault.lastPushedAt, null);
  assert.deepEqual(vault.sharedSecrets, { ascKey: false, ascCredentials: false, gplayServiceAccount: false, eyeConfig: false });
  assert.deepEqual(vault.hydratedApps, []);
  assert.equal(vault.error, null);
});

test("vault.configure: persists repo/branch/passphrase to vault-config.json 0o600 and returns the updated view", async (t) => {
  const { handlers, stateDir } = makeSurface(t);
  const reply = await withVaultPassphrase(undefined, () => handlers.vaultConfigure({ repo: "acme/factory-vault", branch: "release", passphrase: "correct-horse" }));
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.vault.configured, true);
  assert.equal(reply.vault.repo, "acme/factory-vault");
  assert.equal(reply.vault.branch, "release");
  assert.equal(reply.vault.hasPassphrase, true, "the persisted passphrase satisfies the status read's chain");
  assert.match(reply.summary, /acme\/factory-vault/, "vaultConfigure returns a human-readable summary");

  // The spec's exact persistence law (§Implementation Decisions 4): repo/branch/passphrase
  // land in <stateDir>/vault-config.json with 0o600 permissions.
  const configPath = join(stateDir, "vault-config.json");
  const saved = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  assert.equal(saved.repo, "acme/factory-vault");
  assert.equal(saved.branch, "release");
  assert.equal(saved.passphrase, "correct-horse");
  assert.equal(lstatSync(configPath).mode & 0o777, 0o600, "the persisted config is owner-only");

  // The next snapshot gathers the same configured vault — one view, both halves.
  const snap = await handlers.snapshot({});
  assert.ok(snap.ok);
  assert.equal(snap.view.vault.configured, true);
  assert.equal(snap.view.vault.repo, "acme/factory-vault");

  // The passphrase tri-state: absent preserves the prior value, empty clears it.
  const preserved = await handlers.vaultConfigure({ repo: "acme/factory-vault", branch: "main" });
  assert.ok(preserved.ok, preserved.ok ? "" : preserved.error);
  assert.equal(preserved.vault.hasPassphrase, true, "a save with no passphrase field keeps the persisted one");
  assert.equal(preserved.vault.branch, "main");
  const cleared = await handlers.vaultConfigure({ repo: "acme/factory-vault", branch: "main", passphrase: "" });
  assert.ok(cleared.ok, cleared.ok ? "" : cleared.error);
  assert.equal(cleared.vault.hasPassphrase, false, "an explicit empty passphrase clears the persisted one");

  // A blank repo refuses as data, never an exception.
  const blank = await handlers.vaultConfigure({ repo: "   ", branch: "main" });
  assert.ok(!blank.ok);
  assert.equal(blank.code, "vault-invalid-repo");
});

test("vault.configure: a damaged vault-config.json refuses as data with the core's own code", async (t) => {
  const { handlers, stateDir } = makeSurface(t);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "vault-config.json"), "{not json");
  const reply = await handlers.vaultConfigure({ repo: "acme/factory-vault", branch: "main" });
  assert.ok(!reply.ok);
  assert.equal(reply.code, "corrupted-vault-config", "the core's refusal rides the Failure union, never a throw");
});

test("vault.hydrate: zero-clone Direct hydrate end-to-end through the handlers — unsealed runtime, direct stamp, no vault/.git", async (t) => {
  const p8 = "-----BEGIN PRIVATE KEY-----\nfixture asc api key\n-----END PRIVATE KEY-----\n";
  const gplayPlain = '{"client_email":"svc@fixture.iam.gserviceaccount.com"}';
  const eyePlain = '{\n  "provider": "eye"\n}\n';
  const tarball = buildVaultTarball([
    { path: "acme-factory-vault-abc1234/secrets/shared/asc-api-key.p8", data: p8 },
    { path: "acme-factory-vault-abc1234/secrets/shared/gplay-service-account.json", data: JSON.stringify(sealVaultBuffer(Buffer.from(gplayPlain, "utf8"))) },
    { path: "acme-factory-vault-abc1234/secrets/shared/eye.json", data: JSON.stringify(sealVaultBuffer(Buffer.from(eyePlain, "utf8"), "correct-horse")) },
  ]);
  const { runner, calls } = fakeVaultRunner(() => tarball);
  const { handlers, home } = makeSurface(t, [], [], runner);

  // User Story 1's path: configure once, then one click — the persisted repo and passphrase drive the stream.
  const configured = await handlers.vaultConfigure({ repo: "acme/factory-vault", branch: "main", passphrase: "correct-horse" });
  assert.ok(configured.ok, configured.ok ? "" : configured.error);
  const reply = await withVaultPassphrase(undefined, () => handlers.vaultHydrate({}));
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.match(reply.summary, /3/, "vaultHydrate returns a human-readable summary naming the hydrated count");
  assert.deepEqual(reply.hydratedFiles, [
    "secrets/shared/asc-api-key.p8",
    "secrets/shared/eye.json",
    "secrets/shared/gplay-service-account.json",
  ]);
  assert.equal(calls.length, 1, "exactly one gh api call — the zero-clone stream");
  assert.equal(calls[0]!.command, "gh");
  assert.deepEqual(calls[0]!.args, ["api", "repos/acme/factory-vault/tarball/main"]);

  // The runtime tree is unsealed on disk: plaintext verbatim, the obfuscated
  // envelope zero-passphrase, the locked envelope with the persisted passphrase.
  const runtime = join(home, "vault-runtime");
  assert.equal(readFileSync(join(runtime, "secrets/shared/asc-api-key.p8"), "utf8"), p8);
  assert.equal(readFileSync(join(runtime, "secrets/shared/gplay-service-account.json"), "utf8"), gplayPlain);
  assert.equal(readFileSync(join(runtime, "secrets/shared/eye.json"), "utf8"), eyePlain);
  assert.equal(lstatSync(join(runtime, "secrets/shared/asc-api-key.p8")).mode & 0o777, 0o600, "hydrated secrets are owner-only");

  // The refreshed view reports the hydrated half: pills lit, direct mode stamped.
  assert.equal(reply.vault.configured, true);
  assert.equal(reply.vault.lastHydrateMode, "direct");
  assert.ok(reply.vault.lastHydratedAt !== null);
  assert.deepEqual(reply.vault.sharedSecrets, { ascKey: true, ascCredentials: false, gplayServiceAccount: true, eyeConfig: true });
  assert.equal(reply.vault.cloneExists, false, "Direct hydrate leaves no cached checkout — no <home>/vault/.git");
  assert.equal(existsSync(join(home, "vault")), false);
});

test("vault.hydrate: refusals are data — unconfigured, a non-GitHub repo, and a failing runner never throw", async (t) => {
  const unconfigured = makeSurface(t);
  const none = await unconfigured.handlers.vaultHydrate({});
  assert.ok(!none.ok);
  assert.equal(none.code, "vault-not-configured");

  const notGithub = makeSurface(t, [], [], fakeVaultRunner(() => Buffer.alloc(0)).runner);
  const bad = await notGithub.handlers.vaultHydrate({ repo: "not a slug" });
  assert.ok(!bad.ok);
  assert.equal(bad.code, "vault-repo-not-github");

  const failing = makeSurface(t, [], [], async () => {
    throw new Error("gh: rate limit exceeded");
  });
  const settled = await failing.handlers.vaultHydrate({ repo: "acme/factory-vault" });
  assert.ok(!settled.ok);
  assert.match(settled.error, /gh: rate limit exceeded/);
});

test("vault.pull: Vault sync through the handlers — cached checkout hydrated and legacy node history staged honestly", async (t) => {
  // A prior pull's cached checkout at <home>/vault: an obfuscated envelope, a
  // config file, and another machine's node-scoped ledger snapshot.
  const { runner, calls } = fakeVaultRunner(() => Buffer.alloc(0));
  const { handlers, home, stateDir, factory } = makeSurface(t, [], [], runner);
  mkdirSync(join(home, "vault", ".git"), { recursive: true });
  mkdirSync(join(home, "vault", "secrets", "shared"), { recursive: true });
  writeFileSync(join(home, "vault", "secrets", "shared", "eye.json"), JSON.stringify(sealVaultBuffer(Buffer.from('{"provider":"eye"}', "utf8"))));
  mkdirSync(join(home, "vault", "config"), { recursive: true });
  writeFileSync(join(home, "vault", "config", "lanes.json"), '{"lanes":{"default":"pi"}}');
  mkdirSync(join(home, "vault", "state", "nodes", "other-mac"), { recursive: true });
  const remoteLedger = `${JSON.stringify({ seq: 1, ts: "2026-10-20T09:00:00.000Z", event: "contract_set", task: "T-REMOTE", workspace: "/w", gate: "true", artifact: "a" })}\n`;
  writeFileSync(join(home, "vault", "state", "nodes", "other-mac", "global-ledger.jsonl"), remoteLedger);

  const configured = await handlers.vaultConfigure({ repo: "acme/factory-vault", branch: "main" });
  assert.ok(configured.ok, configured.ok ? "" : configured.error);
  // This machine's own ledger has one event the remote does not.
  factory.ledger.append({ event: "contract_set", task: "T-LOCAL", workspace: "/w", gate: "true", artifact: "a" });

  const reply = await handlers.vaultPull({ mergeLedgers: true });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.match(reply.summary, /3/, "vaultPull returns a human-readable summary");
  assert.deepEqual(reply.hydratedFiles, ["config/lanes.json", "secrets/shared/eye.json", "state/nodes/other-mac/global-ledger.jsonl"]);
  // The cached-checkout leg: git pull --rebase --autostash inside <home>/vault, never a fresh clone.
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.args, ["pull", "--rebase", "--autostash"], "an existing checkout pulls, it does not re-clone");
  assert.equal(calls[0]!.cwd, join(home, "vault"));

  assert.equal(readFileSync(join(home, "vault-runtime", "secrets", "shared", "eye.json"), "utf8"), '{"provider":"eye"}', "the envelope unsealed into the runtime tree");
  assert.equal(reply.vault.lastHydrateMode, "sync");
  assert.equal(reply.vault.cloneExists, true, "the cached checkout is exactly what cloneExists reports");

  assert.deepEqual(factory.ledger.events.filter((event) => event.event === "contract_set").map((event) => event.task), ["T-LOCAL"]);
  assert.equal(factory.history.status()[0]?.status, "conflicted", "legacy histories need explicit migration before admission");
  assert.equal(reply.historyImports?.[0]?.status, "conflicted", "the reply includes the writer decision after the maintenance lease drains");
  const { vaultPull } = await import("../plugin/shared/rpc.ts");
  const wire = vaultPull.output.parse(reply); assert.ok(wire.ok);
  assert.deepEqual(wire.historyImports, reply.historyImports);
  assert.equal(wire.vault.historyImports?.[0]?.status, "conflicted");

});

test("vault.push: packages the runtime tree plus this node's ledger snapshot, commits and pushes through the handlers", async (t) => {
  const { runner, calls } = fakeVaultRunner((call) => (call.args[0] === "status" ? Buffer.from(" M secrets/shared/asc-api-key.p8\n") : Buffer.alloc(0)));
  const { handlers, home, factory } = makeSurface(t, [], [], runner);
  const configured = await handlers.vaultConfigure({ repo: "acme/factory-vault", branch: "main" });
  assert.ok(configured.ok, configured.ok ? "" : configured.error);

  const p8 = "-----BEGIN PRIVATE KEY-----\npush me back\n-----END PRIVATE KEY-----\n";
  mkdirSync(join(home, "vault-runtime", "secrets", "shared"), { recursive: true });
  writeFileSync(join(home, "vault-runtime", "secrets", "shared", "asc-api-key.p8"), p8);
  factory.ledger.append({ event: "contract_set", task: "T-PUSH", workspace: "/w", gate: "true", artifact: "a" });

  const reply = await handlers.vaultPush({ includeLedgers: true });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.match(reply.summary, /2/, "vaultPush returns a human-readable summary");
  assert.deepEqual(reply.pushedFiles, ["secrets/shared/asc-api-key.p8", `state/nodes/${reply.vault.nodeId}/global-ledger.jsonl`]);
  assert.equal(readFileSync(join(home, "vault", "secrets", "shared", "asc-api-key.p8"), "utf8"), p8, "the runtime tree landed in the checkout");
  assert.ok(existsSync(join(home, "vault", "state", "nodes", reply.vault.nodeId, "global-ledger.jsonl")), "this node's ledger snapshot rode the push");
  assert.ok(reply.vault.lastPushedAt !== null, "the push stamps lastPushedAt");

  // The full git choreography through the seam: clone (no cached checkout
  // yet), status sees the staged tree, add + commit + push origin main.
  const nodeId = reply.vault.nodeId;
  assert.deepEqual(
    calls.map((call) => [call.command, ...call.args]),
    [
      ["git", "clone", "--branch", "main", "https://github.com/acme/factory-vault.git", join(home, "vault")],
      ["git", "status", "--porcelain"],
      ["git", "add", "-A"],
      ["git", "-c", "user.name=paseo-factory", "-c", "user.email=vault@paseo-factory.invalid", "commit", "-m", `vault push from ${nodeId}`],
      ["git", "push", "origin", "main"],
    ],
  );
});

test("vault.pull / vault.push: unconfigured and failing-runner refusals are data, never exceptions", async (t) => {
  const unconfigured = makeSurface(t);
  const noPull = await unconfigured.handlers.vaultPull({});
  assert.ok(!noPull.ok);
  assert.equal(noPull.code, "vault-not-configured");
  assert.match(noPull.error, /Enable & Sync Vault/, "unconfigured error guides the Owner to the UI action");
  assert.doesNotMatch(noPull.error, /saveVaultConfig/, "internal function names never leak in user-facing error copy");
  const noPush = await unconfigured.handlers.vaultPush({});
  assert.ok(!noPush.ok);
  assert.equal(noPush.code, "vault-not-configured");
  assert.match(noPush.error, /Enable & Sync Vault/);
  assert.doesNotMatch(noPush.error, /saveVaultConfig/);

  const failing = makeSurface(t, [], [], async () => {
    throw new Error("fatal: could not read from remote repository");
  });
  const configured = await failing.handlers.vaultConfigure({ repo: "acme/factory-vault", branch: "main" });
  assert.ok(configured.ok, configured.ok ? "" : configured.error);
  const pullFail = await failing.handlers.vaultPull({});
  assert.ok(!pullFail.ok);
  assert.match(pullFail.error, /could not read from remote repository/);
  const pushFail = await failing.handlers.vaultPush({});
  assert.ok(!pushFail.ok);
  assert.match(pushFail.error, /could not read from remote repository/);
});

test("vault snapshot & vault.sync / vault.import: unconfigured snapshot probes gh auth, vaultSync auto-provisions & syncs, vaultImport seals keys and returns summary", async (t) => {
  const { runner, calls } = fakeVaultRunner((call) => {
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      return Buffer.from(
        JSON.stringify({
          hosts: {
            "github.com": [{ login: "daymanondev", active: true, state: "success" }],
          },
        }),
      );
    }
    if (call.command === "gh" && call.args[0] === "repo" && call.args[1] === "view") {
      throw new Error("GraphQL: Could not resolve to a Repository");
    }
    if (call.command === "git" && call.args[0] === "clone") {
      const targetDir = call.args[call.args.length - 1]!;
      mkdirSync(join(targetDir, ".git"), { recursive: true });
      return Buffer.alloc(0);
    }
    if (call.command === "git" && call.args[0] === "status") {
      return Buffer.from(" M config/lanes.json\n");
    }
    return Buffer.alloc(0);
  });

  const { handlers, home, stateDir } = makeSurface(t, [], [], runner);
  writeLanes(stateDir, { supervisor: "claude/opus-4-8" });

  // 1. Unconfigured snapshot probes gh auth via the injected vaultRunner and populates suggestedRepo.
  const snap = await handlers.snapshot({});
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.vault.configured, false);
  assert.equal(snap.view.vault.ghInstalled, true);
  assert.equal(snap.view.vault.ghAuthenticated, true);
  assert.equal(snap.view.vault.ghUser, "daymanondev");
  assert.equal(snap.view.vault.suggestedRepo, "daymanondev/factory-vault");

  // 2. vaultSync auto-configures daymanondev/factory-vault, creates the missing private repo, and syncs.
  const syncReply = await handlers.vaultSync({});
  assert.ok(syncReply.ok, syncReply.ok ? "" : syncReply.error);
  assert.equal(syncReply.createdRepo, true);
  assert.equal(syncReply.vault.configured, true);
  assert.equal(syncReply.vault.repo, "daymanondev/factory-vault");
  assert.equal(syncReply.pushed, true);
  assert.ok(syncReply.pushedFiles.includes("config/lanes.json"), "local lanes.json was collected and pushed");
  assert.match(syncReply.summary, /Vault synced with daymanondev\/factory-vault/);
  assert.ok(
    calls.some((c) => c.command === "gh" && c.args[0] === "repo" && c.args[1] === "create" && c.args[2] === "daymanondev/factory-vault"),
    "gh repo create was invoked for the missing default vault repo",
  );

  // 3. vaultImport imports .p8 and GPlay JSON from disk into vault-runtime/secrets/shared/ and syncs.
  const keysDir = makeTempDir();
  disposeDir(t, keysDir);
  const p8Path = join(keysDir, "AuthKey_ABC123.p8");
  const gplayPath = join(keysDir, "service-account.json");
  writeFileSync(p8Path, "-----BEGIN PRIVATE KEY-----\nimported-p8\n-----END PRIVATE KEY-----\n");
  writeFileSync(gplayPath, '{"type":"service_account","project_id":"demo"}');

  const importReply = await handlers.vaultImport({
    ascKeyPath: p8Path,
    ascKeyId: "ABC123",
    ascIssuer: "ISSUER-999",
    teamId: "TEAM-999",
    gplayKeyPath: gplayPath,
    syncAfterImport: true,
  });
  assert.ok(importReply.ok, importReply.ok ? "" : importReply.error);
  assert.deepEqual(importReply.importedFiles, [
    "secrets/shared/asc-api-key.p8",
    "secrets/shared/asc-credentials.json",
    "secrets/shared/gplay-service-account.json",
  ]);
  assert.equal(importReply.vault.sharedSecrets.ascKey, true);
  assert.equal(importReply.vault.sharedSecrets.ascCredentials, true);
  assert.equal(importReply.vault.sharedSecrets.gplayServiceAccount, true);
  assert.equal(importReply.pushed, true);
  assert.match(importReply.summary, /Imported 3 secret file\(s\)/);
  assert.ok(existsSync(join(home, "vault-runtime", "env.json")), "env.json written after import");
  assert.equal(JSON.parse(readFileSync(join(home, "vault-runtime", "env.json"), "utf8")).APPLE_TEAM_ID, "TEAM-999");

  // Missing import file refuses as data.
  const badImport = await handlers.vaultImport({ ascKeyPath: join(keysDir, "missing.p8"), syncAfterImport: false });
  assert.ok(!badImport.ok);
  assert.equal(badImport.code, "vault-import-file-not-found");
});

test("v0.6.1 (ADR 0057 §4): ensureSeat opens/reuses the Project's Paseo workspaceId, persists workspaceId + paseoProjectId, and creates the Lead WITHOUT a parent", async (t) => {
  const { handlers, fake, stateDir } = makeSurface(t, []);
  const project = makeProject(t, "ws-bound-seats");
  writeLanes(stateDir, { supervisor: "claude/opus-4-8", lead: "opencode/glm-5.1" });

  const openedWorkspaces: string[] = [];
  const wsCreatedAgents: {
    workspaceId: string;
    config: { provider: string; thinkingOptionId?: string };
    parent?: string;
    title: string;
    labels: Record<string, string>;
    prompt?: string;
  }[] = [];

  fake.daemon.workspaces = {
    open: async ({ cwd }) => {
      openedWorkspaces.push(cwd);
      return { id: "ws-project-main", projectId: "prj-project-main" };
    },
    create: async () => ({ id: "ws-unused", projectId: "prj-project-main" }),
    archive: async () => ({ archivedAt: new Date().toISOString(), error: null }),
    ref: (workspaceId: string) => ({
      agents: {
        create: async (options) => {
          wsCreatedAgents.push({
            workspaceId,
            config: options.config,
            ...(options.parent === undefined ? {} : { parent: options.parent }),
            title: options.title,
            labels: options.labels,
            prompt: options.prompt,
          });
          return fake.daemon.agents.create({
            ...options,
            cwd: project.root,
          });
        },
      },
    }),
  };

  const supReply = await handlers.supervisorEnsure({ projectRoot: project.root });
  assert.ok(supReply.ok, supReply.ok ? "" : supReply.error);
  assert.equal(supReply.created, true);
  assert.deepEqual(openedWorkspaces, [project.root], "ensureSeat opened the Project's Paseo workspace at <project-root>");
  assert.equal(wsCreatedAgents.length, 1, "Supervisor was created through workspaces.ref(workspaceId).agents.create");
  assert.equal(wsCreatedAgents[0]!.workspaceId, "ws-project-main");
  assert.equal(wsCreatedAgents[0]!.parent, undefined, "Supervisor has no parent agent");

  const leadReply = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(leadReply.ok, leadReply.ok ? "" : leadReply.error);
  assert.equal(leadReply.created, true);
  assert.equal(wsCreatedAgents.length, 2, "Lead was also created through workspaces.ref(workspaceId).agents.create");
  assert.equal(wsCreatedAgents[1]!.workspaceId, "ws-project-main");
  assert.equal(wsCreatedAgents[1]!.parent, undefined, "v0.6.1: the Lead is created unparented — archiving any Supervisor can never cascade to it, while co-location in the Supervisor's workspace stays");

  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.workspaceId, "ws-project-main", "workspaceId persisted in project.json");
  assert.equal(reg?.paseoProjectId, "prj-project-main", "paseoProjectId persisted in project.json");
  assert.equal(reg?.supervisor, supReply.agentId);
  assert.equal(reg?.lead, leadReply.agentId);
});

test("v0.0.23 (ADR 0015 §6): spool spawn/respawn registers Task worktree workspace under paseoProjectId, returns leadAgentId + workspaceId + projectSlug, and meter/respawn/accept auto-archive", async (t) => {
  const { handlers, factory, fake, stateDir } = makeSurface(t, []);
  const project = makeProject(t, "ws-task-archive");
  writeLanes(stateDir, { supervisor: "claude/opus-4-8", lead: "opencode/glm-5.1", agent: "opencode/glm-5.1" });

  const createdWorkspaces: { title: string; source: { kind: "directory"; path: string; projectId?: string } }[] = [];
  const archivedWorkspaces: string[] = [];

  fake.daemon.workspaces = {
    open: async () => ({ id: "ws-proj-root", projectId: "prj-proj-root" }),
    create: async ({ title, source }) => {
      createdWorkspaces.push({ title, source });
      return { id: `ws-wt-${createdWorkspaces.length}`, projectId: source.projectId ?? null };
    },
    archive: async (wsId: string) => {
      archivedWorkspaces.push(wsId);
      return { archivedAt: new Date().toISOString(), error: null };
    },
    ref: () => ({
      agents: {
        create: async (options) => fake.daemon.agents.create({ ...options, cwd: project.root }),
      },
    }),
  };

  // Ensure Supervisor and Lead seats first so project.json has workspaceId + paseoProjectId + lead.
  const supEnsure = await handlers.supervisorEnsure({ projectRoot: project.root });
  assert.ok(supEnsure.ok);
  const leadEnsure = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(leadEnsure.ok);

  // Set contract for T-WS-1 inside project.root.
  factory.setContract({
    task: "T-WS-1",
    workspace: project.root,
    gate: "test -f out.txt",
    artifact: "out.txt",
    by: "lead",
  });

  const wtPrep = prepareTaskWorktree({ stateDir, workspace: project.root, task: "T-WS-1" });
  assert.ok(wtPrep.ok, wtPrep.ok ? "" : wtPrep.reason);
  const wtPath = wtPrep.path;
  writeFileSync(join(wtPath, "out.txt"), "ok\n");
  const headSha = gitCommitAll(wtPath, "out");
  const spawnReply = await handleSpoolRequest(
    factory,
    { id: "sp-ws-1", kind: "spawn", task: "T-WS-1", provider: "opencode/glm-5.1", arity: 1, worktree: wtPath },
    { daemon: fake.daemon },
  );
  assert.equal(spawnReply.ok, true);
  if (spawnReply.ok) {
    assert.equal(spawnReply.leadAgentId, leadEnsure.agentId);
    assert.equal(spawnReply.workspaceId, "ws-wt-1");
    assert.equal(spawnReply.projectSlug, project.slug);
  }
  assert.deepEqual(createdWorkspaces, [
    {
      // v0.0.31 (ADR 0017 §5): the Task worktree Workspace title is role-first
      // (`Peer · <Task>`, no <project-slug> hash) — the parallel titles track's law.
      title: "Peer · T-WS-1",
      source: { kind: "directory", path: wtPath, projectId: "prj-proj-root" },
    },
  ]);
  assert.equal(readProjectRegistration(stateDir, project.slug)?.taskWorkspaces?.["T-WS-1"], "ws-wt-1");

  // Seed a dead worker agent and test respawn: archives died_agent and reuses taskWorkspaces["T-WS-1"].
  const deadWorker = await fake.daemon.agents.create({
    config: { provider: "opencode/glm-5.1" },
    cwd: wtPath,
    title: "factory T-WS-1 (dead)",
    labels: { seat: "agent", project: project.slug, task: "T-WS-1" },
  });
  const respawnReply = await handleSpoolRequest(
    factory,
    { id: "rsp-ws-1", kind: "respawn", task: "T-WS-1", provider: "opencode/glm-5.1", died_agent: deadWorker.id },
    { daemon: fake.daemon },
  );
  assert.equal(respawnReply.ok, true);
  if (respawnReply.ok) {
    assert.equal(respawnReply.leadAgentId, leadEnsure.agentId);
    assert.equal(respawnReply.workspaceId, "ws-wt-1");
    assert.equal(respawnReply.projectSlug, project.slug);
  }
  assert.ok(fake.archived.includes(deadWorker.id), "respawn archived superseded died_agent");
  assert.equal(createdWorkspaces.length, 1, "respawn reused the existing taskWorkspaces[T-WS-1] entry");

  // Seed replacement live worker, run claim + meter, verify meter archives finished worker.
  const liveWorker = await fake.daemon.agents.create({
    config: { provider: "opencode/glm-5.1" },
    cwd: wtPath,
    title: "factory T-WS-1 (live)",
    labels: { seat: "agent", project: project.slug, task: "T-WS-1" },
  });
  const claim1 = await factory.claim({ task: "T-WS-1", sha: headSha, agent: liveWorker.id, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(claim1.verdict, "green");

  const meterReply = await handleSpoolRequest(
    factory,
    { id: "m-ws-1", kind: "meter", task: "T-WS-1", provider: "opencode/glm-5.1", agent: liveWorker.id, usage: { inputTokens: 100, outputTokens: 50 } },
    { daemon: fake.daemon },
  );
  assert.equal(meterReply.ok, true);
  assert.ok(fake.archived.includes(liveWorker.id), "meter archived finished working Agent");

  // Accept T-WS-1: archives taskWorkspaces[T-WS-1] and removes it from project.json.
  const accept1 = await handleSpoolRequest(factory, { id: "a-ws-1", kind: "accept", task: "T-WS-1", attempt: 1, by: "owner", submitter: "owner" }, { daemon: fake.daemon });
  assert.ok(accept1.ok, accept1.ok ? "" : accept1.message);
  assert.ok(archivedWorkspaces.includes("ws-wt-1"), "accept archived the Task worktree Paseo workspace");
  assert.equal(
    readProjectRegistration(stateDir, project.slug)?.taskWorkspaces?.["T-WS-1"],
    undefined,
    "accept removed taskWorkspaces[T-WS-1] from project.json",
  );
});

// ---- v0.0.31 (ADR 0017 §5): the co-located Supervisor/Lead workspace & safe record sweep seams ----

test("v0.0.31 (ADR 0017 §2/§5): spawn titles the Task worktree Workspace `Peer · <Task> — <short summary>` and workspaces.open never overwrites a persisted workspaceId", async (t) => {
  const { factory, fake, stateDir } = makeSurface(t, []);
  const project = makeProject(t, "ws-task-title");
  writeLanes(stateDir, { agent: "opencode/glm-5.1" });

  const createdWorkspaces: { title: string; source: { kind: "directory"; path: string; projectId?: string } }[] = [];
  fake.daemon.workspaces = {
    // The spec's Problem-1 trap: opening the project root resolves a
    // DIFFERENT `local_checkout` Workspace than the Supervisor's main one.
    open: async () => ({ id: "ws-local-checkout", projectId: "prj-backfill" }),
    create: async ({ title, source }) => {
      createdWorkspaces.push({ title, source });
      return { id: `ws-wt-${createdWorkspaces.length}`, projectId: source.projectId ?? null };
    },
    archive: async () => ({ archivedAt: new Date().toISOString(), error: null }),
    ref: () => ({
      agents: {
        create: async (options) => fake.daemon.agents.create({ ...options, cwd: project.root }),
      },
    }),
  };

  // What injectSessionEnv persisted when the native Supervisor opened: the
  // main workspaceId, but no paseoProjectId yet (unknown until backfill).
  writeProjectRegistration(stateDir, project.slug, { root: project.root, workspaceId: "wks_sup_main" });

  factory.setContract({
    task: "T-WS-2",
    workspace: project.root,
    gate: "test -f out.txt",
    artifact: "out.txt",
    by: "lead",
    description: "Add login screen. More detail follows in the second clause.",
  });
  const wtPrep = prepareTaskWorktree({ stateDir, workspace: project.root, task: "T-WS-2" });
  assert.ok(wtPrep.ok, wtPrep.ok ? "" : wtPrep.reason);
  writeFileSync(join(wtPrep.path, "out.txt"), "ok\n");
  gitCommitAll(wtPrep.path, "out");

  const spawnReply = await handleSpoolRequest(
    factory,
    { id: "sp-ws-2", kind: "spawn", task: "T-WS-2", provider: "opencode/glm-5.1", arity: 1, worktree: wtPrep.path },
    { daemon: fake.daemon },
  );
  assert.equal(spawnReply.ok, true);
  // Testing Decision seam 1's description arm: the first clause of
  // contract.description rides the title — `Peer · <Task> — <short summary>`,
  // never a <project-slug> prefix.
  assert.deepEqual(createdWorkspaces, [
    {
      title: "Peer · T-WS-2 — Add login screen",
      source: { kind: "directory", path: wtPrep.path, projectId: "prj-backfill" },
    },
  ]);
  // The never-overwrite law: the open only backfilled the unknown
  // paseoProjectId — the Supervisor's persisted workspaceId survives.
  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.workspaceId, "wks_sup_main", "workspaces.open never overwrites the persisted Supervisor workspaceId");
  assert.equal(reg?.paseoProjectId, "prj-backfill", "the open backfilled the unknown paseoProjectId");
  assert.equal(reg?.taskWorkspaces?.["T-WS-2"], "ws-wt-1");
});

test("v0.0.31 (ADR 0017 §5) + v0.6.1 (ADR 0057 §4): leadEnsure creates an unparented Lead INSIDE the Supervisor's wks_sup_main via workspaces.ref(...).agents.create — no second workspace opened", async (t) => {
  const project = makeProject(t, "colocated-lead");
  const { stateDir, handlers, fake } = makeSurface(t, [
    // The native New Chat Supervisor: session_open bound it and its workspace.
    { id: "native-sup-1", provider: "factory-supervisor", title: "Build the game", cwd: project.root, workspaceId: "wks_sup_main" },
  ]);
  writeLanes(stateDir, { lead: "opencode/glm-5.1" });
  // What the session_open binding persisted (injectSessionEnv's law): the
  // Supervisor's workspaceId plus the daemon's project id.
  writeProjectRegistration(stateDir, project.slug, {
    root: project.root,
    supervisor: "native-sup-1",
    workspaceId: "wks_sup_main",
    paseoProjectId: "prj_sup_main",
  });

  const openedWorkspaces: string[] = [];
  const wsCreatedAgents: { workspaceId: string; title: string; parent?: string }[] = [];
  fake.daemon.workspaces = {
    open: async ({ cwd }) => {
      openedWorkspaces.push(cwd);
      return { id: "wks_other_checkout", projectId: "prj_other" };
    },
    create: async () => ({ id: "wks-unused", projectId: null }),
    archive: async () => ({ archivedAt: new Date().toISOString() }),
    ref: (workspaceId: string) => ({
      agents: {
        create: async (options) => {
          wsCreatedAgents.push({ workspaceId, title: options.title, ...(options.parent === undefined ? {} : { parent: options.parent }) });
          return fake.daemon.agents.create({ ...options, cwd: project.root });
        },
      },
    }),
  };

  const reply = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.created, true);
  assert.deepEqual(openedWorkspaces, [], "no second workspace is opened — Lead joins the Supervisor's main workspace as a second Agent tab");
  assert.equal(wsCreatedAgents.length, 1, "Lead was created through workspaces.ref(workspaceId).agents.create");
  assert.equal(wsCreatedAgents[0]!.workspaceId, "wks_sup_main");
  assert.equal(wsCreatedAgents[0]!.title, "Lead");
  assert.equal(wsCreatedAgents[0]!.parent, undefined, "v0.6.1: even beside a live native Supervisor the Lead carries no parent link — co-location only");
  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0]!.title, "Lead");
  // The registration keeps the Supervisor's workspace — never displaced.
  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.workspaceId, "wks_sup_main");
  assert.equal(reg?.paseoProjectId, "prj_sup_main");
  assert.equal(reg?.lead, reply.agentId);
});

test("v0.0.31 (ADR 0017 §5): a backfill workspaces.open never displaces the Supervisor's resolved workspaceId", async (t) => {
  const project = makeProject(t, "backfill-ws");
  const { stateDir, handlers, fake } = makeSurface(t, [
    { id: "agent-sup-live", labels: { seat: "supervisor", project: project.slug }, title: "Supervisor", cwd: project.root, workspaceId: "wks_sup_live" },
  ]);
  // session_open persisted the workspaceId but no paseoProjectId yet.
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "agent-sup-live", workspaceId: "wks_sup_live" });

  const openedWorkspaces: string[] = [];
  const wsCreatedAgents: { workspaceId: string; title: string }[] = [];
  fake.daemon.workspaces = {
    open: async ({ cwd }) => {
      openedWorkspaces.push(cwd);
      return { id: "wks_fresh_checkout", projectId: "prj_fresh" };
    },
    create: async () => ({ id: "wks-unused", projectId: null }),
    archive: async () => ({ archivedAt: new Date().toISOString() }),
    ref: (workspaceId: string) => ({
      agents: {
        create: async (options) => {
          wsCreatedAgents.push({ workspaceId, title: options.title });
          return fake.daemon.agents.create({ ...options, cwd: project.root });
        },
      },
    }),
  };

  const reply = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.deepEqual(openedWorkspaces, [project.root], "exactly one open flew — solely to backfill the unknown paseoProjectId");
  assert.equal(wsCreatedAgents.length, 1);
  assert.equal(wsCreatedAgents[0]!.workspaceId, "wks_sup_live", "Lead still lands in the Supervisor's workspace — never the freshly opened one");
  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.workspaceId, "wks_sup_live");
  assert.equal(reg?.paseoProjectId, "prj_fresh", "the open's projectId is the backfill that landed");
});

test("v0.0.31 (ADR 0017 §4–§5): the daemon record sweep retires only the target/missing worktree, keeps siblings on disk, and sweeps orphaned local_checkouts by keep/active sets", async (t) => {
  const base = makeTempDir();
  disposeDir(t, base);
  const worktreesDir = join(base, "worktrees");
  // Sibling worktrees that still exist on disk; T-14 stays missing entirely.
  for (const task of ["T-11", "T-12", "T-13"]) mkdirSync(join(worktreesDir, task), { recursive: true });
  const project = makeProject(t, "sweep-rules");

  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "fetch_workspaces_request") {
      return {
        type: "fetch_workspaces_response",
        payload: {
          requestId: message.requestId,
          entries: [
            { id: "wks-t11", workspaceDirectory: join(worktreesDir, "T-11") },
            { id: "wks-t12", workspaceDirectory: join(worktreesDir, "T-12") },
            { id: "wks-t13", workspaceDirectory: join(worktreesDir, "T-13") },
            { id: "wks-t14", workspaceDirectory: join(worktreesDir, "T-14") },
            { id: "wks-sup-main", projectRootPath: project.root },
            { id: "wks-user-live", workspaceDirectory: project.root },
            { id: "wks-orphan-1", workspaceDirectory: project.root },
            { id: "wks-stranger", workspaceDirectory: base },
          ],
        },
      };
    }
    if (message.type === "project.list.request") {
      return {
        type: "project.list.response",
        payload: {
          requestId: message.requestId,
          projects: [
            { projectId: "prj-wt", projectRootPath: join(worktreesDir, "T-12") },
            { projectId: "prj-main", projectRootPath: project.root },
            { projectId: "prj-missing", projectRootPath: join(base, "gone") },
          ],
        },
      };
    }
    if (message.type === "archive_workspace_request") {
      return { type: "archive_workspace_response", payload: { requestId: message.requestId } };
    }
    if (message.type === "project.remove.request") {
      return { type: "project.remove.response", payload: { requestId: message.requestId } };
    }
    return null;
  });

  const swept = await cleanupDaemonWorkspacesAndProjectsViaWs(daemon.home, {
    worktreesDir,
    targetWorktreePath: join(worktreesDir, "T-12"),
    projectRoot: project.root,
    keepWorkspaceIds: ["wks-sup-main"],
    activeWorkspaceIds: ["wks-sup-main", "wks-user-live"],
  });
  assert.ok(swept.ok, swept.ok ? "" : swept.reason);
  assert.deepEqual(
    swept.removedWorkspaceIds,
    ["wks-t12", "wks-t14", "wks-orphan-1"],
    "the retired target + the missing-dir worktree record + the zero-agent local_checkout — nothing else (T-11/T-13 on disk, the kept supervisor workspace, the live-agent workspace, and the stranger all stay)",
  );
  assert.deepEqual(swept.removedProjectIds, ["prj-wt", "prj-missing"], "worktree-rooted and missing project rows always go; the live project row stays");

  // Without a target, sibling worktrees on disk survive even while another
  // task's acceptance sweeps — only records whose directory is gone archive,
  // and with no projectRoot the local_checkout rows are not the accept's business.
  const passive = await cleanupDaemonWorkspacesAndProjectsViaWs(daemon.home, { worktreesDir });
  assert.ok(passive.ok);
  assert.deepEqual(passive.removedWorkspaceIds, ["wks-t14"], "no target: only the missing-dir record archives — T-11/T-12/T-13 on disk are never touched");
  assert.deepEqual(passive.removedProjectIds, ["prj-wt", "prj-missing"]);
});

test("v0.0.31 (ADR 0017 §4): accepting T-12 while worktrees/T-11 and worktrees/T-13 still exist archives only the retired T-12 workspace (plus missing-dir records) — never the siblings", async (t) => {
  const project = makeProject(t, "accept-siblings");
  const { stateDir, factory, fake } = makeSurface(t, []);
  writeLanes(stateDir, { worker: "pi/zai/glm-5.3" });

  const worktreesDir = join(stateDir, "projects", project.slug, "worktrees");
  // Sibling parallel tasks whose worktree directories still exist on disk.
  for (const task of ["T-11", "T-13"]) mkdirSync(join(worktreesDir, task), { recursive: true });

  const archiveRequests: string[] = [];
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "fetch_workspaces_request") {
      return {
        type: "fetch_workspaces_response",
        payload: {
          requestId: message.requestId,
          entries: [
            { id: "wks-t11", workspaceDirectory: join(worktreesDir, "T-11") },
            { id: "wks-t12", workspaceDirectory: join(worktreesDir, "T-12") },
            { id: "wks-t13", workspaceDirectory: join(worktreesDir, "T-13") },
            { id: "wks-t14", workspaceDirectory: join(worktreesDir, "T-14") },
          ],
        },
      };
    }
    if (message.type === "project.list.request") {
      return { type: "project.list.response", payload: { requestId: message.requestId, projects: [] } };
    }
    if (message.type === "archive_workspace_request") {
      archiveRequests.push(String(message.workspaceId));
      return { type: "archive_workspace_response", payload: { requestId: message.requestId } };
    }
    return null;
  });

  const archivedWorkspaces: string[] = [];
  fake.daemon.workspaces = {
    open: async () => ({ id: "ws-main", projectId: "prj-main" }),
    create: async () => ({ id: "ws-wt", projectId: "prj-main" }),
    archive: async (wsId: string) => {
      archivedWorkspaces.push(wsId);
    },
    ref: () => ({
      agents: {
        create: async (opts) => fake.daemon.agents.create({ ...opts, cwd: project.root }),
      },
    }),
  };
  // deps.home targets the fake WS daemon so the REAL bridge sweep runs.
  const handlers = createSurfaceHandlers({ factory, stateDir, home: daemon.home, daemon: fake.daemon });

  // A green, landed T-12 whose daemon workspace record still exists.
  factory.setContract({ task: "T-12", workspace: project.root, gate: "test -f README.md", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir, workspace: project.root, task: "T-12" });
  assert.ok(wt.ok, wt.ok ? "" : wt.reason);
  writeFileSync(join(wt.path, "t12.txt"), "ok\n");
  const headSha = gitCommitAll(wt.path, "T-12 work");
  factory.requestSpawn({ task: "T-12", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  const claim = await factory.claim({ task: "T-12", sha: headSha, agent: "agent-t12", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(claim.verdict, "green");
  writeProjectRegistration(stateDir, project.slug, { root: project.root, taskWorkspaces: { "T-12": "wks-t12" } });

  const reply = await handleSpoolRequest(factory, { id: "a-t12", kind: "accept", task: "T-12", attempt: 1, by: "owner", submitter: "owner" }, { daemon: fake.daemon, home: daemon.home });
  assert.ok(reply.ok, reply.ok ? "" : reply.message);

  // The accepted task's own workspace archives (the direct in-process act)…
  assert.deepEqual(archivedWorkspaces, ["wks-t12"]);
  // …and the daemon-record sweep retires exactly the T-12 row (the landing
  // removed its worktree directory, and it is the explicitly retired target)
  // plus the missing-dir T-14 record — never the sibling T-11/T-13 rows
  // whose directories still exist on disk.
  assert.deepEqual(archiveRequests, ["wks-t12", "wks-t14"]);
});

test("v0.0.31 (ADR 0017 §5): a Supervisor ensure sweeps the Project's orphaned local_checkout workspaces — the active Supervisor workspace and any workspace hosting a live agent survive", async (t) => {
  const project = makeProject(t, "orphan-sweep");
  const { stateDir, factory, fake } = makeSurface(t, [
    { id: "agent-sup-live", labels: { seat: "supervisor", project: project.slug }, title: "Supervisor", cwd: project.root, workspaceId: "wks-sup-main" },
    // A user's active chat at the same project root — never ours to touch.
    { id: "agent-user-chat", title: "Refactor the parser", cwd: project.root, workspaceId: "wks-user-live" },
  ]);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "agent-sup-live", workspaceId: "wks-sup-main" });

  const worktreesDir = join(stateDir, "projects", project.slug, "worktrees");
  mkdirSync(join(worktreesDir, "T-77"), { recursive: true }); // a sibling worktree still on disk

  const archiveRequests: string[] = [];
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "fetch_workspaces_request") {
      return {
        type: "fetch_workspaces_response",
        payload: {
          requestId: message.requestId,
          entries: [
            { id: "wks-sup-main", workspaceDirectory: project.root },
            { id: "wks-user-live", projectRootPath: project.root },
            { id: "wks-orphan-1", workspaceDirectory: project.root },
            { id: "wks-orphan-2", projectRootPath: project.root },
            { id: "wks-t77", workspaceDirectory: join(worktreesDir, "T-77") },
          ],
        },
      };
    }
    if (message.type === "project.list.request") {
      return { type: "project.list.response", payload: { requestId: message.requestId, projects: [] } };
    }
    if (message.type === "archive_workspace_request") {
      archiveRequests.push(String(message.workspaceId));
      return { type: "archive_workspace_response", payload: { requestId: message.requestId } };
    }
    return null;
  });

  const handlers = createSurfaceHandlers({ factory, stateDir, home: daemon.home, daemon: fake.daemon });

  const reply = await handlers.supervisorEnsure({ projectRoot: project.root });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.created, false, "the live Supervisor is reused, not duplicated");
  assert.deepEqual(
    archiveRequests,
    ["wks-orphan-1", "wks-orphan-2"],
    "only the zero-agent local_checkout rows archive — the Supervisor's workspace, the live user chat's workspace, and the on-disk sibling worktree all survive",
  );
  // The registration's binding is untouched by the sweep.
  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.supervisor, "agent-sup-live");
  assert.equal(reg?.workspaceId, "wks-sup-main");
});

test("v0.0.31 (ADR 0017 §5): projectReset sweeps the Project's orphaned local_checkout workspaces while the still-live Supervisor/Lead workspace survives", async (t) => {
  const project = makeProject(t, "reset-orphans");
  const { stateDir, factory, fake } = makeSurface(t, []);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, workspaceId: "ws-main" });

  const archiveRequests: string[] = [];
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "fetch_workspaces_request") {
      return {
        type: "fetch_workspaces_response",
        payload: {
          requestId: message.requestId,
          entries: [
            { id: "ws-main", workspaceDirectory: project.root },
            { id: "wks-orphan-1", workspaceDirectory: project.root },
            { id: "wks-orphan-2", projectRootPath: project.root },
          ],
        },
      };
    }
    if (message.type === "project.list.request") {
      return { type: "project.list.response", payload: { requestId: message.requestId, projects: [] } };
    }
    if (message.type === "archive_workspace_request") {
      archiveRequests.push(String(message.workspaceId));
      return { type: "archive_workspace_response", payload: { requestId: message.requestId } };
    }
    return null;
  });

  fake.daemon.workspaces = {
    open: async () => ({ id: "ws-main", projectId: "prj-main" }),
    create: async () => ({ id: "ws-wt", projectId: "prj-main" }),
    archive: async () => ({ archivedAt: new Date().toISOString() }),
    ref: () => ({
      agents: {
        create: async (opts) => fake.daemon.agents.create({ ...opts, cwd: project.root }),
      },
    }),
  };
  const handlers = createSurfaceHandlers({ factory, stateDir, home: daemon.home, daemon: fake.daemon });

  const reply = await handlers.projectReset({ projectRoot: project.root });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.deepEqual(
    archiveRequests,
    ["wks-orphan-1", "wks-orphan-2"],
    "the reset archives the zero-agent local_checkout rows; the registration's ws-main rode the keep set at sweep time (seats retire after the sweep)",
  );
});

test("foldTasks scopes attempts, status, needsHumanReason, lane, cost, and choke to the task's current Contract epoch (v0.0.24)", (t) => {
  const { factory } = makeSurface(t);
  // Epoch 1: contract T-01, 3 red attempts, choke events, meter, and needs_human.
  factory.ledger.append({
    event: "contract_set",
    task: "T-01",
    workspace: "/tmp/ws-old",
    gate: "false",
    artifact: "src/old.ts",
    description: "Old epoch",
  });
  factory.ledger.append({ event: "spawn_dispatched", task: "T-01", provider: "opencode/old-model", arity: 1 });
  for (const attempt of [1, 2, 3]) {
    factory.ledger.append({ event: "claim_reported", task: "T-01", attempt, sha: "deadbeef" });
    factory.ledger.append({ event: "gate_started", task: "T-01", attempt, cmd: "false" });
    factory.ledger.append({ event: "gate_finished", task: "T-01", attempt, exit: 1, verdict: "red", note: "failed" });
    factory.ledger.append({ event: "report_written", task: "T-01", attempt, path: `report-T-01-${attempt}.md` });
  }
  const lastGate = factory.ledger.eventsFor("T-01").findLast((e) => e.event === "gate_finished")!;
  factory.ledger.append({ event: "permit_denied", task: "T-01", agent: "ag-1", name: "Write", kind: "tool", rule: "scope:outside", reason: "outside" });
  factory.ledger.append({ event: "meter_written", task: "T-01", provider: "opencode/old-model", usage: { totalCostUsd: 0.42 } });
  factory.ledger.append({ event: "needs_human", task: "T-01", reason: "attempt-ceiling", evidence: { attempt: 3, gate: lastGate.seq } });

  const beforeRecontract = foldTasks(factory.ledger.events);
  assert.equal(beforeRecontract.length, 1);
  assert.equal(beforeRecontract[0]?.status, "needs-human");
  assert.equal(beforeRecontract[0]?.attempts.length, 3);
  assert.equal(beforeRecontract[0]?.needsHumanReason, "attempt-ceiling");

  // Epoch 2: re-contract T-01 with updated contract metadata.
  const c2 = factory.ledger.append({
    event: "contract_set",
    task: "T-01",
    workspace: "/tmp/ws-new",
    gate: "npm test",
    artifact: "src/new.ts",
    description: "New epoch",
  });

  const afterRecontract = foldTasks(factory.ledger.events);
  assert.equal(afterRecontract.length, 1);
  assert.equal(afterRecontract[0]?.task, "T-01");
  assert.equal(afterRecontract[0]?.status, "waiting");
  assert.deepEqual(afterRecontract[0]?.attempts, []);
  assert.equal(afterRecontract[0]?.needsHumanReason, null);
  assert.equal(afterRecontract[0]?.description, "New epoch");
  assert.equal(afterRecontract[0]?.workspace, "/tmp/ws-new");
  assert.equal(afterRecontract[0]?.lane, null);
  assert.equal(afterRecontract[0]?.costState, "none");
  assert.equal(afterRecontract[0]?.costUsd, null);
  assert.deepEqual(afterRecontract[0]?.choke, { allowed: 0, denied: 0, blocked: 0 });
  assert.equal(afterRecontract[0]?.lastSeq, c2.seq);

  // Subsequent attempt in epoch 2 folds as attempt #1 and ready-to-accept.
  factory.ledger.append({ event: "spawn_dispatched", task: "T-01", provider: "opencode/new-model", arity: 1 });
  factory.ledger.append({ event: "claim_reported", task: "T-01", attempt: 1, sha: "cafebabe" });
  factory.ledger.append({ event: "gate_started", task: "T-01", attempt: 1, cmd: "npm test" });
  factory.ledger.append({ event: "gate_finished", task: "T-01", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: "cafebabe" });
  const r2 = factory.ledger.append({ event: "report_written", task: "T-01", attempt: 1, path: "report-T-01-1.md" });

  const afterEpoch2Attempt = foldTasks(factory.ledger.events);
  assert.equal(afterEpoch2Attempt[0]?.status, "ready-to-accept");
  assert.equal(afterEpoch2Attempt[0]?.attempts.length, 1);
  assert.equal(afterEpoch2Attempt[0]?.attempts[0]?.n, 1);
  assert.equal(afterEpoch2Attempt[0]?.attempts[0]?.verdict, "green");
  assert.equal(afterEpoch2Attempt[0]?.needsHumanReason, null);
  assert.equal(afterEpoch2Attempt[0]?.lane, "opencode/new-model");
  assert.equal(afterEpoch2Attempt[0]?.lastSeq, r2.seq);
});

// ---- v0.0.24 (ADR 0015): Thinking Variant Sanitization & Seat Self-Healing -------------------

test("v0.0.24 (ADR 0015 §1): sanitizeLaneWithProviders strips unsupported :thinking variants when model advertises thinkingOptions: [] or omits the requested variant", () => {
  const providers: ProviderEntry[] = [
    {
      provider: "opencode",
      available: true,
      models: [
        { id: "opencode/nemotron-3-ultra-free", label: "Nemotron 3 Ultra Free", thinkingOptions: [] },
        {
          id: "opencode/nemotron-3.5-super-vl-free",
          label: "Nemotron 3.5 Super VL Free",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
        { id: "opencode/glm-5.1", label: "GLM 5.1", thinkingOptions: null },
      ],
    },
  ];

  // 1. Model with thinkingOptions: [] strips :max (whether model has inner opencode/ prefix or not)
  assert.equal(
    sanitizeLaneWithProviders("opencode/opencode/nemotron-3-ultra-free:max", providers),
    "opencode/opencode/nemotron-3-ultra-free",
  );
  assert.equal(
    sanitizeLaneWithProviders("opencode/nemotron-3-ultra-free:max", providers),
    "opencode/nemotron-3-ultra-free",
  );
  assert.equal(
    sanitizeLaneWithProviders("opencode/opencode/nemotron-3-ultra-free", providers),
    "opencode/opencode/nemotron-3-ultra-free",
  );

  // 2. Model with non-empty thinkingOptions strips unsupported :max, keeps supported :high
  assert.equal(
    sanitizeLaneWithProviders("opencode/opencode/nemotron-3.5-super-vl-free:max", providers),
    "opencode/opencode/nemotron-3.5-super-vl-free",
  );
  assert.equal(
    sanitizeLaneWithProviders("opencode/opencode/nemotron-3.5-super-vl-free:high", providers),
    "opencode/opencode/nemotron-3.5-super-vl-free:high",
  );

  // 3. Model with thinkingOptions: null or unknown provider/model preserves :max
  assert.equal(sanitizeLaneWithProviders("opencode/opencode/glm-5.1:max", providers), "opencode/opencode/glm-5.1:max");
  assert.equal(sanitizeLaneWithProviders("pi/zai/glm-5.3:max", providers), "pi/zai/glm-5.3:max");
  assert.equal(sanitizeLaneWithProviders("eye.json", providers), "eye.json");
});

test("v0.0.24 (ADR 0015 §1): lanesSet sanitizes unsupported :thinking before saving lanes.json and calls setAgentThinking(id, '') to clear stale thinkingOptionId on live seats", async (t) => {
  const project = makeProject(t, "lanes-sanitize");
  const { stateDir, handlers, fake, modelSyncs, thinkingSyncs } = makeSurface(t, [
    {
      id: "agent-sup-san",
      labels: { seat: "supervisor", project: project.slug },
      provider: "opencode/opencode/nemotron-3.5-super-vl-free",
      model: "opencode/nemotron-3.5-super-vl-free",
      thinkingOptionId: "max",
    },
    {
      id: "agent-lead-san",
      labels: { seat: "lead", project: project.slug },
      provider: "opencode/opencode/nemotron-3.5-super-vl-free",
      model: "opencode/nemotron-3.5-super-vl-free",
      thinkingOptionId: "max",
    },
  ]);

  fake.daemon.providers = {
    listAvailable: async () => ({
      providers: [{ provider: "opencode", available: true }],
    }),
    listModels: async () => ({
      models: [
        { id: "opencode/nemotron-3-ultra-free", label: "Nemotron 3 Ultra Free", thinkingOptions: [] },
        {
          id: "opencode/nemotron-3.5-super-vl-free",
          label: "Nemotron 3.5 Super VL Free",
          thinkingOptions: [{ id: "max", label: "Max" }],
        },
      ],
    }),
  };

  // 1. Setting supervisor to opencode/opencode/nemotron-3-ultra-free:max strips :max before saving and clears thinkingOptionId ("") on live seat.
  const supReply = await handlers.lanesSet({
    lane: "supervisor",
    value: "opencode/opencode/nemotron-3-ultra-free:max",
    projectRoot: project.root,
  });
  assert.ok(supReply.ok, supReply.ok ? "" : supReply.error);
  assert.equal(supReply.lanes.supervisor, "opencode/opencode/nemotron-3-ultra-free", ":max was stripped before persisting");
  assert.deepEqual(modelSyncs, [{ agentId: "agent-sup-san", model: "opencode/nemotron-3-ultra-free" }]);
  assert.deepEqual(
    thinkingSyncs,
    [{ agentId: "agent-sup-san", thinkingOptionId: "" }],
    "setAgentThinking(id, '') was called to clear the stale :max on the live Supervisor",
  );

  // 2. Setting lead to opencode/opencode/nemotron-3-ultra-free (no :thinking in input, but live Lead has thinkingOptionId: "max") also clears thinkingOptionId ("").
  const leadReply = await handlers.lanesSet({
    lane: "lead",
    value: "opencode/opencode/nemotron-3-ultra-free",
    projectRoot: project.root,
  });
  assert.ok(leadReply.ok, leadReply.ok ? "" : leadReply.error);
  assert.equal(leadReply.lanes.lead, "opencode/opencode/nemotron-3-ultra-free");
  assert.deepEqual(modelSyncs[1], { agentId: "agent-lead-san", model: "opencode/nemotron-3-ultra-free" });
  assert.deepEqual(
    thinkingSyncs[1],
    { agentId: "agent-lead-san", thinkingOptionId: "" },
    "setAgentThinking(id, '') was called to clear thinkingOptionId when switching from :max to a model with no thinking suffix",
  );

  // 3. Setting worker to opencode/opencode/nemotron-3-ultra-free:max also sanitizes before saving to lanes.json.
  const workerReply = await handlers.lanesSet({
    lane: "worker",
    value: "opencode/opencode/nemotron-3-ultra-free:max",
    projectRoot: project.root,
  });
  assert.ok(workerReply.ok, workerReply.ok ? "" : workerReply.error);
  assert.equal(workerReply.lanes.worker, "opencode/opencode/nemotron-3-ultra-free");

  const persisted = JSON.parse(readFileSync(join(stateDir, "projects", project.slug, "lanes.json"), "utf8")) as Record<string, string>;
  assert.deepEqual(persisted, {
    supervisor: "opencode/opencode/nemotron-3-ultra-free",
    lead: "opencode/opencode/nemotron-3-ultra-free",
    worker: "opencode/opencode/nemotron-3-ultra-free",
  });

  // 4. cachedProviders() returns the cached provider catalog and sanitizeLane() strips unsupported :thinking suffixes.
  assert.equal(handlers.cachedProviders().length, 1);
  assert.equal(handlers.cachedProviders()[0]?.provider, "opencode");
  assert.equal(await handlers.sanitizeLane("opencode/opencode/nemotron-3-ultra-free:max"), "opencode/opencode/nemotron-3-ultra-free");
});

test("ADR 0067: sanitizeLaneWithProviders, lanesSet, lanesSetBatch, and onboardingCommit normalize legacy effort-suffixed Antigravity lanes on explicit saves", async (t) => {
  const agy017Providers: ProviderEntry[] = [
    {
      provider: "antigravity",
      available: true,
      models: [
        {
          id: "gemini-4-argon",
          label: "Gemini 4 Argon",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
        { id: "gemini-fixed", label: "Gemini Fixed", thinkingOptions: [] },
      ],
    },
  ];

  assert.equal(sanitizeLaneWithProviders("antigravity/gemini-4-argon-high", agy017Providers), "antigravity/gemini-4-argon:high");
  assert.equal(sanitizeLaneWithProviders("agy/gemini-4-argon-low", agy017Providers), "agy/gemini-4-argon:low");
  assert.equal(sanitizeLaneWithProviders("antigravity/gemini-fixed-high", agy017Providers), "antigravity/gemini-fixed-high");
  assert.equal(sanitizeLaneWithProviders("antigravity/gemini-4-argon-max", agy017Providers), "antigravity/gemini-4-argon-max");
  assert.equal(
    sanitizeLaneWithProviders("antigravity/gemini-4-argon-high", [
      {
        provider: "antigravity",
        available: true,
        models: [{ id: "gemini-4-argon-high", label: "Argon High", thinkingOptions: [] }],
      },
    ]),
    "antigravity/gemini-4-argon-high",
  );

  const project = makeProject(t, "agy-save-norm");
  const onboardRepo = makeProject(t, "agy-onboard-norm");
  const { stateDir, handlers, fake, modelSyncs, thinkingSyncs } = makeSurface(t, [
    {
      id: "agent-sup-agy",
      labels: { seat: "supervisor", project: project.slug },
      provider: "antigravity",
      model: "gemini-4-argon",
    },
  ]);

  fake.daemon.providers = {
    listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }),
    listModels: async () => ({ models: agy017Providers[0]!.models! }),
  };

  const single = await handlers.lanesSet({
    lane: "supervisor",
    value: "antigravity/gemini-4-argon-high",
    projectRoot: project.root,
  });
  assert.ok(single.ok, single.ok ? "" : single.error);
  assert.equal(single.lanes.supervisor, "antigravity/gemini-4-argon:high");
  assert.deepEqual(modelSyncs, [{ agentId: "agent-sup-agy", model: "gemini-4-argon" }]);
  assert.deepEqual(thinkingSyncs, [{ agentId: "agent-sup-agy", thinkingOptionId: "high" }]);

  const batch = await handlers.lanesSetBatch({
    lanes: { lead: "antigravity/gemini-4-argon-low", worker: "agy/gemini-4-argon-medium" },
    projectRoot: project.root,
  });
  assert.ok(batch.ok, batch.ok ? "" : batch.error);
  assert.equal(batch.lanes.lead, "antigravity/gemini-4-argon:low");
  assert.equal(batch.lanes.worker, "agy/gemini-4-argon:medium");

  const persisted = JSON.parse(readFileSync(join(stateDir, "projects", project.slug, "lanes.json"), "utf8")) as Record<string, string>;
  assert.deepEqual(persisted, {
    supervisor: "antigravity/gemini-4-argon:high",
    lead: "antigravity/gemini-4-argon:low",
    worker: "agy/gemini-4-argon:medium",
  });

  const commit = await handlers.onboardingCommit({
    folder: onboardRepo.root,
    models: { supervisor: "antigravity/gemini-4-argon-high" },
  });
  assert.ok(commit.ok, commit.ok ? "" : commit.error);
  const onboardedLanes = JSON.parse(readFileSync(join(stateDir, "projects", onboardRepo.slug, "lanes.json"), "utf8")) as Record<string, string>;
  assert.equal(onboardedLanes.supervisor, "antigravity/gemini-4-argon:high");
});

test("ADR 0067: profilesApply and onboardingCommit with profileId persist normalized Antigravity lanes to lanes.json without mutating profiles.json on disk, and profilesSave normalizes explicit saves", async (t) => {
  const project = makeProject(t, "agy-profile-apply");
  const onboardRepo = makeProject(t, "agy-profile-onboard");
  const { stateDir, handlers, fake, modelSyncs, thinkingSyncs } = makeSurface(t, [
    {
      id: "agent-sup-prof",
      labels: { seat: "supervisor", project: project.slug },
      provider: "antigravity",
      model: "gemini-4-argon-medium",
    },
  ]);

  // Seed legacy profile directly on disk (simulating a pre-0.17.1 or vault-synced profiles.json).
  const legacyProfileLanes = {
    supervisor: "antigravity/gemini-4-argon-high",
    lead: "antigravity/gemini-4-argon-medium",
    worker: "agy/gemini-4-argon-low",
    watch: "pi/zcode/glm-5.3",
    freshEyes: "eye.json",
  };
  writeFileSync(
    join(stateDir, "profiles.json"),
    `${JSON.stringify({
      profiles: {
        "legacy-agy": {
          name: "Legacy Agy",
          lanes: legacyProfileLanes,
          updatedAt: "2026-11-20T00:00:00.000Z",
        },
      },
    }, null, 2)}\n`,
  );

  fake.daemon.providers = {
    listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }),
    listModels: async () => ({
      models: [
        {
          id: "gemini-4-argon",
          label: "Gemini 4 Argon",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
      ],
    }),
  };

  const applied = await handlers.profilesApply({ profileId: "legacy-agy", projectRoot: project.root });
  assert.ok(applied.ok, applied.ok ? "" : applied.error);
  assert.equal(applied.lanes.supervisor, "antigravity/gemini-4-argon:high");
  assert.equal(applied.lanes.lead, "antigravity/gemini-4-argon:medium");
  assert.equal(applied.lanes.worker, "agy/gemini-4-argon:low");
  assert.deepEqual(modelSyncs, [{ agentId: "agent-sup-prof", model: "gemini-4-argon" }]);
  assert.deepEqual(thinkingSyncs, [{ agentId: "agent-sup-prof", thinkingOptionId: "high" }]);

  const persistedLanes = JSON.parse(readFileSync(join(stateDir, "projects", project.slug, "lanes.json"), "utf8")) as Record<string, string>;
  assert.deepEqual(persistedLanes, {
    supervisor: "antigravity/gemini-4-argon:high",
    lead: "antigravity/gemini-4-argon:medium",
    worker: "agy/gemini-4-argon:low",
    watch: "pi/zcode/glm-5.3",
    freshEyes: "eye.json",
  });

  // Legacy profile entry inside profiles.json must remain unmutated on disk (cross-host 0.16.x compatibility).
  const profilesFile = JSON.parse(readFileSync(join(stateDir, "profiles.json"), "utf8")) as {
    profiles: Record<string, { lanes: Record<string, string> }>;
  };
  assert.deepEqual(profilesFile.profiles["legacy-agy"]?.lanes, legacyProfileLanes);

  // Snapshot sees the normalized lanes and recognizes the applied profile as unmodified.
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.activeProfileId, "legacy-agy");
  assert.equal(snap.view.activeProfileModified, false);

  // Onboarding commit with legacy profileId also persists normalized lanes to the new Project's lanes.json.
  const commit = await handlers.onboardingCommit({
    folder: onboardRepo.root,
    profileId: "legacy-agy",
  });
  assert.ok(commit.ok, commit.ok ? "" : commit.error);
  const onboardLanes = JSON.parse(readFileSync(join(stateDir, "projects", onboardRepo.slug, "lanes.json"), "utf8")) as Record<string, string>;
  assert.equal(onboardLanes.supervisor, "antigravity/gemini-4-argon:high");
  assert.equal(onboardLanes.worker, "agy/gemini-4-argon:low");

  // Explicit Owner profile save normalizes legacy Antigravity lanes when the live catalog supports it.
  const explicitSave = await handlers.profilesSave({
    name: "Normalized Agy",
    lanes: legacyProfileLanes,
  });
  assert.ok(explicitSave.ok, explicitSave.ok ? "" : explicitSave.error);
  assert.equal(explicitSave.profile.lanes.supervisor, "antigravity/gemini-4-argon:high");
  assert.equal(explicitSave.profile.lanes.worker, "agy/gemini-4-argon:low");
});

test("ADR 0067: snapshot, seatsDirectory, and seat launch normalize legacy Antigravity lanes in memory without mutating lanes.json or profiles.json on disk", async (t) => {
  const project = makeProject(t, "agy-read-norm");
  const { stateDir, handlers, fake } = makeSurface(t, [
    {
      id: "agent-sup-legacy",
      labels: { seat: "supervisor", project: project.slug },
      provider: "factory-supervisor",
      thinkingOptionId: "high",
      cwd: project.root,
    },
  ]);

  const legacyMachineRaw = `${JSON.stringify({
    supervisor: "antigravity/gemini-4-argon-high",
    lead: "antigravity/gemini-4-argon-medium",
    worker: "antigravity/gemini-4-argon-low",
  }, null, 2)}\n`;
  const legacyProjectRaw = `${JSON.stringify({
    supervisor: "antigravity/gemini-4-argon-high",
    lead: "agy/gemini-4-argon-medium",
    worker: "antigravity/gemini-4-argon-low",
  }, null, 2)}\n`;
  const legacyProfilesRaw = `${JSON.stringify({
    profiles: {
      "legacy-agy": {
        name: "Legacy Agy",
        lanes: {
          supervisor: "antigravity/gemini-4-argon-high",
          lead: "agy/gemini-4-argon-medium",
          worker: "antigravity/gemini-4-argon-low",
          watch: "pi/zcode/glm-5.3",
          freshEyes: "pi/zcode/glm-5.3",
        },
        updatedAt: "2026-11-20T00:00:00.000Z",
      },
    },
    activeProfileByScope: { [project.slug]: "legacy-agy" },
  }, null, 2)}\n`;

  writeFileSync(join(stateDir, "lanes.json"), legacyMachineRaw);
  mkdirSync(join(stateDir, "projects", project.slug), { recursive: true });
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "agent-sup-legacy" });
  writeFileSync(join(stateDir, "projects", project.slug, "lanes.json"), legacyProjectRaw);
  writeFileSync(join(stateDir, "profiles.json"), legacyProfilesRaw);

  fake.daemon.providers = {
    listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }),
    listModels: async () => ({
      models: [
        {
          id: "gemini-4-argon",
          label: "Gemini 4 Argon",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
      ],
    }),
  };

  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.lanes.supervisor, "antigravity/gemini-4-argon:high");
  assert.equal(snap.view.lanes.lead, "agy/gemini-4-argon:medium");
  assert.equal(snap.view.lanes.worker, "antigravity/gemini-4-argon:low");
  assert.equal(snap.view.machineLanes.supervisor, "antigravity/gemini-4-argon:high");
  assert.deepEqual(snap.view.panel.seats?.supervisor.lane, { provider: "antigravity", model: "gemini-4-argon", thinking: "high", scope: "project" });
  assert.deepEqual(snap.view.panel.seats?.lead.lane, { provider: "agy", model: "gemini-4-argon", thinking: "medium", scope: "project" });
  assert.deepEqual(snap.view.panel.defaultWorker?.lane, { provider: "antigravity", model: "gemini-4-argon", thinking: "low", scope: "project" });
  assert.equal(snap.view.profiles[0]?.lanes.supervisor, "antigravity/gemini-4-argon:high");
  assert.equal(snap.view.activeProfileId, "legacy-agy");
  assert.equal(snap.view.activeProfileModified, false);
  assert.equal(snap.view.supervisor?.lane?.model, "gemini-4-argon");

  const dir = await handlers.seatsDirectory({});
  assert.ok(dir.ok);
  assert.deepEqual(dir.seats[0]?.lane, { provider: "antigravity", model: "gemini-4-argon", thinking: "high", scope: "project" });

  // Launching a vacant Lead resolves normalized provider + thinkingOptionId at launch time.
  const leadEnsure = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(leadEnsure.ok, leadEnsure.ok ? "" : leadEnsure.error);
  assert.deepEqual(fake.created.at(-1)?.config, { provider: "agy/gemini-4-argon", thinkingOptionId: "medium" });

  // Disk files stay byte-for-byte unmutated across reads and seat launches!
  assert.equal(readFileSync(join(stateDir, "lanes.json"), "utf8"), legacyMachineRaw);
  assert.equal(readFileSync(join(stateDir, "projects", project.slug, "lanes.json"), "utf8"), legacyProjectRaw);
  assert.equal(readFileSync(join(stateDir, "profiles.json"), "utf8"), legacyProfilesRaw);
});

test("v0.0.24 (ADR 0015 §1–§2): ensureSeat requires handoff for errored or provider-mismatched seats and syncs healthy model/thinking in-place", async (t) => {
  const project = makeProject(t, "ensure-self-heal");
  const agents: FakeAgent[] = [
    {
      id: "agent-lead-errored",
      labels: { seat: "lead", project: project.slug },
      status: "error",
      lastError: 'Agent not found: "default"',
      provider: "opencode/opencode/nemotron-3-ultra-free",
      model: "opencode/nemotron-3-ultra-free",
    },
    {
      id: "agent-sup-drifted",
      labels: { seat: "supervisor", project: project.slug },
      status: "idle",
      provider: "opencode",
      model: "opencode/nemotron-3.5-super-vl-free",
      thinkingOptionId: "max",
    },
  ];
  const { stateDir, handlers, fake, modelSyncs, thinkingSyncs, stopped } = makeSurface(t, agents);

  fake.daemon.providers = {
    listAvailable: async () => ({
      providers: [
        { provider: "opencode", available: true },
        { provider: "claude", available: true },
      ],
    }),
    listModels: async (provider: string) => ({
      models:
        provider === "opencode"
          ? [{ id: "opencode/nemotron-3-ultra-free", label: "Nemotron 3 Ultra Free", thinkingOptions: [] }]
          : [{ id: "opus-4-8", label: "Opus 4.8", thinkingOptions: [{ id: "max", label: "Max" }] }],
    }),
  };

  // Write lanes with an unsupported :max suffix on nemotron-3-ultra-free (thinkingOptions: []).
  writeLanes(stateDir, {
    supervisor: "opencode/opencode/nemotron-3-ultra-free:max",
    lead: "opencode/opencode/nemotron-3-ultra-free:max",
  });

  // Errored seats keep their history until an explicit continuity handoff.
  const leadHeal = await handlers.leadEnsure({ projectRoot: project.root });
  assert.equal(leadHeal.ok, false);
  if (!leadHeal.ok) assert.equal(leadHeal.code, "handoff-required");
  assert.deepEqual(stopped, []);
  assert.deepEqual(fake.archived, []);
  assert.equal(fake.created.length, 0);

  // 2. Supervisor is healthy (idle) on same provider ("opencode") but drifted on model & thinkingOptionId: synced in-place!
  const supHeal = await handlers.supervisorEnsure({ projectRoot: project.root });
  assert.ok(supHeal.ok, supHeal.ok ? "" : supHeal.error);
  assert.equal(supHeal.created, false, "healthy Supervisor on same provider was reused");
  assert.equal(supHeal.agentId, "agent-sup-drifted");
  assert.deepEqual(
    modelSyncs,
    [{ agentId: "agent-sup-drifted", model: "opencode/nemotron-3-ultra-free" }],
    "drifted model was synced in-place",
  );
  assert.deepEqual(
    thinkingSyncs,
    [{ agentId: "agent-sup-drifted", thinkingOptionId: "" }],
    "stale thinkingOptionId ('max') was cleared in-place",
  );

  // Cross-family replacement requires a handoff, including this compatibility ensure door.
  writeLanes(stateDir, { supervisor: "claude/opus-4-8:max", lead: "opencode/opencode/nemotron-3-ultra-free" });
  const supSwitch = await handlers.supervisorEnsure({ projectRoot: project.root });
  assert.equal(supSwitch.ok, false);
  if (!supSwitch.ok) assert.equal(supSwitch.code, "handoff-required");
  assert.equal(fake.archived.length, 0);
  assert.equal(fake.created.length, 0, "the existing Supervisor keeps its history until handoff");
});

test("v0.0.24 (ADR 0015 §5): projectReset wipes a project's ledger events, tasks, reports, worktrees, branches, mailbox, bound workers, and seats (unless keepSeats: true) while preserving lanes.json and other projects", async (t) => {
  const projectA = makeProject(t, "reset-target");
  const projectB = makeProject(t, "reset-bystander");
  const agents: FakeAgent[] = [];
  const { stateDir, home, factory, fake, stopped } = makeSurface(t, agents);

  const archivedWorkspaces: string[] = [];
  fake.daemon.workspaces = {
    open: async () => ({ id: "ws-main", projectId: "paseo-proj-a" }),
    create: async () => ({ id: "ws-wt-1", projectId: "paseo-proj-a" }),
    archive: async (wsId: string) => {
      archivedWorkspaces.push(wsId);
    },
    ref: () => ({
      agents: {
        create: async (opts) => fake.daemon.agents.create({ ...opts, cwd: projectA.root }),
      },
    }),
  };

  const mailboxResets: string[] = [];
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fake.daemon,
    stopAgent: async (agentId) => {
      stopped.push(agentId);
      return { ok: true };
    },
    resetProjectMailbox: (slug) => {
      mailboxResets.push(slug);
    },
  });

  // Save project-scoped lanes.json for projectA.
  saveLanes(stateDir, { supervisor: "pi/zai/glm-5.3", lead: "pi/zai/glm-5.3", worker: "pi/zai/glm-5.3" }, projectA.slug);
  const projectALanesFile = join(stateDir, "projects", projectA.slug, "lanes.json");
  assert.equal(existsSync(projectALanesFile), true);

  // Ensure Supervisor and Lead seats for projectA.
  const supA = await handlers.supervisorEnsure({ projectRoot: projectA.root });
  const leadA = await handlers.leadEnsure({ projectRoot: projectA.root });
  assert.ok(supA.ok && leadA.ok);

  // Contract T-RESET-1 in projectA with a real git worktree & branch factory/T-RESET-1, plus a claim.
  const contractA = factory.setContract({ task: "T-RESET-1", workspace: projectA.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir, workspace: projectA.root, task: "T-RESET-1" });
  assert.ok(wt.ok, wt.ok ? "" : wt.reason);
  assert.equal(existsSync(wt.path), true);
  factory.requestSpawn({ task: "T-RESET-1", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  const claimOut = await factory.claim({ task: "T-RESET-1", sha: contractA.base!, agent: "agent-worker-reset-1", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(existsSync(claimOut.reportPath), true);

  // Seed a live working agent bound to T-RESET-1 in the daemon.
  agents.push({
    id: "agent-worker-reset-1",
    labels: { seat: "agent", project: projectA.slug, task: "T-RESET-1" },
    cwd: wt.path,
    status: "running",
  });

  // Seed mailbox.jsonl, lead-handoff.md, notebook.md, and extra fields in project.json for projectA.
  const projectADir = join(stateDir, "projects", projectA.slug);
  enqueueLeadMail(join(projectADir, "mailbox.jsonl"), { from: "owner", kind: "directive", text: "build it" });
  writeFileSync(join(projectADir, "lead-handoff.md"), "# handoff\n");
  writeFileSync(join(projectADir, "notebook.md"), "## 1. Verification & Run Recipe\n");
  writeProjectRegistration(stateDir, projectA.slug, {
    root: projectA.root,
    rotationState: "handing_over",
    handoffRequestedAt: "2026-10-20T00:00:00.000Z",
    taskWorkspaces: { "T-RESET-1": "ws-wt-1" },
    dispatchers: ["chat-dispatcher-1"],
  });

  // Contract T-KEEP-1 in projectB to verify other projects are undisturbed.
  factory.setContract({ task: "T-KEEP-1", workspace: projectB.root, gate: "true", artifact: "README.md" });

  // Execute full projectReset on projectA.
  const resetRes = await handlers.projectReset({ projectRoot: projectA.root });
  assert.ok(resetRes.ok, resetRes.ok ? "" : resetRes.error);
  assert.equal(resetRes.project, projectA.slug);
  assert.equal(resetRes.projectRoot, projectA.root);
  assert.deepEqual(resetRes.tasks, ["T-RESET-1"]);
  assert.ok(resetRes.purgedEvents >= 5);
  assert.ok(resetRes.removedFiles >= 1);
  assert.deepEqual(resetRes.archivedAgents, ["agent-worker-reset-1"]);
  assert.deepEqual(resetRes.archivedSeats.sort(), [supA.agentId, leadA.agentId].sort());
  assert.deepEqual(archivedWorkspaces, ["ws-wt-1"]);
  assert.deepEqual(mailboxResets, [projectA.slug]);

  // Worktree directory, factory/T-RESET-1 branch, report file, mailbox.jsonl, lead-handoff.md, and notebook.md are gone.
  assert.equal(existsSync(wt.path), false, "task worktree directory was removed");
  assert.equal(existsSync(join(projectADir, "worktrees")), false, "worktrees directory was removed");
  assert.equal(existsSync(claimOut.reportPath), false, "report file was removed");
  assert.equal(existsSync(join(projectADir, "mailbox.jsonl")), false, "mailbox.jsonl was removed");
  assert.equal(existsSync(join(projectADir, "lead-handoff.md")), false, "lead-handoff.md was removed");
  assert.equal(existsSync(join(projectADir, "notebook.md")), false, "notebook.md was removed (v0.1.0, ADR 0048: Project reset wipes the notebook alongside lead-handoff.md)");

  // lanes.json is preserved!
  assert.equal(existsSync(projectALanesFile), true, "project lanes.json must be preserved across reset");
  const preservedLanes = loadLanes(stateDir, projectA.slug);
  assert.ok(preservedLanes.ok);
  assert.equal(preservedLanes.lanes.supervisor, "pi/zcode/glm-5.3");

  // When keepSeats !== true, project.json is deleted on disk while lanes.json remains intact.
  assert.equal(existsSync(join(projectADir, "project.json")), false, "project.json is deleted when keepSeats !== true");
  assert.equal(readProjectRegistration(stateDir, projectA.slug), undefined);
  assert.match(resetRes.summary, /1 agent\(s\)/, "summary uses agent(s) vocabulary");
  assert.doesNotMatch(resetRes.summary, /worker\(s\)/);

  // Returned view has 0 tasks for projectA, while projectB's task remains intact.
  assert.equal(factory.contractFor("T-RESET-1"), undefined);
  assert.equal(factory.contractFor("T-KEEP-1")?.workspace, projectB.root);

  // Test keepSeats: true by project slug.
  const supA2 = await handlers.supervisorEnsure({ projectRoot: projectA.root });
  const leadA2 = await handlers.leadEnsure({ projectRoot: projectA.root });
  assert.ok(supA2.ok && leadA2.ok);
  factory.setContract({ task: "T-RESET-2", workspace: projectA.root, gate: "true", artifact: "README.md" });

  const keepRes = await handlers.projectReset({ project: projectA.slug, keepSeats: true });
  assert.ok(keepRes.ok, keepRes.ok ? "" : keepRes.error);
  assert.deepEqual(keepRes.tasks, ["T-RESET-2"]);
  assert.deepEqual(keepRes.archivedSeats, [], "keepSeats: true preserves live Supervisor and Lead seats");
  assert.equal(existsSync(join(projectADir, "project.json")), true, "keepSeats: true retains project.json");
  const keptReg = readProjectRegistration(stateDir, projectA.slug);
  assert.equal(keptReg?.root, projectA.root);
  assert.equal(keptReg?.supervisor, supA2.agentId);
  assert.equal(keptReg?.lead, leadA2.agentId);
  assert.equal(keptReg?.rotationState, undefined);
  assert.equal(keptReg?.taskWorkspaces, undefined);
  assert.equal(keptReg?.dispatchers, undefined);
  assert.equal(factory.contractFor("T-RESET-2"), undefined);
});

// ---- Rotate seats (ADR 0060): the Owner's one no-handover seat replacement ----

test("ADR 0060: projectRotate archives the Lead then the Supervisor, drops mail and every handover record, clears the bindings, and keeps the notebook, lanes, Ledger, worktrees and open Tasks", async (t) => {
  const project = makeProject(t, "rotate-target");
  const { stateDir, factory, fake, handlers } = makeRotateSurface(t);
  saveLanes(stateDir, { supervisor: "pi/zai/glm-5.3", lead: "pi/zai/glm-5.3", worker: "pi/zai/glm-5.3" }, project.slug);
  const lanesFile = join(stateDir, "projects", project.slug, "lanes.json");
  const supervisor = await handlers.supervisorEnsure({ projectRoot: project.root });
  const lead = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(supervisor.ok && lead.ok);

  // An open Task with a worktree but NO live Peer: it must survive the rotation.
  factory.setContract({ task: "T-ROT-1", workspace: project.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir, workspace: project.root, task: "T-ROT-1" });
  assert.ok(wt.ok, wt.ok ? "" : wt.reason);

  const projectDir = join(stateDir, "projects", project.slug);
  enqueueLeadMail(join(projectDir, "mailbox.jsonl"), { from: "owner", kind: "directive", text: "stale directive" });
  for (const name of ["lead-handoff.md", "lead-handoff-extraction.json", "supervisor-handoff.md", "supervisor-handoff-extraction.json", "handoff-lead.json", "handoff-supervisor.json", "notebook.md", "usage.json"]) {
    writeFileSync(join(projectDir, name), name === "notebook.md" ? "## 1. Verification & Run Recipe\n" : "{}\n");
  }
  writeProjectRegistration(stateDir, project.slug, {
    root: project.root,
    rotationState: "handing_over",
    handoffRequestedAt: "2026-10-20T00:00:00.000Z",
    releasedSupervisors: [{ agentId: "agent-released-old", waitingOnLead: lead.agentId, releasedAt: "2026-10-20T00:00:00.000Z" }],
    taskWorkspaces: { "T-ROT-1": "ws-wt-1" },
    dispatchers: ["chat-dispatcher-1"],
    workspaceId: "ws-main",
    paseoProjectId: "paseo-proj-1",
  });

  const reply = await handlers.projectRotate({ projectRoot: project.root });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.project, project.slug);
  assert.equal(reply.projectRoot, project.root);
  assert.deepEqual(reply.archivedSeats, [lead.agentId, supervisor.agentId], "Lead first, then Supervisor, each reported by id");
  assert.ok(fake.archived.indexOf(lead.agentId) !== -1 && fake.archived.indexOf(lead.agentId) < fake.archived.indexOf(supervisor.agentId), "the daemon archived the Lead before the Supervisor");
  assert.ok(fake.archived.includes("agent-released-old"), "a released Supervisor waiting on the Lead is archived with it");
  assert.match(reply.summary, /Rotated seats of project/);
  assert.match(reply.summary, /Supervisor \(Factory\)/, "the reply names the exact next step");

  // Mail and every handover/handoff record are gone.
  for (const name of ["mailbox.jsonl", "lead-handoff.md", "lead-handoff-extraction.json", "supervisor-handoff.md", "supervisor-handoff-extraction.json", "handoff-lead.json", "handoff-supervisor.json"]) {
    assert.equal(existsSync(join(projectDir, name)), false, `${name} was removed`);
  }
  // The Project's memory and history stay.
  assert.equal(existsSync(join(projectDir, "notebook.md")), true, "the notebook is kept");
  assert.equal(existsSync(join(projectDir, "usage.json")), true, "usage history is kept");
  assert.equal(existsSync(lanesFile), true, "lanes.json is kept");
  assert.equal(existsSync(wt.path), true, "the Task worktree is kept");
  assert.equal(factory.contractFor("T-ROT-1")?.workspace, project.root, "the open Task stays in the Ledger");

  // The registration drops the seat/handoff fields and keeps the Project's identity and workspaces.
  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.root, project.root);
  assert.equal(reg?.supervisor, undefined);
  assert.equal(reg?.lead, undefined);
  assert.equal(reg?.releasedSupervisors, undefined);
  assert.equal(reg?.rotationState, undefined);
  assert.equal(reg?.handoffRequestedAt, undefined);
  assert.equal(reg?.workspaceId, "ws-main");
  assert.equal(reg?.paseoProjectId, "paseo-proj-1");
  assert.deepEqual(reg?.taskWorkspaces, { "T-ROT-1": "ws-wt-1" });
  assert.deepEqual(reg?.dispatchers, ["chat-dispatcher-1"]);
});

test("ADR 0060: projectRotate is refused with peers-live — naming the Task and agent, an idle Peer included — and changes nothing", async (t) => {
  const project = makeProject(t, "rotate-peers");
  const agents: FakeAgent[] = [];
  const { stateDir, factory, handlers, fake, stopped } = makeRotateSurface(t, agents);
  const supervisor = await handlers.supervisorEnsure({ projectRoot: project.root });
  const lead = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(supervisor.ok && lead.ok);

  factory.setContract({ task: "T-LIVE-1", workspace: project.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir, workspace: project.root, task: "T-LIVE-1" });
  assert.ok(wt.ok, wt.ok ? "" : wt.reason);
  factory.requestSpawn({ task: "T-LIVE-1", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  // Paused by the Owner's Esc: idle, yet still the Task's live Peer.
  agents.push({ id: "agent-peer-idle", labels: { seat: "agent", project: project.slug, task: "T-LIVE-1" }, cwd: wt.path, status: "idle" });

  const projectDir = join(stateDir, "projects", project.slug);
  enqueueLeadMail(join(projectDir, "mailbox.jsonl"), { from: "owner", kind: "directive", text: "keep me" });
  writeFileSync(join(projectDir, "lead-handoff.md"), "# keep me\n");

  const refused = await handlers.projectRotate({ projectRoot: project.root });
  assert.equal(refused.ok, false);
  assert.ok(!refused.ok);
  assert.equal(refused.code, "peers-live");
  assert.match(refused.error, /T-LIVE-1/);
  assert.match(refused.error, /agent-peer-idle/);
  assert.deepEqual(fake.archived, [], "nothing archived");
  assert.deepEqual(stopped, [], "nothing cancelled");
  assert.equal(existsSync(join(projectDir, "mailbox.jsonl")), true, "mail kept");
  assert.equal(existsSync(join(projectDir, "lead-handoff.md")), true, "handover kept");
  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.supervisor, supervisor.agentId);
  assert.equal(reg?.lead, lead.agentId);

  // A Peer in error no longer holds the Task; the rotation goes through.
  agents.find((agent) => agent.id === "agent-peer-idle")!.status = "error";
  const allowed = await handlers.projectRotate({ projectRoot: project.root });
  assert.ok(allowed.ok, allowed.ok ? "" : allowed.error);
});

test("ADR 0060: projectRotate on a Project with no bound seats succeeds and says nothing was archived", async (t) => {
  const project = makeProject(t, "rotate-empty");
  const { stateDir, handlers, fake } = makeRotateSurface(t);
  writeProjectRegistration(stateDir, project.slug, { root: project.root });
  const reply = await handlers.projectRotate({ project: project.slug });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.deepEqual(reply.archivedSeats, []);
  assert.match(reply.summary, /nothing archived/);
  assert.match(reply.summary, /Supervisor \(Factory\)/);
  assert.deepEqual(fake.archived, []);
  assert.equal(readProjectRegistration(stateDir, project.slug)?.root, project.root, "the Project stays registered");
});

test("ADR 0060: projectRotate cancels an in-flight handoff — its progress is dropped and a half-created successor is archived too", async (t) => {
  const project = makeProject(t, "rotate-handoff");
  const agents: FakeAgent[] = [];
  const { stateDir, handlers, fake } = makeRotateSurface(t, agents);
  const lead = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(lead.ok);
  // The handoff's successor Lead was created but not yet bound.
  agents.push({ id: "agent-lead-successor", labels: { seat: "lead", project: project.slug } });
  const now = "2026-10-20T00:00:00.000Z";
  const progress = { seat: "lead", reason: "owner" as const, state: "creating-successor" as const, fromLane: { provider: "pi", model: "a" }, toLane: { provider: "pi", model: "b" }, startedAt: now, updatedAt: now };
  writeHandoffProgress(stateDir, project.slug, progress);
  writeHandoffProgress(stateDir, project.slug, { ...progress, seat: "supervisor", state: "handing-over" });
  writeProjectRegistration(stateDir, project.slug, { root: project.root, rotationState: "handing_over", handoffRequestedAt: now });

  const reply = await handlers.projectRotate({ projectRoot: project.root });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.ok(fake.archived.includes(lead.agentId) && fake.archived.includes("agent-lead-successor"), "every live Lead candidate is archived");
  assert.equal(readHandoffProgress(stateDir, project.slug, "lead"), null);
  assert.equal(readHandoffProgress(stateDir, project.slug, "supervisor"), null);
  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.rotationState, undefined);
  assert.equal(reg?.handoffRequestedAt, undefined);
});

test("ADR 0060 (S2): a live Peer's queued challenge never settles its Task for Rotate — refused peers-live, the mail is kept", async (t) => {
  const project = makeProject(t, "rotate-peer-mail");
  const agents: FakeAgent[] = [];
  const { stateDir, factory, handlers, fake } = makeRotateSurface(t, agents);
  const lead = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(lead.ok);
  factory.setContract({ task: "T-CHAL-1", workspace: project.root, gate: "true", artifact: "README.md" });
  const wt = prepareTaskWorktree({ stateDir, workspace: project.root, task: "T-CHAL-1" });
  assert.ok(wt.ok, wt.ok ? "" : wt.reason);
  factory.requestSpawn({ task: "T-CHAL-1", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  agents.push({ id: "agent-peer-chal", labels: { seat: "agent", project: project.slug, task: "T-CHAL-1" }, cwd: wt.path, status: "idle" });
  const mailbox = join(stateDir, "projects", project.slug, "mailbox.jsonl");
  enqueueLeadMail(mailbox, { from: "peer", kind: "peer_challenge", task: "T-CHAL-1", text: "REOPEN_REQUEST: the Contract is wrong" });

  const refused = await handlers.projectRotate({ projectRoot: project.root });
  assert.ok(!refused.ok);
  assert.equal(refused.code, "peers-live");
  assert.match(refused.error, /T-CHAL-1/);
  assert.equal(existsSync(mailbox), true, "the Peer's challenge is not deleted");
  assert.match(readFileSync(mailbox, "utf8"), /REOPEN_REQUEST/);
  assert.deepEqual(fake.archived, []);
});

test("ADR 0060 (S2): a Peer handoff in progress refuses Rotate and a finished one is left alone — Peers' state is never reset", async (t) => {
  const project = makeProject(t, "rotate-peer-handoff");
  const { stateDir, factory, handlers, fake } = makeRotateSurface(t);
  const lead = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(lead.ok);
  factory.setContract({ task: "T-PH-1", workspace: project.root, gate: "true", artifact: "README.md" });
  const now = "2026-10-20T00:00:00.000Z";
  const progress = { seat: "peer:T-PH-1", reason: "context-mark" as const, state: "handing-over" as const, fromLane: { provider: "pi", model: "a" }, toLane: { provider: "pi", model: "a" }, startedAt: now, updatedAt: now };
  writeHandoffProgress(stateDir, project.slug, progress);

  const refused = await handlers.projectRotate({ projectRoot: project.root });
  assert.ok(!refused.ok);
  assert.equal(refused.code, "handoff-in-progress");
  assert.match(refused.error, /T-PH-1/);
  assert.deepEqual(fake.archived, [], "nothing archived");
  assert.notEqual(readHandoffProgress(stateDir, project.slug, "peer:T-PH-1"), null, "the Peer handoff record is untouched");

  writeHandoffProgress(stateDir, project.slug, { ...progress, state: "done", updatedAt: new Date().toISOString() });
  const allowed = await handlers.projectRotate({ projectRoot: project.root });
  assert.ok(allowed.ok, allowed.ok ? "" : allowed.error);
  assert.notEqual(readHandoffProgress(stateDir, project.slug, "peer:T-PH-1"), null, "Rotate never resets a Peer's handoff record");
});

test("ADR 0060 (S3): an unreadable Ledger fails closed with ledger-unreadable and touches nothing", async (t) => {
  const project = makeProject(t, "rotate-bad-ledger");
  const { stateDir, handlers, fake, registry } = makeRotateSurface(t, [], { registry: true });
  const lead = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(lead.ok);
  const mailbox = join(stateDir, "projects", project.slug, "mailbox.jsonl");
  enqueueLeadMail(mailbox, { from: "owner", kind: "directive", text: "keep me" });
  // The Project's Ledger stops opening once the act has started.
  fake.hooks.onList = () => {
    registry!.factoryForProject = () => { throw new Error("ledger.jsonl is corrupt"); };
  };

  const refused = await handlers.projectRotate({ projectRoot: project.root });
  assert.ok(!refused.ok);
  assert.equal(refused.code, "ledger-unreadable");
  assert.match(refused.error, /Nothing was archived or deleted/);
  assert.deepEqual(fake.archived, []);
  assert.equal(existsSync(mailbox), true);
  assert.equal(readProjectRegistration(stateDir, project.slug)?.lead, lead.agentId);
});

test("ADR 0060 (S4): projectRotate itself refuses a seat caller — seat-cannot-rotate — and touches nothing", async (t) => {
  const project = makeProject(t, "rotate-seat-caller");
  const { stateDir, handlers, fake } = makeRotateSurface(t);
  const lead = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(lead.ok);
  const mailbox = join(stateDir, "projects", project.slug, "mailbox.jsonl");
  enqueueLeadMail(mailbox, { from: "owner", kind: "directive", text: "keep me" });
  for (const seat of ["supervisor", "lead", "agent"]) {
    const refused = await handlers.projectRotate({ projectRoot: project.root }, { seat });
    assert.ok(!refused.ok);
    assert.equal(refused.code, "seat-cannot-rotate");
    assert.match(refused.error, new RegExp(`Seat ${seat}`));
  }
  assert.deepEqual(fake.archived, []);
  assert.equal(existsSync(mailbox), true);
  assert.equal(readProjectRegistration(stateDir, project.slug)?.lead, lead.agentId);
});

test("ADR 0060 (S5): a seat retire that fails after the files were dropped says so plainly, and Rotate re-runs to completion", async (t) => {
  const project = makeProject(t, "rotate-retire-fails");
  const { stateDir, handlers, fake } = makeRotateSurface(t);
  const supervisor = await handlers.supervisorEnsure({ projectRoot: project.root });
  const lead = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(supervisor.ok && lead.ok);
  const projectDir = join(stateDir, "projects", project.slug);
  enqueueLeadMail(join(projectDir, "mailbox.jsonl"), { from: "owner", kind: "directive", text: "stale" });
  writeFileSync(join(projectDir, "lead-handoff.md"), "# stale handover\n");
  fake.hooks.failArchive = (id) => (id === supervisor.agentId ? "daemon refused the archive" : undefined);

  const stalled = await handlers.projectRotate({ projectRoot: project.root });
  assert.ok(!stalled.ok);
  assert.equal(stalled.code, "archive-failed");
  assert.match(stalled.error, /Rotate stopped partway/);
  assert.match(stalled.error, /Supervisor could not be archived/);
  assert.match(stalled.error, /mail and handover records .* already dropped/i);
  assert.match(stalled.error, /Lead archived/);
  assert.match(stalled.error, /Supervisor seat is still bound/);
  assert.match(stalled.error, /Run Rotate again/);
  assert.equal(existsSync(join(projectDir, "mailbox.jsonl")), false, "the mail was already dropped");
  assert.equal(readProjectRegistration(stateDir, project.slug)?.supervisor, supervisor.agentId, "the failed seat is still bound");
  assert.equal(readProjectRegistration(stateDir, project.slug)?.lead, undefined, "the archived Lead's binding is gone");

  fake.hooks.failArchive = undefined;
  const rerun = await handlers.projectRotate({ projectRoot: project.root });
  assert.ok(rerun.ok, rerun.ok ? "" : rerun.error);
  assert.deepEqual(rerun.archivedSeats, [supervisor.agentId]);
  assert.equal(readProjectRegistration(stateDir, project.slug)?.supervisor, undefined);
  assert.equal(existsSync(join(projectDir, "lead-handoff.md")), false);
});

test("ADR 0060: projectRotate fails unknown-project and ambiguous-project exactly as projectReset does", async (t) => {
  const a = makeProject(t, "rotate-a");
  const b = makeProject(t, "rotate-b");
  const { stateDir, handlers } = makeRotateSurface(t);

  const none = await handlers.projectRotate({});
  assert.ok(!none.ok);
  assert.equal(none.code, "unknown-project");
  assert.deepEqual(none, { ...(await handlers.projectReset({})) });

  const unregistered = await handlers.projectRotate({ project: "nope" });
  assert.ok(!unregistered.ok);
  assert.equal(unregistered.code, "unknown-project");
  assert.match(unregistered.error, /"nope" is not registered/);

  writeProjectRegistration(stateDir, a.slug, { root: a.root });
  writeProjectRegistration(stateDir, b.slug, { root: b.root });
  const ambiguous = await handlers.projectRotate({});
  assert.ok(!ambiguous.ok);
  assert.equal(ambiguous.code, "ambiguous-project");
  assert.match(ambiguous.error, new RegExp(a.slug));
  assert.match(ambiguous.error, /to rotate/);

  const notRepo = await handlers.projectRotate({ projectRoot: join(a.root, "..", "no-such-dir") });
  assert.ok(!notRepo.ok);
  assert.equal(notRepo.code, "unknown-project");
});

// ---- v0.0.25 (ADR 0012 §2–§4): Core + Companion Version Visibility & On-Demand Update Check ----

test("v0.0.25 (ADR 0012 §2–§3): readPluginVersionFromDisk, foldCorePlugin, and foldCompanions resolve package.json version and join on-demand update status", (t) => {
  const dir = makeTempDir("plugin-version-fold-");
  disposeDir(t, dir);

  const labCheckout = join(dir, "factory-release-lab", "checkout");
  const labPluginDir = join(labCheckout, "plugin");
  mkdirSync(labPluginDir, { recursive: true });
  writeFileSync(join(labCheckout, "package.json"), JSON.stringify({ name: "factory-release-lab", version: "0.0.5" }));

  const coreCheckout = join(dir, "paseo-factory");
  const corePluginDir = join(coreCheckout, "plugin");
  mkdirSync(corePluginDir, { recursive: true });
  writeFileSync(join(coreCheckout, "package.json"), JSON.stringify({ name: "paseo-factory", version: "0.0.25" }));

  assert.equal(readPluginVersionFromDisk(labPluginDir), "0.0.5", "resolves version from <pluginPath>/../package.json");
  assert.equal(readPluginVersionFromDisk(corePluginDir), "0.0.25");
  assert.equal(readPluginVersionFromDisk(join(dir, "nonexistent")), undefined);

  const updates = new Map([
    [
      "paseo-factory",
      { id: "paseo-factory", currentRevision: null, latestRevision: null, commitsBehind: null, updateAvailable: null },
    ],
    [
      "factory-release-lab",
      {
        id: "factory-release-lab",
        currentRevision: "7f8a5cc000",
        latestRevision: "a91c3f2999",
        commitsBehind: 2,
        updateAvailable: true,
      },
    ],
  ]);

  const plugins = [
    {
      id: "paseo-factory",
      path: corePluginDir,
      enabled: true,
      status: "running" as const,
      installation: { identity: { kind: "directory" as const, path: corePluginDir } },
    },
    {
      id: "factory-release-lab",
      path: labPluginDir,
      enabled: true,
      status: "running" as const,
      installation: {
        identity: { kind: "git" as const, remote: "https://github.com/daymanondev/factory-release-lab", pluginPath: "plugin" },
        currentRevision: "7f8a5cc000",
      },
    },
  ];

  const core = foldCorePlugin(plugins, updates);
  assert.equal(core.id, "paseo-factory");
  assert.equal(core.title, "Factory Core");
  assert.equal(core.version, "0.0.25");
  assert.equal(core.installKind, "directory");
  assert.equal(core.updateAvailable, null, "directory installs never report remote updateAvailable");

  const folded = foldCompanions(plugins, updates);
  const lab = folded.find((c) => c.id === "factory-release-lab")!;
  assert.equal(lab.version, "0.0.5");
  assert.equal(lab.currentRevision, "7f8a5cc000");
  assert.equal(lab.latestRevision, "a91c3f2999");
  assert.equal(lab.commitsBehind, 2);
  assert.equal(lab.updateAvailable, true);
});

test("v0.0.25 (ADR 0012 §4): checkDaemonPluginUpdates speaks plugin.source.status.request over WebSocket, caches per home, falls back to CLI, and invalidates on install/manage", async (t) => {
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "plugin.source.status.request") {
      return {
        type: "plugin.source.status.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            { id: "paseo-factory", source: "directory", path: "/w/plugin", updateAvailable: false },
            {
              id: "factory-burn-lab",
              source: "git",
              path: "/p/burn",
              currentCommit: "7f8a5cc",
              latestCommit: "a91c3f2",
              commitsBehind: 3,
              updateAvailable: true,
            },
            {
              id: "factory-release-lab",
              source: "git",
              path: "/p/lab",
              currentCommit: "1122334",
              latestCommit: "1122334",
              commitsBehind: 0,
              updateAvailable: false,
            },
          ],
        },
      };
    }
    if (message.type === "plugin.reload.request") {
      return {
        type: "plugin.reload.response",
        payload: {
          requestId: message.requestId,
          plugin: { id: message.pluginId, path: "/w/plugin", enabled: true, status: "running" },
        },
      };
    }
    return null;
  });

  assert.equal(getCachedPluginUpdateStatus(daemon.home), null);
  const res = await checkDaemonPluginUpdates(daemon.home);
  assert.ok(res.ok, res.ok ? "" : res.reason);
  assert.equal(res.statuses.length, 3);
  const cached = getCachedPluginUpdateStatus(daemon.home);
  assert.ok(cached !== null);
  assert.equal(cached.statuses.get("paseo-factory")?.updateAvailable, null, "directory source maps to updateAvailable: null");
  assert.equal(cached.statuses.get("factory-burn-lab")?.updateAvailable, true);
  assert.equal(cached.statuses.get("factory-burn-lab")?.latestRevision, "a91c3f2");
  assert.equal(cached.statuses.get("factory-release-lab")?.updateAvailable, false);

  // Managing a plugin invalidates the cached update status for that home.
  const reload = await manageDaemonPlugin(daemon.home, "paseo-factory", "reload");
  assert.ok(reload.ok);
  assert.equal(getCachedPluginUpdateStatus(daemon.home), null, "manageDaemonPlugin invalidates cached update status");

  // CLI fallback when no paseo.pid exists on home:
  const noDaemonHome = makeTempDir("paseo-factory-no-daemon-update-");
  disposeDir(t, noDaemonHome);
  const cli = fakePaseoCli(
    t,
    `${JSON.stringify({
      plugins: [{ id: "factory-burn-lab", outcome: "update", target: { kind: "git", commit: "9988776" } }],
    })}\n`,
  );
  const cliRes = await checkDaemonPluginUpdates(noDaemonHome);
  assert.ok(cliRes.ok, cliRes.ok ? "" : cliRes.reason);
  assert.equal(cliRes.statuses[0]?.id, "factory-burn-lab");
  assert.equal(cliRes.statuses[0]?.updateAvailable, true);
  assert.equal(cliRes.statuses[0]?.latestRevision, "9988776");
  assert.deepEqual(cli.argvs(), [["--home", noDaemonHome, "plugin", "update", "--all", "--check", "--json"]]);
});

test("v0.0.25 (ADR 0012 §2/§4): pluginsCheckUpdates populates snapshot update flags, pluginsManage protects paseo-factory from disable/remove, reports honest update summaries, and supports batch update ('all')", async (t) => {
  const dir = makeTempDir("surface-plugins-v25-");
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });

  const manageCalls: { pluginId: string; action: string }[] = [];
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fakeDaemon([]).daemon,
    listPlugins: async () => ({
      ok: true,
      plugins: [
        {
          id: "paseo-factory",
          path: "/plugins/paseo-factory",
          enabled: true,
          status: "running",
          version: "0.0.25",
          installation: { identity: { kind: "directory", path: "/plugins/paseo-factory" } },
        },
        {
          id: "factory-release-lab",
          path: "/plugins/factory-release-lab",
          enabled: true,
          status: "running",
          version: "0.0.3",
          installation: {
            identity: { kind: "git", remote: "https://github.com/daymanondev/factory-release-lab", pluginPath: "plugin" },
            currentRevision: "7f8a5cc111",
          },
        },
      ],
    }),
    checkPluginUpdates: async () => ({
      ok: true,
      checkedAt: "2026-10-20T15:30:00.000Z",
      statuses: [
        {
          id: "factory-release-lab",
          currentRevision: "7f8a5cc111",
          latestRevision: "a91c3f2222",
          commitsBehind: 2,
          updateAvailable: true,
        },
      ],
    }),
    managePlugin: async (_home, pluginId, action) => {
      manageCalls.push({ pluginId, action });
      if (action === "update" && pluginId === "factory-release-lab") {
        return {
          ok: true,
          update: { id: "factory-release-lab", previousCommit: "7f8a5cc111", currentCommit: "a91c3f2222", commits: 2, updated: true },
        };
      }
      return { ok: true };
    },
  });

  // 1. Before pluginsCheckUpdates runs, pluginsCheckedAt is null and updateAvailable is null.
  const snapBefore = await handlers.snapshot({});
  assert.ok(snapBefore.ok);
  assert.equal(snapBefore.view.pluginsCheckedAt, null);
  assert.equal(snapBefore.view.corePlugin.id, "paseo-factory");
  assert.equal(snapBefore.view.corePlugin.version, "0.0.25");
  assert.equal(snapBefore.view.companions.find((c) => c.id === "factory-release-lab")?.updateAvailable, null);

  // 2. Run pluginsCheckUpdates -> populates checkedAt, updatesAvailable, and feeds the next snapshot.
  const checkRes = await handlers.pluginsCheckUpdates({});
  assert.ok(checkRes.ok, checkRes.ok ? "" : checkRes.error);
  assert.equal(checkRes.checkedAt, "2026-10-20T15:30:00.000Z");
  assert.deepEqual(checkRes.updatesAvailable, ["factory-release-lab"]);
  assert.equal(checkRes.summary, "1 plugin update(s) available: factory-release-lab");

  const snapAfter = await handlers.snapshot({});
  assert.ok(snapAfter.ok);
  assert.equal(snapAfter.view.pluginsCheckedAt, "2026-10-20T15:30:00.000Z");
  const labAfter = snapAfter.view.companions.find((c) => c.id === "factory-release-lab")!;
  assert.equal(labAfter.updateAvailable, true);
  assert.equal(labAfter.latestRevision, "a91c3f2222");

  // 3. Core plugin protection: disable and remove on paseo-factory refuse with core-plugin-protected, while reload succeeds.
  const disableCore = await handlers.pluginsManage({ pluginId: "paseo-factory", action: "disable" });
  assert.ok(!disableCore.ok);
  assert.equal(disableCore.code, "core-plugin-protected");

  const removeCore = await handlers.pluginsManage({ pluginId: "paseo-factory", action: "remove" });
  assert.ok(!removeCore.ok);
  assert.equal(removeCore.code, "core-plugin-protected");

  const reloadCore = await handlers.pluginsManage({ pluginId: "paseo-factory", action: "reload" });
  assert.ok(reloadCore.ok);
  assert.equal(reloadCore.summary, "reloaded paseo-factory on the daemon");

  // 4. Honest update summaries: updated: true.
  const updateLab = await handlers.pluginsManage({ pluginId: "factory-release-lab", action: "update" });
  assert.ok(updateLab.ok);
  assert.equal(updateLab.summary, "updated factory-release-lab (7f8a5cc → a91c3f2)");

  // 5. Batch update ("all"): refuses non-update actions with invalid-target, and after re-checking updates, updates only the plugin with updateAvailable === true.
  const invalidBatch = await handlers.pluginsManage({ pluginId: "all", action: "disable" });
  assert.ok(!invalidBatch.ok);
  assert.equal(invalidBatch.code, "invalid-target");

  await handlers.pluginsCheckUpdates({});
  manageCalls.length = 0;
  const updateAll = await handlers.pluginsManage({ pluginId: "all", action: "update" });
  assert.ok(updateAll.ok);
  assert.deepEqual(manageCalls, [{ pluginId: "factory-release-lab", action: "update" }]);
  assert.equal(updateAll.summary, "updated factory-release-lab (7f8a5cc → a91c3f2)");
});

test("v0.0.30 seam 4 — per-plugin fault isolation: a batch plugin.source.status rpc_error falls back to per-plugin queries; the private lab's failure never hides the others' updates", async (t) => {
  const gitRow = (id: string, path: string, revision: string) => ({
    id,
    path,
    enabled: true,
    status: "running",
    installation: { identity: { kind: "git", remote: `https://github.com/daymanondev/${id}`, pluginPath: "plugin" }, currentRevision: revision },
  });
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "plugin.list.request") {
      return {
        type: "plugin.list.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            gitRow("paseo-factory", "/p/core", "7f8a5cc111"),
            gitRow("factory-release-lab", "/p/lab", "99aabbcc"),
          ],
        },
      };
    }
    if (message.type === "plugin.source.status.request") {
      const pluginId = typeof message.pluginId === "string" ? message.pluginId : undefined;
      // The batch call dies the way @getpaseo/server's statusSources does when
      // one installed repository (the private lab) cannot be reached.
      if (pluginId === undefined || pluginId === "factory-release-lab") {
        return { type: "rpc_error", payload: { requestId: message.requestId, error: "Repository not found" } };
      }
      const row = { id: "paseo-factory", source: "git", path: "/p/core", currentCommit: "7f8a5cc111", latestCommit: "a91c3f2222", commitsBehind: 2, updateAvailable: true };
      return { type: "plugin.source.status.response", payload: { requestId: message.requestId, plugins: [row] } };
    }
    return null;
  });
  // Handlers over the fake daemon's home with NO plugin overrides — the real
  // bridge is the default; the vault runner stays fake so the snapshot's gh
  // probe never leaves the process.
  const stateDir = join(daemon.home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home: daemon.home,
    daemon: fakeDaemon([]).daemon,
    vaultRunner: unauthenticatedGhRunner().runner,
  });

  const check = await handlers.pluginsCheckUpdates({});
  assert.ok(check.ok, check.ok ? "" : check.error);
  assert.deepEqual(check.updatesAvailable, ["paseo-factory"], "the healthy plugins' rows survive the lab's failed query (spec §Testing Decisions 4)");

  // Wire order: the doomed batch request (no pluginId), the fallback's plugin
  // list, then one per-plugin status request per installed plugin.
  const statusFrames = daemon.frames.filter((frame) => frame.type === "plugin.source.status.request");
  assert.equal(statusFrames.length, 3, "one batch request plus one per installed plugin");
  assert.equal(statusFrames[0]!.message.pluginId, undefined, "the first call is the batch request without pluginId");
  assert.deepEqual(
    statusFrames.slice(1).map((frame) => frame.message.pluginId),
    ["paseo-factory", "factory-release-lab"],
  );

  const snap = await handlers.snapshot({});
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.corePlugin.updateAvailable, true, "core's update pill renders");
  assert.equal(snap.view.corePlugin.latestRevision, "a91c3f2222");
  assert.equal(snap.view.corePlugin.commitsBehind, 2);
  const lab = snap.view.companions.find((companion) => companion.id === "factory-release-lab")!;
  assert.equal(lab.status, "running", "the lab stays an installed card");
  assert.equal(lab.updateAvailable, null, "its own failed status query leaves it unchecked — never a failed Check for updates");
});






test("Vault snapshots and existing RPC schemas expose pending then conflicted admission without changing transport stamps", async (t) => {
  const { handlers, factory } = makeSurface(t);
  await handlers.vaultConfigure({ repo: "owner/vault", branch: "main" });
  let release!: () => void, entered!: () => void;
  const ready = new Promise<void>((done) => { entered = done; });
  const held = new Promise<void>((done) => { release = done; });
  const operation = factory.history.runOperation(async () => { entered(); await held; });
  await ready;
  try {
    const staged = await handlers.historyImport({ sources: [{ nodeId: "remote", lines: "retained original\n" }] });
    assert.equal(staged.imports[0]?.status, "pending");
    const pending = await handlers.snapshot({}); assert.ok(pending.ok); if (!pending.ok) return;
    const { VaultStatusViewSchema } = await import("../plugin/shared/view.ts");
    assert.equal(VaultStatusViewSchema.parse(pending.view.vault).historyImports?.[0]?.status, "pending");
    assert.equal(pending.view.vault.lastHydratedAt, null);
  } finally { release(); await operation; }
  const conflicted = await handlers.snapshot({}); assert.ok(conflicted.ok); if (!conflicted.ok) return;
  assert.equal(conflicted.view.vault.historyImports?.[0]?.status, "conflicted");
  assert.equal(conflicted.view.vault.lastHydratedAt, null);
  assert.match(JSON.stringify(conflicted.view.vault.historyImports), /invalid|migration|JSON/);
});

// ---- v0.0.34 Seam 1: Two-phase reviewed plugin update protocol & Core-last Update All -------

test("v0.0.34 seam 1.1 — two-phase WebSocket update: manageDaemonPlugin sends preview then apply when outcome === 'update', never sends retired plugin.source.update.request, and pluginsManage formats the revision transition", async (t) => {
  const proposal = {
    id: "paseo-factory",
    expected: {
      identity: { kind: "git" as const, remote: "https://github.com/daymanondev/paseo-factory", pluginPath: "plugin" },
      installationRoot: "/plugins/paseo-factory",
      revision: "0285a1c",
    },
    target: { kind: "git" as const, commit: "383385c" },
  };
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "plugin.source.update.request") {
      return {
        type: "rpc_error",
        payload: { requestId: message.requestId, error: "Update the client to review plugin updates before applying them." },
      };
    }
    if (message.type === "plugin.source.update.preview.request") {
      return {
        type: "plugin.source.update.preview.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            {
              id: "paseo-factory",
              outcome: "update",
              current: {
                identity: { kind: "git", remote: "https://github.com/daymanondev/paseo-factory", pluginPath: "plugin" },
                currentRevision: "0285a1c",
              },
              target: { kind: "git", commit: "383385c" },
              links: [],
              proposal,
            },
          ],
        },
      };
    }
    if (message.type === "plugin.source.update.apply.request") {
      return {
        type: "plugin.source.update.apply.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            {
              id: "paseo-factory",
              outcome: "updated",
              plugin: {
                id: "paseo-factory",
                path: "/plugins/paseo-factory",
                enabled: true,
                status: "running",
                installation: {
                  identity: { kind: "git", remote: "https://github.com/daymanondev/paseo-factory", pluginPath: "plugin" },
                  currentRevision: "383385c",
                },
              },
            },
          ],
        },
      };
    }
    return null;
  });

  const res = await manageDaemonPlugin(daemon.home, "paseo-factory", "update");
  assert.ok(res.ok, res.ok ? "" : res.reason);
  assert.deepEqual(res.update, {
    id: "paseo-factory",
    previousCommit: "0285a1c",
    currentCommit: "383385c",
    updated: true,
  });
  assert.equal(
    daemon.frames.some((frame) => frame.type === "plugin.source.update.request"),
    false,
    "never sends the retired plugin.source.update.request",
  );
  assert.deepEqual(
    daemon.frames.map((frame) => frame.type),
    ["plugin.source.update.preview.request", "plugin.source.update.apply.request"],
  );
  assert.equal(daemon.frames[0]!.message.pluginId, "paseo-factory");
  assert.deepEqual(daemon.frames[1]!.message.proposals, [proposal]);

  // Verify through SurfaceHandlers.pluginsManage over the wire.
  const stateDir = join(daemon.home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({ factory, stateDir, home: daemon.home, daemon: fakeDaemon([]).daemon });
  const manageReply = await handlers.pluginsManage({ pluginId: "paseo-factory", action: "update" });
  assert.ok(manageReply.ok, manageReply.ok ? "" : manageReply.error);
  assert.equal(manageReply.summary, "updated paseo-factory (0285a1c → 383385c)");
});

test("v0.0.34 seam 1.2 — preview already up to date: outcome === 'current' and 'installed-newer' stop after preview without calling apply and report already up to date", async (t) => {
  let nextOutcome: "current" | "installed-newer" = "current";
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "plugin.source.update.preview.request") {
      return {
        type: "plugin.source.update.preview.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            {
              id: message.pluginId ?? "paseo-factory",
              outcome: nextOutcome,
              current: {
                identity: { kind: "git", remote: "https://github.com/daymanondev/paseo-factory", pluginPath: "plugin" },
                currentRevision: "383385c",
              },
              target: { kind: "git", commit: "383385c" },
              links: [],
            },
          ],
        },
      };
    }
    return null;
  });

  const currentRes = await manageDaemonPlugin(daemon.home, "paseo-factory", "update");
  assert.ok(currentRes.ok, currentRes.ok ? "" : currentRes.reason);
  assert.deepEqual(currentRes.update, {
    id: "paseo-factory",
    previousCommit: "383385c",
    currentCommit: "383385c",
    commits: 0,
    updated: false,
  });
  assert.equal(
    daemon.frames.some((frame) => frame.type === "plugin.source.update.apply.request"),
    false,
    "zero plugin.source.update.apply.request frames sent when outcome === 'current'",
  );

  nextOutcome = "installed-newer";
  const newerRes = await manageDaemonPlugin(daemon.home, "factory-burn-lab", "update");
  assert.ok(newerRes.ok, newerRes.ok ? "" : newerRes.reason);
  assert.deepEqual(newerRes.update, {
    id: "factory-burn-lab",
    previousCommit: "383385c",
    currentCommit: "383385c",
    commits: 0,
    updated: false,
  });
  assert.equal(
    daemon.frames.some((frame) => frame.type === "plugin.source.update.apply.request"),
    false,
    "zero plugin.source.update.apply.request frames sent when outcome === 'installed-newer'",
  );

  const stateDir = join(daemon.home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({ factory, stateDir, home: daemon.home, daemon: fakeDaemon([]).daemon });
  const manageReply = await handlers.pluginsManage({ pluginId: "paseo-factory", action: "update" });
  assert.ok(manageReply.ok, manageReply.ok ? "" : manageReply.error);
  assert.equal(manageReply.summary, "paseo-factory is already up to date (383385c)");
});

test("v0.0.34 seam 1.3 — preview and apply errors: outcome === 'local' and outcome === 'error' return { ok: false, reason } and pluginsManage surfaces daemon_failed", async (t) => {
  let mode: "local" | "preview-error" | "apply-error" = "local";
  const proposal = {
    id: "paseo-factory",
    expected: {
      identity: { kind: "git" as const, remote: "https://github.com/daymanondev/paseo-factory", pluginPath: "plugin" },
      installationRoot: "/plugins/paseo-factory",
      revision: "0285a1c",
    },
    target: { kind: "git" as const, commit: "383385c" },
  };
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "plugin.source.update.preview.request") {
      if (mode === "local") {
        return {
          type: "plugin.source.update.preview.response",
          payload: {
            requestId: message.requestId,
            plugins: [{ id: "paseo-factory", outcome: "local", links: [] }],
          },
        };
      }
      if (mode === "preview-error") {
        return {
          type: "plugin.source.update.preview.response",
          payload: {
            requestId: message.requestId,
            plugins: [{ id: "paseo-factory", outcome: "error", error: "git fetch failed: could not resolve host github.com", links: [] }],
          },
        };
      }
      return {
        type: "plugin.source.update.preview.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            {
              id: "paseo-factory",
              outcome: "update",
              current: {
                identity: { kind: "git", remote: "https://github.com/daymanondev/paseo-factory", pluginPath: "plugin" },
                currentRevision: "0285a1c",
              },
              target: { kind: "git", commit: "383385c" },
              links: [],
              proposal,
            },
          ],
        },
      };
    }
    if (message.type === "plugin.source.update.apply.request") {
      return {
        type: "plugin.source.update.apply.response",
        payload: {
          requestId: message.requestId,
          plugins: [{ id: "paseo-factory", outcome: "error", error: "bundle build failed during hot swap" }],
        },
      };
    }
    return null;
  });

  // 1. outcome === "local" on preview
  const localRes = await manageDaemonPlugin(daemon.home, "paseo-factory", "update");
  assert.deepEqual(localRes, {
    ok: false,
    reason: "paseo-factory is installed from a local directory — use Reload after editing",
  });
  assert.equal(daemon.frames.some((f) => f.type === "plugin.source.update.apply.request"), false);

  // 2. outcome === "error" on preview
  mode = "preview-error";
  const previewErrRes = await manageDaemonPlugin(daemon.home, "paseo-factory", "update");
  assert.deepEqual(previewErrRes, {
    ok: false,
    reason: "git fetch failed: could not resolve host github.com",
  });
  assert.equal(daemon.frames.some((f) => f.type === "plugin.source.update.apply.request"), false);

  // 3. outcome === "error" on apply (and through SurfaceHandlers.pluginsManage)
  mode = "apply-error";
  const applyErrRes = await manageDaemonPlugin(daemon.home, "paseo-factory", "update");
  assert.deepEqual(applyErrRes, {
    ok: false,
    reason: "bundle build failed during hot swap",
  });

  const stateDir = join(daemon.home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({ factory, stateDir, home: daemon.home, daemon: fakeDaemon([]).daemon });
  const manageReply = await handlers.pluginsManage({ pluginId: "paseo-factory", action: "update" });
  assert.deepEqual(manageReply, {
    ok: false,
    code: "daemon_failed",
    error: "bundle build failed during hot swap",
  });
});

test("v0.0.34 seam 1.4 — CLI fallback (paseo plugin update <id> --yes --json): parses outcome 'updated', 'current', 'installed-newer', 'local', 'error', and legacy { updated: boolean } rows", async (t) => {
  const home = makeTempDir("paseo-factory-cli-update-outcome-");
  disposeDir(t, home);

  // 1. outcome === "updated" (array top-level shape from paseo plugin update --yes --json)
  {
    fakePaseoCli(
      t,
      `${JSON.stringify([
        {
          id: "paseo-factory",
          outcome: "updated",
          current: { currentRevision: "0285a1c" },
          target: { kind: "git", commit: "383385c" },
          plugin: {
            id: "paseo-factory",
            path: "/plugins/paseo-factory",
            enabled: true,
            status: "running",
            installation: {
              identity: { kind: "git", remote: "https://github.com/daymanondev/paseo-factory", pluginPath: "plugin" },
              currentRevision: "383385c",
            },
          },
        },
      ])}\n`,
    );
    const res = await manageDaemonPlugin(home, "paseo-factory", "update");
    assert.ok(res.ok, res.ok ? "" : res.reason);
    assert.deepEqual(res.update, {
      id: "paseo-factory",
      previousCommit: "0285a1c",
      currentCommit: "383385c",
      updated: true,
    });
  }

  // 2. outcome === "current"
  {
    fakePaseoCli(
      t,
      `${JSON.stringify({
        plugins: [
          {
            id: "paseo-factory",
            outcome: "current",
            current: { currentRevision: "383385c" },
            target: { kind: "git", commit: "383385c" },
          },
        ],
      })}\n`,
    );
    const res = await manageDaemonPlugin(home, "paseo-factory", "update");
    assert.ok(res.ok, res.ok ? "" : res.reason);
    assert.deepEqual(res.update, {
      id: "paseo-factory",
      previousCommit: "383385c",
      currentCommit: "383385c",
      commits: 0,
      updated: false,
    });
  }

  // 3. outcome === "local"
  {
    fakePaseoCli(t, `${JSON.stringify([{ id: "paseo-factory", outcome: "local" }])}\n`);
    const res = await manageDaemonPlugin(home, "paseo-factory", "update");
    assert.deepEqual(res, {
      ok: false,
      reason: "paseo-factory is installed from a local directory — use Reload after editing",
    });
  }

  // 4. outcome === "error"
  {
    fakePaseoCli(t, `${JSON.stringify([{ id: "paseo-factory", outcome: "error", error: "git fetch failed in CLI" }])}\n`);
    const res = await manageDaemonPlugin(home, "paseo-factory", "update");
    assert.deepEqual(res, {
      ok: false,
      reason: "git fetch failed in CLI",
    });
  }

  // 5. Legacy { id, previousCommit, currentCommit, commits, updated } row
  {
    fakePaseoCli(
      t,
      `${JSON.stringify({
        plugins: [{ id: "factory-burn-lab", previousCommit: "1111111", currentCommit: "2222222", commits: 1, updated: true }],
      })}\n`,
    );
    const res = await manageDaemonPlugin(home, "factory-burn-lab", "update");
    assert.ok(res.ok, res.ok ? "" : res.reason);
    assert.deepEqual(res.update, {
      id: "factory-burn-lab",
      previousCommit: "1111111",
      currentCommit: "2222222",
      commits: 1,
      updated: true,
    });
  }
});

test("v0.0.34 seam 1.5 — batch Update All orders paseo-factory last so Companion plugins update before Core self-restarts", async (t) => {
  const dir = makeTempDir("surface-plugins-v34-batch-order-");
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });

  const manageOrder: string[] = [];
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fakeDaemon([]).daemon,
    listPlugins: async () => ({
      ok: true,
      plugins: [
        {
          id: "paseo-factory",
          path: "/plugins/paseo-factory",
          enabled: true,
          status: "running",
          version: "0.0.33",
          installation: {
            identity: { kind: "git", remote: "https://github.com/daymanondev/paseo-factory", pluginPath: "plugin" },
            currentRevision: "0285a1c",
          },
        },
        {
          id: "factory-release-lab",
          path: "/plugins/factory-release-lab",
          enabled: true,
          status: "running",
          version: "0.0.3",
          installation: {
            identity: { kind: "git", remote: "https://github.com/daymanondev/factory-release-lab", pluginPath: "plugin" },
            currentRevision: "1122334",
          },
        },
      ],
    }),
    checkPluginUpdates: async () => ({
      ok: true,
      checkedAt: "2026-10-23T12:00:00.000Z",
      statuses: [
        {
          id: "paseo-factory",
          currentRevision: "0285a1c",
          latestRevision: "383385c",
          commitsBehind: 1,
          updateAvailable: true,
        },
        {
          id: "factory-release-lab",
          currentRevision: "1122334",
          latestRevision: "99aabbcc",
          commitsBehind: 2,
          updateAvailable: true,
        },
      ],
    }),
    managePlugin: async (_home, pluginId, action) => {
      if (action === "update") manageOrder.push(pluginId);
      if (pluginId === "factory-release-lab") {
        return {
          ok: true,
          update: { id: "factory-release-lab", previousCommit: "1122334", currentCommit: "99aabbcc", updated: true },
        };
      }
      if (pluginId === "paseo-factory") {
        return {
          ok: true,
          update: { id: "paseo-factory", previousCommit: "0285a1c", currentCommit: "383385c", updated: true },
        };
      }
      return { ok: true };
    },
  });

  await handlers.pluginsCheckUpdates({});
  const res = await handlers.pluginsManage({ pluginId: "all", action: "update" });
  assert.ok(res.ok, res.ok ? "" : res.error);
  assert.deepEqual(
    manageOrder,
    ["factory-release-lab", "paseo-factory"],
    "Companion plugins update first and paseo-factory (Core) updates last",
  );
  assert.equal(res.summary, "updated factory-release-lab (1122334 → 99aabbc) · updated paseo-factory (0285a1c → 383385c)");
});

test("Seam 1.1: the onboarding commit bootstraps greenfield non-Git folders and discoverProjects / snapshot include live factory-supervisor & factory-lead Role-provider sessions even without labels.seat (v0.0.35, ADR 0024)", async (t) => {
  const roleSupRepo = makeProject(t, "role-sup-repo");
  const roleLeadRepo = makeProject(t, "role-lead-repo");
  const rolePeerRepo = makeProject(t, "role-peer-repo");
  const labelProjectRepo = makeProject(t, "label-project-repo");
  const { dir, home, stateDir, fake, handlers } = makeSurface(t, [
    // Live Role-provider sessions with NO labels.seat and NO labels.project
    { id: "role-sup-1", provider: "factory-supervisor", title: "Supervisor", cwd: roleSupRepo.root, labels: {} },
    { id: "role-lead-1", provider: "factory-lead", title: "Lead", cwd: roleLeadRepo.root, labels: {} },
    { id: "role-peer-1", provider: "factory-peer", title: "Peer", cwd: rolePeerRepo.root, labels: {} },
    { id: "label-proj-1", provider: "claude/opus-4-8", title: "Labeled", cwd: labelProjectRepo.root, labels: { project: labelProjectRepo.slug } },
  ]);
  const openedCwds: string[] = [];
  fake.daemon.workspaces = {
    open: async ({ cwd }) => {
      openedCwds.push(cwd);
      return { id: "wks-greenfield-1", projectId: "prj-greenfield-1" };
    },
    create: async () => ({ id: "wks-wt", projectId: "prj-greenfield-1" }),
    archive: async () => ({}),
    ref: () => ({
      agents: {
        create: async (opts) => fake.daemon.agents.create({ ...opts, cwd: dir }),
      },
    }),
  };

  // 1. the onboarding commit on a plain greenfield directory without .git
  const greenfieldDir = join(dir, "greenfield-project");
  mkdirSync(greenfieldDir, { recursive: true });
  assert.equal(existsSync(join(greenfieldDir, ".git")), false);

  const addRes = await handlers.onboardingCommit({ folder: greenfieldDir, initGit: true });
  assert.ok(addRes.ok, addRes.ok ? "" : addRes.error);
  assert.equal(addRes.bootstrapped, true);
  assert.equal(existsSync(join(greenfieldDir, ".git")), true, "onboarding commit initialized .git");
  const headSha = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: greenfieldDir, encoding: "utf8" }).trim();
  assert.match(headSha, /^[0-9a-f]{40}$/, "onboarding commit created initial empty commit");
  const reg = readProjectRegistration(stateDir, addRes.slug);
  assert.ok(reg !== undefined, "onboarding commit registered project.json in stateDir");
  assert.equal(reg.root, addRes.projectRoot);
  assert.equal(reg.name, "greenfield-project", "onboarding commit persisted name in project.json");
  assert.equal(reg.workspaceId, "wks-greenfield-1", "onboarding commit synchronized workspaceId via daemon.workspaces.open");
  assert.equal(reg.paseoProjectId, "prj-greenfield-1", "onboarding commit synchronized paseoProjectId via daemon.workspaces.open");
  assert.deepEqual(openedCwds, [addRes.projectRoot]);
  const addedSnap = await handlers.snapshot({ projectRoot: addRes.projectRoot });
  assert.ok(addedSnap.ok, addedSnap.ok ? "" : addedSnap.error);
  assert.equal(addedSnap.view.project?.slug, addRes.slug);

  // Refuses bootstrapping inside paseoHome (deps.home)
  const insidePaseoHome = join(home, "sub-workspace");
  mkdirSync(insidePaseoHome, { recursive: true });
  const refusedPaseoSub = await handlers.onboardingCommit({ folder: insidePaseoHome, initGit: true });
  assert.equal(refusedPaseoSub.ok, false, "onboarding commit refuses directories inside paseoHome");
  if (!refusedPaseoSub.ok) assert.equal(refusedPaseoSub.code, "unsafe-directory");

  // 2. Also seed a git Paseo workspace and a non-Git Paseo workspace in <home>/projects/projects.json
  const paseoWsRepo = makeProject(t, "paseo-ws-repo");
  const paseoNonGitDir = join(dir, "paseo-nongit-ws");
  mkdirSync(paseoNonGitDir, { recursive: true });
  mkdirSync(join(home, "projects"), { recursive: true });
  writeFileSync(
    join(home, "projects", "projects.json"),
    JSON.stringify({
      version: 1,
      projects: [
        { projectId: "p-ws-1", rootPath: paseoWsRepo.root, kind: "git", archivedAt: null },
        { projectId: "p-ws-2", rootPath: paseoNonGitDir, kind: "non_git", archivedAt: null },
      ],
    }),
  );

  // 3. Discovery finds the greenfield project, unlabeled Role-provider projects, labels.project agent, and both Paseo workspaces
  //    (the snapshot no longer carries a Project list — ADR 0056 — so the core door answers).
  const listed = await fake.daemon.agents.list();
  const discoveredProjects = discoverProjects(stateDir, listed.entries.map((entry) => entry.agent), home);
  const discoveredSlugs = discoveredProjects.map((p) => p.slug);
  assert.ok(discoveredSlugs.includes(addRes.slug), "greenfield project is discovered");
  assert.ok(discoveredSlugs.includes(roleSupRepo.slug), "unlabeled factory-supervisor session's project is discovered");
  assert.ok(discoveredSlugs.includes(roleLeadRepo.slug), "unlabeled factory-lead session's project is discovered");
  assert.ok(discoveredSlugs.includes(rolePeerRepo.slug), "unlabeled factory-peer session's project is discovered");
  assert.ok(discoveredSlugs.includes(labelProjectRepo.slug), "labels.project session's project is discovered");
  assert.ok(discoveredSlugs.includes(paseoWsRepo.slug), "Paseo projects.json workspace is discovered");
  const nonGitEntry = discoveredProjects.find((p) => p.name === "paseo-nongit-ws");
  assert.ok(nonGitEntry !== undefined, "non-Git Paseo workspace is discovered");

  // 4. Since v0.6.0 (ADR 0056) a read never bootstraps: scoping the snapshot to the non-Git Paseo workspace
  //    leaves the folder untouched and reports it as not-yet-a-Project (onboarding offers the Git init).
  const selectNonGit = await handlers.snapshot({ projectRoot: nonGitEntry.root! });
  assert.ok(selectNonGit.ok, selectNonGit.ok ? "" : selectNonGit.error);
  assert.equal(selectNonGit.view.project, null, "a non-Git folder no registration names resolves no Project");
  assert.equal(selectNonGit.view.panel.isProject, false);
  assert.equal(selectNonGit.view.panel.onboarding?.gitRepo, false);
  assert.equal(existsSync(join(paseoNonGitDir, ".git")), false, "snapshot({ projectRoot }) never initialises Git");
});

test("Seam 1.2: deleting a registered Project's folder on disk marks it missingRoot: true and snapshot({ projectRoot }) resolves view.project from persisted registration instead of returning null (v0.0.35, ADR 0024)", async (t) => {
  const deletedProject = makeProject(t, "deleted-finder-repo");
  const liveProject = makeProject(t, "live-neighbor-repo");
  const { stateDir, factory, handlers } = makeSurface(t);

  // Register both projects, save a per-project lane override on deletedProject, and record an accepted task
  writeProjectRegistration(stateDir, deletedProject.slug, { root: deletedProject.root });
  writeProjectRegistration(stateDir, liveProject.slug, { root: liveProject.root });
  saveLanes(stateDir, { supervisor: "claude/opus-4-8" }, deletedProject.slug);

  seedGreenTask(factory, stateDir, "T-DEL-1", deletedProject.root);
  factory.ledger.append({ event: "attempt_accepted", task: "T-DEL-1", attempt: 1, sha: "full0001", accepted_by: "owner" });
  seedGreenTask(factory, stateDir, "T-LIVE-1", liveProject.root);

  // Simulate the Owner deleting deletedProject's folder in Finder
  rmSync(deletedProject.root, { recursive: true, force: true });
  assert.equal(existsSync(deletedProject.root), false);

  // 1. discoverProjects marks deletedProject with missingRoot: true, while liveProject has no missingRoot flag
  const discovered = discoverProjects(stateDir, []);
  const discDeleted = discovered.find((p) => p.slug === deletedProject.slug);
  const discLive = discovered.find((p) => p.slug === liveProject.slug);
  assert.deepEqual(discDeleted, {
    slug: deletedProject.slug,
    name: basename(deletedProject.root),
    root: deletedProject.root,
    commonDir: join(deletedProject.root, ".git"),
    missingRoot: true,
    supervisorId: null,
    leadId: null,
    activeTaskCount: 0,
  });
  assert.deepEqual(discLive, {
    slug: liveProject.slug,
    name: basename(liveProject.root),
    root: liveProject.root,
    commonDir: join(liveProject.root, ".git"),
    supervisorId: null,
    leadId: null,
    activeTaskCount: 0,
  });

  // 2. Selecting the deleted project via snapshot({ projectRoot: deletedProject.root }) resolves view.project with missingRoot: true
  const snap = await handlers.snapshot({ projectRoot: deletedProject.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  const expectedDeletedView = {
    slug: deletedProject.slug,
    name: basename(deletedProject.root),
    root: deletedProject.root,
    commonDir: join(deletedProject.root, ".git"),
    missingRoot: true,
    supervisorId: null,
    leadId: null,
  };
  assert.deepEqual(
    snap.view.project,
    expectedDeletedView,
    "view.project resolves from persisted registration with missingRoot: true instead of snapping back to null",
  );

  // 3. KPIs and lanes scope cleanly to the missing-root project without crashing
  assert.equal(snap.view.kpis.accepted, 1);
  assert.equal(snap.view.lanes.supervisor, "claude/opus-4-8");

  // 4. Selecting by slug also resolves view.project with missingRoot: true
  const snapBySlug = await handlers.snapshot({ projectRoot: deletedProject.slug });
  assert.ok(snapBySlug.ok, snapBySlug.ok ? "" : snapBySlug.error);
  assert.deepEqual(snapBySlug.view.project, expectedDeletedView);
});

test("Seam 1.3a: projectDelete refuses seats with seat-cannot-delete and purges all Factory state, worktrees, branches, correlations, and Paseo records for live and missing-root Projects (v0.0.35, ADR 0024)", async (t) => {
  const targetProject = makeProject(t, "delete-target-repo");
  const siblingProject = makeProject(t, "delete-sibling-repo");
  const missingProject = makeProject(t, "delete-missing-repo");

  const agents: FakeAgent[] = [
    { id: "agent-sup-target", labels: { seat: "supervisor", project: targetProject.slug }, cwd: targetProject.root, workspaceId: "wks-target-main" },
    { id: "agent-lead-target", labels: { seat: "lead", project: targetProject.slug }, cwd: targetProject.root, workspaceId: "wks-target-main" },
    { id: "agent-role-unlabeled", provider: "factory-supervisor", cwd: targetProject.root, labels: {}, workspaceId: "wks-target-main" },
    { id: "agent-worker-target", labels: { seat: "agent", project: targetProject.slug, task: "T-DEL-1" }, cwd: targetProject.root, workspaceId: "wks-target-t1" },
    { id: "agent-sup-sibling", labels: { seat: "supervisor", project: siblingProject.slug }, cwd: siblingProject.root, workspaceId: "wks-sibling-main" },
  ];
  const { stateDir, factory, fake, stopped } = makeSurface(t, agents);

  const archiveWorkspaceReqs: string[] = [];
  const removeProjectReqs: string[] = [];
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "fetch_workspaces_request") {
      return {
        type: "fetch_workspaces_response",
        payload: {
          requestId: message.requestId,
          entries: [
            { id: "wks-target-main", workspaceDirectory: targetProject.root, projectRootPath: targetProject.root },
            { id: "wks-target-t1", workspaceDirectory: join(stateDir, "projects", targetProject.slug, "worktrees", "T-DEL-1") },
            { id: "wks-sibling-main", workspaceDirectory: siblingProject.root, projectRootPath: siblingProject.root },
          ],
        },
      };
    }
    if (message.type === "project.list.request") {
      return {
        type: "project.list.response",
        payload: {
          requestId: message.requestId,
          projects: [
            { projectId: "prj-target-main", projectRootPath: targetProject.root },
            { projectId: "prj-target-wt", projectRootPath: join(stateDir, "projects", targetProject.slug, "worktrees", "T-DEL-1") },
            { projectId: "prj-missing-main", projectRootPath: missingProject.root },
            { projectId: "prj-sibling-main", projectRootPath: siblingProject.root },
          ],
        },
      };
    }
    if (message.type === "archive_workspace_request") {
      archiveWorkspaceReqs.push(String(message.workspaceId));
      return { type: "archive_workspace_response", payload: { requestId: message.requestId } };
    }
    if (message.type === "project.remove.request") {
      removeProjectReqs.push(String(message.projectId));
      return { type: "project.remove.response", payload: { requestId: message.requestId } };
    }
    return null;
  });

  const archivedWorkspaces: string[] = [];
  fake.daemon.workspaces = {
    open: async () => ({ id: "wks-target-main", projectId: "prj-target-main" }),
    create: async () => ({ id: "wks-target-t1", projectId: "prj-target-main" }),
    archive: async (wsId: string) => {
      archivedWorkspaces.push(wsId);
      return { archivedAt: new Date().toISOString(), error: null };
    },
    ref: () => ({
      agents: {
        create: async (opts) => fake.daemon.agents.create({ ...opts, cwd: targetProject.root }),
      },
    }),
  };

  let resetMailboxSlug: string | undefined;
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home: daemon.home,
    daemon: fake.daemon,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    stopAgent: async (agentId) => {
      stopped.push(agentId);
      return { ok: true };
    },
    resetProjectMailbox: (slug) => {
      resetMailboxSlug = slug;
    },
  });

  // Seed registrations, per-project lanes, worktree + branch, tasks, retro, correlations, mailbox, and Paseo projects.json
  const wtPrep = prepareTaskWorktree({ stateDir, workspace: targetProject.root, task: "T-DEL-1" });
  assert.ok(wtPrep.ok, wtPrep.ok ? "" : wtPrep.reason);
  writeFileSync(join(wtPrep.path, "feature.txt"), "hello\n");
  gitCommitAll(wtPrep.path, "worktree commit");

  writeProjectRegistration(stateDir, targetProject.slug, {
    root: targetProject.root,
    workspaceId: "wks-target-main",
    paseoProjectId: "prj-target-main",
    supervisor: "agent-sup-target",
    lead: "agent-lead-target",
    taskWorkspaces: { "T-DEL-1": "wks-target-t1" },
  });
  saveLanes(stateDir, { supervisor: "claude/opus-4-8", lead: "opencode/glm-5.1" }, targetProject.slug);

  writeProjectRegistration(stateDir, siblingProject.slug, {
    root: siblingProject.root,
    workspaceId: "wks-sibling-main",
    paseoProjectId: "prj-sibling-main",
    supervisor: "agent-sup-sibling",
  });
  saveLanes(stateDir, { supervisor: "pi/zai/glm-5.3" }, siblingProject.slug);

  seedGreenTask(factory, stateDir, "T-DEL-1", targetProject.root);
  seedGreenTask(factory, stateDir, "T-DEL-WT", wtPrep.path);
  seedGreenTask(factory, stateDir, "T-SIB-1", siblingProject.root);
  const retroFile = join(stateDir, `retro-${targetProject.slug}-1.json`);
  writeFileSync(retroFile, '{"proposals":[]}\n');
  enqueueLeadMail(join(stateDir, "projects", targetProject.slug, "mailbox.jsonl"), {
    from: "peer",
    kind: "verdict",
    task: "T-DEL-1",
    text: "green",
  });

  const correlations = new CorrelationRegistry(stateDir);
  correlations.issue({ role: "supervisor", projectSlug: targetProject.slug, projectRoot: targetProject.root, agentId: "agent-sup-target" });
  correlations.issue({ role: "agent", projectSlug: targetProject.slug, projectRoot: wtPrep.path, task: "T-DEL-1", agentId: "agent-worker-target" });
  correlations.issue({ role: "supervisor", projectSlug: siblingProject.slug, projectRoot: siblingProject.root, agentId: "agent-sup-sibling" });

  mkdirSync(join(daemon.home, "projects"), { recursive: true });
  writeFileSync(
    join(daemon.home, "projects", "projects.json"),
    JSON.stringify({
      version: 1,
      projects: [
        { projectId: "prj-target-main", rootPath: targetProject.root, kind: "git", archivedAt: null },
        { projectId: "prj-target-wt", rootPath: wtPrep.path, kind: "git", archivedAt: null },
        { projectId: "prj-missing-main", rootPath: missingProject.root, kind: "git", archivedAt: null },
        { projectId: "prj-sibling-main", rootPath: siblingProject.root, kind: "git", archivedAt: null },
      ],
    }),
  );

  // 1. Refuse seats (supervisor, lead, agent) with seat-cannot-delete
  for (const seat of ["supervisor", "lead", "agent"] as const) {
    const refused = await handlers.projectDelete({ projectRoot: targetProject.root, seat });
    assert.equal(refused.ok, false, `expected ${seat} to be refused projectDelete`);
    if (!refused.ok) {
      assert.equal(refused.code, "seat-cannot-delete");
    }
  }
  assert.equal(existsSync(join(stateDir, "projects", targetProject.slug, "project.json")), true, "refused delete leaves project.json intact");

  // 2. Owner deletes live targetProject
  const delRes = await handlers.projectDelete({ projectRoot: targetProject.root });
  assert.ok(delRes.ok, delRes.ok ? "" : delRes.error);
  assert.equal(delRes.project, targetProject.slug);
  assert.equal(delRes.projectRoot, targetProject.root);
  assert.ok(delRes.purgedEvents > 0, "purged ledger events for targetProject");
  assert.deepEqual(delRes.tasks.sort(), ["T-DEL-1", "T-DEL-WT"]);
  assert.ok(delRes.archivedSeats.includes("agent-sup-target"));
  assert.ok(delRes.archivedSeats.includes("agent-lead-target"));
  assert.ok(delRes.archivedSeats.includes("agent-role-unlabeled"));
  assert.ok(delRes.archivedAgents.includes("agent-worker-target"));
  assert.equal(delRes.archivedSeats.includes("agent-sup-sibling"), false, "sibling project seat untouched");
  assert.ok(archivedWorkspaces.includes("wks-target-t1"), "archived task workspace");
  assert.ok(archivedWorkspaces.includes("wks-target-main"), "archived main project workspace");
  assert.equal(resetMailboxSlug, targetProject.slug, "reset in-memory mailbox for deleted project");

  // Entire <stateDir>/projects/<slug>/ directory (including project.json and lanes.json) is gone
  assert.equal(existsSync(join(stateDir, "projects", targetProject.slug)), false, "entire <stateDir>/projects/<slug>/ directory removed");
  assert.equal(existsSync(join(stateDir, "projects", siblingProject.slug, "project.json")), true, "sibling project.json preserved");
  assert.equal(existsSync(join(stateDir, "projects", siblingProject.slug, "lanes.json")), true, "sibling lanes.json preserved");

  // Git worktree and factory/* branch removed from targetProject.root
  const branchesAfter = execFileSync("git", ["branch", "--list", "factory/*"], { cwd: targetProject.root, encoding: "utf8" }).trim();
  assert.equal(branchesAfter, "", "factory/* branches removed from targetProject git repo");

  // Ledger events, gate logs, reports, and retro files for targetProject removed
  assert.equal(factory.ledger.eventsFor("T-DEL-1").length, 0);
  assert.equal(factory.ledger.eventsFor("T-DEL-WT").length, 0);
  assert.ok(factory.ledger.eventsFor("T-SIB-1").length > 0, "sibling ledger events preserved");
  assert.equal(existsSync(join(stateDir, "gate-T-DEL-1-1.log")), false);
  assert.equal(existsSync(join(stateDir, "report-T-DEL-1-1.md")), false);
  assert.equal(existsSync(retroFile), false);

  // CorrelationRegistry entries for targetProject purged, siblingProject preserved
  const freshCorrelations = new CorrelationRegistry(stateDir);
  assert.equal(freshCorrelations.findByAgentId("agent-sup-target"), undefined);
  assert.equal(freshCorrelations.findByAgentId("agent-worker-target"), undefined);
  assert.ok(freshCorrelations.findByAgentId("agent-sup-sibling") !== undefined, "sibling correlation preserved");

  // Daemon WS workspaces and projects swept (including main project record)
  assert.ok(archiveWorkspaceReqs.includes("wks-target-main"), "daemon WS swept target main workspace");
  assert.ok(archiveWorkspaceReqs.includes("wks-target-t1"), "daemon WS swept target worktree workspace");
  assert.equal(archiveWorkspaceReqs.includes("wks-sibling-main"), false, "daemon WS preserved sibling workspace");
  assert.ok(removeProjectReqs.includes("prj-target-main"), "daemon WS removed target main project record");
  assert.ok(removeProjectReqs.includes("prj-target-wt"), "daemon WS removed target worktree project record");
  assert.equal(removeProjectReqs.includes("prj-sibling-main"), false, "daemon WS preserved sibling project record");

  // <home>/projects/projects.json pruned of targetProject and its worktree
  const paseoProjectsAfter = JSON.parse(readFileSync(join(daemon.home, "projects", "projects.json"), "utf8")) as {
    projects: Array<{ projectId: string; rootPath: string }>;
  };
  assert.equal(paseoProjectsAfter.projects.some((p) => p.rootPath === targetProject.root), false, "targetProject pruned from projects.json");
  assert.equal(paseoProjectsAfter.projects.some((p) => p.rootPath === wtPrep.path), false, "worktree pruned from projects.json");
  assert.equal(paseoProjectsAfter.projects.some((p) => p.rootPath === siblingProject.root), true, "siblingProject kept in projects.json");

  // Refreshed view has project: null and no longer lists targetProject
  assert.equal(delRes.view?.project, null, "refreshed view clears active project to null");
  assert.match(delRes.summary, /Deleted project .* and purged all Factory state/);

  // 3. Delete a missing-root Project (folder already deleted in Finder)
  writeProjectRegistration(stateDir, missingProject.slug, { root: missingProject.root });
  saveLanes(stateDir, { supervisor: "claude/opus-4-8" }, missingProject.slug);
  seedGreenTask(factory, stateDir, "T-MISS-1", missingProject.root);
  rmSync(missingProject.root, { recursive: true, force: true });
  assert.equal(existsSync(missingProject.root), false);

  const missingDelRes = await handlers.projectDelete({ projectRoot: missingProject.root });
  assert.ok(missingDelRes.ok, missingDelRes.ok ? "" : missingDelRes.error);
  assert.equal(missingDelRes.project, missingProject.slug);
  assert.equal(existsSync(join(stateDir, "projects", missingProject.slug)), false, "missing-root project directory completely removed");
  assert.equal(factory.ledger.eventsFor("T-MISS-1").length, 0, "missing-root project ledger events purged");
});

/** Reads the daemon-global `<home>/config.json` the role providers reconcile into. */
function readHomeConfig(home: string): { providers: Record<string, { extends?: string; models?: { id: string }[] }>; profiles: { id: string; model?: string }[] } {
  const parsed = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as {
    agents?: { providers?: Record<string, { extends?: string; models?: { id: string }[] }> };
    daemon?: { agentProfiles?: { id: string; model?: string }[] };
  };
  return { providers: parsed.agents?.providers ?? {}, profiles: parsed.daemon?.agentProfiles ?? [] };
}

test("Seam 2: saving lanes, batching, or applying a profile on Project A leaves the New Chat picker anchored to the MACHINE table while preserving per-Project lanes.json isolation (ADR 0026 §1/§2/§5; v0.6.1 ADR 0057 §11)", async (t) => {
  const projectA = makeProject(t, "iso-a");
  const projectB = makeProject(t, "iso-b");
  const { home, stateDir, handlers } = makeSurface(t, []);
  // The machine table baseline.
  writeLanes(stateDir, {
    supervisor: "pi/zai/glm-5.3",
    lead: "pi/zai/glm-5.3",
    worker: "pi/zai/glm-5.3",
    watch: "pi/zai/glm-5.3",
    freshEyes: "pi/zai/glm-5.3",
  });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), `${JSON.stringify({ agents: { providers: {} }, daemon: { agentProfiles: [] } }, null, 2)}\n`);

  // 1. A single project-scoped save on Project A leaves the picker on the MACHINE model (v0.6.1, ADR 0057 §11).
  const supSave = await handlers.lanesSet({ lane: "supervisor", value: "claude/claude-opus-4-6:high", projectRoot: projectA.root });
  assert.ok(supSave.ok, supSave.ok ? "" : supSave.error);
  const afterSave = readHomeConfig(home);
  assert.equal(
    afterSave.providers[FACTORY_ROLE_PROVIDERS.supervisor]?.models?.[0]?.id,
    "zcode/glm-5.3",
    "factory-supervisor keeps the MACHINE supervisor model in <paseoHome>/config.json after A's save",
  );
  assert.equal(afterSave.profiles.find((row) => row.id === FACTORY_ROLE_PROVIDERS.supervisor)?.model, "zcode/glm-5.3");

  // 2. The atomic batch save lands A's remaining matrix lanes in ONE write — the globals stay machine-anchored.
  const batch = await handlers.lanesSetBatch({ lanes: { lead: "codex/gpt-5.4:high", worker: "opencode/glm-5.1" }, projectRoot: projectA.root });
  assert.ok(batch.ok, batch.ok ? "" : batch.error);
  assert.equal(batch.lanes.supervisor, "claude/claude-opus-4-6:high");
  assert.equal(batch.lanes.lead, "codex/gpt-5.4:high");
  assert.equal(batch.lanes.worker, "opencode/glm-5.1");
  const afterBatch = readHomeConfig(home);
  assert.equal(afterBatch.providers[FACTORY_ROLE_PROVIDERS.lead]?.models?.[0]?.id, "zcode/glm-5.3", "factory-lead keeps the machine lead model, not A's gpt-5.4 override");
  assert.equal(afterBatch.providers[FACTORY_ROLE_PROVIDERS.agent]?.models?.[0]?.id, "zcode/glm-5.3", "factory-peer keeps the machine worker model, not A's glm-5.1 override");

  // 3. Save the current 6-lane table as a profile (the + Save as Profile… act).
  const savedProfile = await handlers.profilesSave({ name: "A Setup", projectRoot: projectA.root });
  assert.ok(savedProfile.ok, savedProfile.ok ? "" : savedProfile.error);
  assert.equal(savedProfile.profile.id, "a-setup");
  assert.equal(savedProfile.profile.lanes.supervisor, "claude/claude-opus-4-6:high");
  assert.equal(savedProfile.profile.lanes.lead, "codex/gpt-5.4:high");
  assert.equal(savedProfile.profile.lanes.worker, "opencode/glm-5.1");
  assert.equal(savedProfile.profile.description, null);

  // The scoped snapshot carries the library and A's override state.
  const snapA = await handlers.snapshot({ projectRoot: projectA.root });
  assert.ok(snapA.ok, snapA.ok ? "" : snapA.error);
  assert.equal(snapA.view.profiles.length, 1);
  assert.equal(snapA.view.profiles[0]?.name, "A Setup");
  assert.equal(snapA.view.hasProjectLaneOverride, true, "A's own lanes.json names lanes");
  assert.equal(snapA.view.machineLanes.supervisor, "pi/zcode/glm-5.3", "the machine-only table rides the scoped view — the reset gate's next table (Implementation Decision 4)");
  assert.equal(snapA.view.machineLanes.lead, "pi/zcode/glm-5.3");
  assert.equal(snapA.view.lanes.supervisor, "claude/claude-opus-4-6:high", "the scoped effective table still carries A's overrides beside the machine half");
  assert.equal(snapA.view.activeProfileId, "a-setup", "a profile whose 6 lanes match the table is the active one");
  assert.equal(snapA.view.activeProfileModified, false, "the table still matches the saved profile");
  const snapGlobal = await handlers.snapshot({});
  assert.ok(snapGlobal.ok, snapGlobal.ok ? "" : snapGlobal.error);
  assert.equal(snapGlobal.view.hasProjectLaneOverride, false, "the unscoped view has no Project override");
  assert.equal(snapGlobal.view.activeProfileId, null, "the machine table matches no profile");
  assert.deepEqual(snapGlobal.view.machineLanes, snapGlobal.view.lanes, "the unscoped view's machine half equals its effective table");

  // 4. Apply Copy-on-Apply to Project B — one atomic 6-lane write, recorded scope.
  const applied = await handlers.profilesApply({ profileId: "a-setup", projectRoot: projectB.root });
  assert.ok(applied.ok, applied.ok ? "" : applied.error);
  assert.equal(applied.lanes.worker, "opencode/glm-5.1");
  assert.match(applied.modelSync, /skipped — no live supervisor agent for project/, "B has no live seats to transition");
  const snapB = await handlers.snapshot({ projectRoot: projectB.root });
  assert.ok(snapB.ok, snapB.ok ? "" : snapB.error);
  assert.equal(snapB.view.activeProfileId, "a-setup", "the recorded activeProfileByScope entry names the applied profile");
  assert.equal(snapB.view.activeProfileModified, false);
  assert.equal(snapB.view.hasProjectLaneOverride, true, "the apply wrote B's own override file");
  assert.equal(snapB.view.lanes.lead, "codex/gpt-5.4:high");
  const afterApply = readHomeConfig(home);
  assert.equal(
    afterApply.providers[FACTORY_ROLE_PROVIDERS.supervisor]?.models?.[0]?.id,
    "zcode/glm-5.3",
    "applying a profile on Project B leaves the New Chat picker anchored to the machine table (v0.6.1, ADR 0057 §11)",
  );

  // 5. Tweak one lane on B — only B's override changes, the profile shows modified.
  const tweak = await handlers.lanesSetBatch({ lanes: { worker: "claude/claude-sonnet-4-6" }, projectRoot: projectB.root });
  assert.ok(tweak.ok, tweak.ok ? "" : tweak.error);
  const snapBModified = await handlers.snapshot({ projectRoot: projectB.root });
  assert.ok(snapBModified.ok, snapBModified.ok ? "" : snapBModified.error);
  assert.equal(snapBModified.view.activeProfileId, "a-setup", "the recorded profile stays active through a tweak");
  assert.equal(snapBModified.view.activeProfileModified, true, "the table now differs from the recorded profile");
  const lanesAAfterTweak = loadLanes(stateDir, projectA.slug);
  assert.ok(lanesAAfterTweak.ok, lanesAAfterTweak.ok ? "" : lanesAAfterTweak.reason);
  assert.equal(lanesAAfterTweak.lanes.worker, "opencode/glm-5.1", "Project A's override is untouched by B's tweak");

  // 6. Reset B to the machine default — override gone, scope entry cleared, and picker reconciled to B's effective (machine) table.
  const reset = await handlers.lanesReset({ projectRoot: projectB.root });
  assert.ok(reset.ok, reset.ok ? "" : reset.error);
  assert.equal(reset.removed, true);
  assert.equal(reset.lanes.worker, "pi/zcode/glm-5.3", "B inherits the machine table again");
  assert.equal(existsSync(join(stateDir, "projects", projectB.slug, "lanes.json")), false);
  const afterResetB = readHomeConfig(home);
  assert.equal(
    afterResetB.providers[FACTORY_ROLE_PROVIDERS.supervisor]?.models?.[0]?.id,
    "zcode/glm-5.3",
    "resetting B reconciles <paseoHome>/config.json to B's inherited machine lanes while A's lanes.json stays intact",
  );
  const snapBReset = await handlers.snapshot({ projectRoot: projectB.root });
  assert.ok(snapBReset.ok, snapBReset.ok ? "" : snapBReset.error);
  assert.equal(snapBReset.view.hasProjectLaneOverride, false);
  assert.equal(snapBReset.view.activeProfileId, null, "the reset cleared the scope's recorded profile and the machine table matches none");
  assert.equal(snapBReset.view.activeProfileModified, false);

  // 7. Delete the profile — Copy-on-Apply means no Project's lanes change.
  const deleted = await handlers.profilesDelete({ profileId: "a-setup" });
  assert.ok(deleted.ok, deleted.ok ? "" : deleted.error);
  assert.equal(deleted.deleted, true);
  const snapAfterDelete = await handlers.snapshot({ projectRoot: projectA.root });
  assert.ok(snapAfterDelete.ok, snapAfterDelete.ok ? "" : snapAfterDelete.error);
  assert.deepEqual(snapAfterDelete.view.profiles, []);
  assert.equal(snapAfterDelete.view.activeProfileId, null);
  assert.equal(snapAfterDelete.view.lanes.supervisor, "claude/claude-opus-4-6:high", "A's own override file survives the profile delete");

  // Refusals are data: an unknown profile id, an invalid lane batch, an unresolvable root.
  const unknownProfile = await handlers.profilesApply({ profileId: "nope", projectRoot: projectB.root });
  assert.ok(!unknownProfile.ok);
  assert.equal(unknownProfile.code, "profile-not-found");
  const badBatch = await handlers.lanesSetBatch({ lanes: { watch: "auto" }, projectRoot: projectB.root });
  assert.ok(!badBatch.ok);
  assert.equal(badBatch.code, "invalid-lane");
  const unknownRoot = await handlers.lanesReset({ projectRoot: join(home, "not-a-repo") });
  assert.ok(!unknownRoot.ok);
  assert.equal(unknownRoot.code, "unknown-project");
});

test("Seam 2: profilesApply and lanesReset follow the Live-Seat Transition Law — same family syncs the live seat in place, a family change retires the live Supervisor and rotates the Lead (v0.0.38, ADR 0026 §3/§4)", async (t) => {
  const projectA = makeProject(t, "live-a");
  const { home, stateDir, handlers, modelSyncs, thinkingSyncs, stopped, fake, leadRetired } = makeSurface(t, [
    { id: "a-sup", labels: { seat: "supervisor", project: projectA.slug }, provider: "claude/claude-sonnet-4-6" },
    { id: "a-lead", labels: { seat: "lead", project: projectA.slug }, provider: "codex/gpt-5.4" },
  ]);
  writeProjectRegistration(stateDir, projectA.slug, { root: projectA.root, supervisor: "a-sup", lead: "a-lead" });
  void home;

  // A profile that keeps A's supervisor in the claude family (in-place) but
  // moves its lead to claude (a codex → claude family change: retire/rotate).
  const saved = await handlers.profilesSave({
    id: "mixed-families",
    name: "Mixed families",
    lanes: {
      supervisor: "claude/claude-opus-4-6:high",
      lead: "claude/claude-sonnet-4-6",
      worker: "opencode/glm-5.1",
      watch: "pi/zai/glm-5.3",
      freshEyes: "pi/zai/glm-5.3",
    },
  });
  assert.ok(saved.ok, saved.ok ? "" : saved.error);

  const applied = await handlers.profilesApply({ profileId: "mixed-families", projectRoot: projectA.root });
  assert.ok(applied.ok, applied.ok ? "" : applied.error);

  // Supervisor: claude → claude — model and thinking update IN PLACE, the session survives.
  assert.deepEqual(modelSyncs, [{ agentId: "a-sup", model: "claude-opus-4-6" }], "the live Supervisor's model was pushed in place");
  assert.deepEqual(thinkingSyncs, [{ agentId: "a-sup", thinkingOptionId: "high" }]);
  assert.ok(!stopped.includes("a-sup"), "a same-family change never cancels the live Supervisor");
  assert.ok(!fake.archived.includes("a-sup"), "a same-family change never archives the live Supervisor");
  assert.match(applied.modelSync, /applied — agent a-sup.*in place/);

  // Without the handoff runtime a family change refuses and preserves both seats.
  assert.deepEqual(stopped, []);
  assert.deepEqual(fake.archived, []);
  assert.equal(readProjectRegistration(stateDir, projectA.slug)?.lead, "a-lead");
  assert.deepEqual(leadRetired, []);
  assert.equal(modelSyncs.length, 1);
  assert.match(applied.modelSync, /refused.*handoff unavailable/);
  writeLanes(stateDir, { supervisor: "pi/zcode/glm-5.3" });
  const reset = await handlers.lanesReset({ projectRoot: projectA.root });
  assert.ok(reset.ok, reset.ok ? "" : reset.error);
  assert.deepEqual(stopped, []);
  assert.deepEqual(fake.archived, []);
  assert.equal(readProjectRegistration(stateDir, projectA.slug)?.supervisor, "a-sup");
  assert.match(reset.modelSync, /refused.*previous lane is restored/);
});

test("daemon plugin bridge: self-heals a v0.0.40 poisoned factory-supervisor extends ('antigravity') in <home>/config.json before opening the WebSocket so Check Updates and plugin listing never fail with 'daemon socket closed before response'", async (t) => {
  const daemon = await startFakeDaemon(t, (message) => {
    if (message.type === "plugin.source.status.request") {
      return {
        type: "plugin.source.status.response",
        payload: {
          requestId: message.requestId,
          plugins: [
            {
              id: "paseo-factory",
              source: "git",
              path: "/plugins/paseo-factory",
              currentCommit: "39c3fe6",
              latestCommit: "80190a4",
              commitsBehind: 1,
              updateAvailable: true,
            },
          ],
        },
      };
    }
    if (message.type === "plugin.list.request") {
      return {
        type: "plugin.list.response",
        payload: {
          requestId: message.requestId,
          plugins: [{ id: "paseo-factory", path: "/plugins/paseo-factory", enabled: true, status: "running" }],
        },
      };
    }
    return null;
  });

  // Seed <home>/config.json with the exact v0.0.40 poison-pill ("extends": "antigravity")
  // that causes Paseo 0.13.0's new Session() -> loadPersistedConfig(paseoHome) to throw
  // and close the WebSocket with 4002 ("Invalid hello").
  writeFileSync(
    join(daemon.home, "config.json"),
    `${JSON.stringify(
      {
        version: 3,
        agents: {
          providers: {
            opencode: { enabled: true },
            "factory-supervisor": {
              extends: "antigravity",
              label: "Supervisor (Factory)",
              enabled: true,
              paseoTools: { enabled: false },
              env: { PASEO_FACTORY_SEAT: "supervisor" },
              additionalModels: [{ id: "gemini-4-argon-high", label: "gemini-4-argon-high", isDefault: true }],
            },
          },
        },
      },
      null,
      2,
    )}\n`,
  );

  const stateDir = join(daemon.home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home: daemon.home,
    daemon: fakeDaemon([]).daemon,
    vaultRunner: unauthenticatedGhRunner().runner,
  });

  const check = await handlers.pluginsCheckUpdates({});
  assert.ok(check.ok, check.ok ? "" : check.error);
  assert.deepEqual(check.updatesAvailable, ["paseo-factory"]);

  const healed = readHomeConfig(daemon.home);
  assert.equal(healed.providers["factory-supervisor"]?.extends, "opencode", "healed 'antigravity' extends to 'opencode' before opening the WebSocket");
  assert.deepEqual(healed.providers["factory-supervisor"]?.models, [
    { id: "gemini-4-argon-high", label: "gemini-4-argon-high", isDefault: true },
  ]);
});

test("leadEnsure: recovers when supervisorSnapshot.workspaceId throws 'Workspace <id> has no available directory' via workspace recovery or workspaces.open / daemon.agents.create fallback", async (t) => {
  const project = makeProject(t, "profile-max");
  const agents: FakeAgent[] = [
    {
      id: "sup-archived-ws",
      provider: "antigravity/gemini-4-argon-high",
      cwd: project.root,
      labels: { seat: "supervisor", project: project.slug },
      workspaceId: "wks_archived_sup",
    },
  ];
  const { stateDir, handlers, fake } = makeSurface(t, agents);
  writeProjectRegistration(stateDir, project.slug, {
    root: project.root,
    supervisor: "sup-archived-ws",
    workspaceId: "wks_archived_sup",
  });

  const wsCreateAttempts: string[] = [];
  let reopenCalls = 0;
  fake.daemon.workspaces = {
    open: async () => {
      reopenCalls += 1;
      return { id: "wks_reopened_main", projectId: "prj_profile_max" };
    },
    create: async () => ({ id: "wks_created_unused" }),
    archive: async () => ({}),
    ref: (workspaceId: string) => ({
      agents: {
        create: async (options) => {
          wsCreateAttempts.push(workspaceId);
          if (workspaceId === "wks_archived_sup") {
            throw new Error(`Workspace ${workspaceId} has no available directory`);
          }
          const id = `lead-in-${workspaceId}`;
          agents.push({
            id,
            title: options.title ?? undefined,
            provider: options.config.provider,
            cwd: project.root,
            labels: options.labels,
            workspaceId,
          });
          return { id };
        },
      },
    }),
  };

  const ensured = await handlers.leadEnsure({
    projectRoot: project.root,
    message: "Audit and implement wave 1.",
  });
  assert.ok(ensured.ok, ensured.ok ? "" : ensured.error);
  assert.equal(ensured.created, true);
  assert.equal(ensured.agentId, "lead-in-wks_reopened_main");
  assert.ok(reopenCalls >= 1, "reopened main workspace after archived workspace threw");
  assert.deepEqual(wsCreateAttempts, ["wks_archived_sup", "wks_reopened_main"]);
  assert.deepEqual(fake.sent, [{ agentId: "lead-in-wks_reopened_main", text: "Audit and implement wave 1." }]);
  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.lead, "lead-in-wks_reopened_main");
  assert.equal(reg?.workspaceId, "wks_reopened_main", "healed project.json workspaceId to the reopened workspace");
  assert.equal(reg?.paseoProjectId, "prj_profile_max");
});

test("sweepProjectWorkspaces: keepWorkspaceIds preserves an opening Supervisor session's workspaceId before the agent is listed in daemon.agents.list() or bound in project.json", async (t) => {
  const project = makeProject(t, "profile-max-open");
  // Simulate an older Supervisor bound in project.json (`wks_old_sup`) while a new Supervisor
  // session is in `server.before("agent.session_open")` on `wks_opening_sup` (not yet in agents.list()).
  const agents: FakeAgent[] = [
    {
      id: "sup-old",
      provider: "antigravity/gemini-4-argon-high",
      cwd: project.root,
      labels: { seat: "supervisor", project: project.slug },
      workspaceId: "wks_old_sup",
    },
  ];
  const { home, stateDir, factory, fake } = makeSurface(t, agents);
  writeProjectRegistration(stateDir, project.slug, {
    root: project.root,
    supervisor: "sup-old",
    workspaceId: "wks_old_sup",
  });

  const capturedKeepIds: string[][] = [];
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fake.daemon,
    cleanupDaemonWorkspaces: async (_cleanupHome, input) => {
      capturedKeepIds.push([...(input.keepWorkspaceIds ?? [])]);
      return { ok: true, removedWorkspaceIds: [], removedProjectIds: [] };
    },
  });

  await handlers.sweepProjectWorkspaces({
    projectRoot: project.root,
    keepWorkspaceIds: ["wks_opening_sup"],
  });

  assert.equal(capturedKeepIds.length, 1);
  assert.ok(
    capturedKeepIds[0]!.includes("wks_opening_sup"),
    "opening Supervisor workspaceId is protected in keepWorkspaceIds during session_open sweep",
  );
  assert.ok(capturedKeepIds[0]!.includes("wks_old_sup"));
});


test("pluginsInstall and installDaemonPlugin support switching paseo-factory between GitHub and local checkout", async t => {
  const { handlers, home, pluginInstalls } = makeSurface(t);
  const toGit = await handlers.pluginsInstall({ target: "paseo-factory" });
  assert.ok(toGit.ok, toGit.ok ? "" : toGit.error);
  assert.deepEqual(toGit.installed, ["paseo-factory"]);
  assert.equal(toGit.summary, "installed paseo-factory from git:daymanondev/paseo-factory:plugin");
  assert.deepEqual(pluginInstalls, [
    { home, input: { id: "paseo-factory", source: "git:daymanondev/paseo-factory:plugin" } },
  ]);

  const daemon = await startFakeDaemon(t, (message) => {
    const type = String(message.type);
    if (type === "plugin.remove.request") {
      return { type: "plugin.remove.response", payload: { requestId: message.requestId } };
    }
    if (type === "plugin.source.install.request" || type === "plugin.directory.install.request") {
      return {
        type: type.replace(".request", ".response"),
        payload: {
          requestId: message.requestId,
          plugin: {
            id: message.id,
            path: type === "plugin.directory.install.request" ? message.path : "/plugins/paseo-factory",
            enabled: true,
            status: "running",
          },
        },
      };
    }
    return null;
  });

  // Create a local repo checkout with nested plugin/paseo-plugin.json to verify auto-normalization to <repo>/plugin
  const repoDir = makeTempDir("paseo-factory-checkout-");
  disposeDir(t, repoDir);
  mkdirSync(join(repoDir, "plugin"), { recursive: true });
  writeFileSync(join(repoDir, "plugin", "paseo-plugin.json"), JSON.stringify({ id: "paseo-factory", name: "Factory" }));

  const switchedLocal = await installDaemonPlugin(daemon.home, { id: "paseo-factory", source: repoDir });
  assert.ok(switchedLocal.ok, switchedLocal.ok ? "" : switchedLocal.reason);
  assert.deepEqual(
    daemon.frames.map((f) => f.type),
    ["plugin.remove.request", "plugin.directory.install.request"],
    "Core source replacement removes existing paseo-factory before installing the new source via detached helper",
  );
  assert.equal(
    daemon.frames[1]!.message.path,
    join(repoDir, "plugin"),
    "repo root containing plugin/paseo-plugin.json auto-normalizes to <repo>/plugin",
  );
});



test("v0.0.58 reset retires every duplicate seat and purges correlations and product history", async (t) => {
  const project = makeProject(t, "clean-slate");
  const agents: FakeAgent[] = [
    { id: "old-lead", labels: { seat: "lead", project: project.slug }, cwd: project.root },
    { id: "bound-lead", provider: "factory-lead", cwd: project.root },
    { id: "supervisor", labels: { seat: "supervisor", project: project.slug }, cwd: project.root },
  ];
  const { handlers, stateDir, stopped, fake } = makeSurface(t, agents);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "bound-lead", supervisor: "supervisor" });
  const registry = new CorrelationRegistry(stateDir);
  for (const role of ["lead", "supervisor", "agent"] as const) registry.issue({ role, projectRoot: project.root, projectSlug: project.slug });
  assert.equal(registry.list().length, 3);
  const projectDir = join(stateDir, "projects", project.slug);
  for (const file of ["lanes.json", "project-settings.json"]) writeFileSync(join(projectDir, file), "{}\n");
  mkdirSync(join(project.root, ".claude"));
  writeFileSync(join(project.root, ".claude", "CLAUDE.md"), "local rules");
  writeFileSync(join(project.root, ".worktreeinclude"), ".agents/\n");
  mkdirSync(join(project.root, ".agents", "skills"), { recursive: true });
  writeFileSync(join(project.root, ".agents", "skills", "local.md"), "local skill");
  writeFileSync(join(project.root, ".gitignore"), "node_modules/\n");
  writeFileSync(join(project.root, "CONTEXT.md"), "old domain");
  gitCommitAll(project.root);
  writeFileSync(join(project.root, "untracked.txt"), "old artifact");
  const result = await handlers.projectReset({ projectRoot: project.root });
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.archivedSeats.sort(), ["bound-lead", "old-lead", "supervisor"]);
  assert.deepEqual([...stopped].sort(), [...fake.archived].sort());
  assert.equal(new CorrelationRegistry(stateDir).list().length, 0);
  assert.equal(registry.list().length, 0, "an existing registry cannot retain purged tokens");
  for (const file of ["lanes.json", "project-settings.json"]) assert.equal(readFileSync(join(projectDir, file), "utf8"), "{}\n");
  assert.equal(readFileSync(join(project.root, ".claude", "CLAUDE.md"), "utf8"), "local rules");
  assert.equal(readFileSync(join(project.root, ".worktreeinclude"), "utf8"), ".agents/\n");
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: project.root, encoding: "utf8" }), "");
  assert.equal(existsSync(join(project.root, "CONTEXT.md")), false);
  assert.equal(existsSync(join(project.root, "untracked.txt")), false);
  assert.equal(readFileSync(join(project.root, ".agents", "skills", "local.md"), "utf8"), "local skill");
  assert.equal(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: project.root, encoding: "utf8" }).trim(), "1");
});

test("v0.0.58 ensure prefers the registered seat and retires all duplicates before dispatch", async (t) => {
  const project = makeProject(t, "seat-law");
  const agents: FakeAgent[] = [
    { id: "old", labels: { seat: "lead", project: project.slug }, cwd: project.root },
    { id: "canonical", cwd: project.root },
    { id: "native", provider: "factory-lead", cwd: project.root },
  ];
  const { handlers, stateDir, fake, leadRetired } = makeSurface(t, agents);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "canonical" });
  const result = await handlers.leadEnsure({ projectRoot: project.root, message: "fresh directive" });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.agentId, "canonical");
  assert.deepEqual(fake.archived.sort(), ["native", "old"]);
  assert.deepEqual(leadRetired.map(event => event.agentId).sort(), ["native", "old"]);
  assert.equal(fake.sent.at(-1)?.agentId, "canonical");
});

test("v0.0.58 keepSeats preserves standing correlations and product history only", async (t) => {
  const project = makeProject(t, "keep-seats");
  const { handlers, stateDir } = makeSurface(t);
  const sup = await handlers.supervisorEnsure({ projectRoot: project.root });
  const lead = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(sup.ok && lead.ok);
  const registry = new CorrelationRegistry(stateDir);
  for (const role of ["lead", "supervisor", "agent"] as const) registry.issue({ role, projectRoot: project.root, projectSlug: project.slug });
  assert.equal(registry.list().length, 3);
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project.root, encoding: "utf8" });
  const result = await handlers.projectReset({ projectRoot: project.root, keepSeats: true });
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(registry.list().map(record => record.role).sort(), ["lead", "supervisor"]);
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: project.root, encoding: "utf8" }), head);
  assert.ok(existsSync(join(project.root, "README.md")));
});

test("v0.0.58 concurrent ensures create only one active seat", async (t) => {
  const project = makeProject(t, "concurrent-seat");
  const { handlers, fake } = makeSurface(t);
  const results = await Promise.all([handlers.leadEnsure({ projectRoot: project.root }), handlers.leadEnsure({ projectRoot: project.root })]);
  assert.ok(results.every(result => result.ok));
  assert.equal(fake.created.length, 1);
  assert.equal(results[0].ok && results[0].agentId, results[1].ok && results[1].agentId);
});

test("v0.0.58 unscoped revoke refuses a neighbor's native Supervisor", async (t) => {
  const a = makeProject(t, "revoke-a"), b = makeProject(t, "revoke-b");
  const { handlers, fake } = makeSurface(t, [
    { id: "a", labels: { seat: "supervisor", project: a.slug }, cwd: a.root },
    { id: "b", provider: "factory-supervisor", cwd: b.root },
  ]);
  const result = await handlers.supervisorRevoke({});
  assert.equal(result.ok, false);
  assert.deepEqual(fake.archived, []);
});

test("v0.0.58 unhealthy seat archive failure prevents replacement creation", async (t) => {
  const project = makeProject(t, "archive-fails");
  const { factory, stateDir, home, fake } = makeSurface(t, [{ id: "broken", status: "error", labels: { seat: "lead", project: project.slug }, cwd: project.root }]);
  fake.daemon.agents.ref = () => ({ send: async () => {}, archive: async () => { throw new Error("archive offline"); }, timeline: { refetch: async () => ({ entries: [] }) } });
  const handlers = createSurfaceHandlers({ factory, stateDir, home, daemon: fake.daemon, stopAgent: async () => { throw new Error("cancel offline"); } });
  const result = await handlers.leadEnsure({ projectRoot: project.root });
  assert.equal(result.ok, false);
  assert.deepEqual(fake.created, []);
});

test("v0.0.58 refuses resetting the plugin checkout before retiring any seats", async (t) => {
  const project = makeProject(t, "protected-plugin");
  const { factory, stateDir, home, fake } = makeSurface(t, [{ id: "lead", labels: { seat: "lead", project: project.slug }, cwd: project.root }]);
  const handlers = createSurfaceHandlers({ factory, stateDir, home, daemon: fake.daemon, pluginDir: project.root });
  const result = await handlers.projectReset({ projectRoot: project.root });
  assert.equal(result.ok, false);
  assert.deepEqual(fake.archived, []);
  assert.ok(existsSync(join(project.root, "README.md")));
});

test("v0.0.58 unbound seats resolve to the most recently updated candidate", async (t) => {
  const project = makeProject(t, "latest-seat");
  const { handlers, fake } = makeSurface(t, [
    { id: "older", labels: { seat: "lead", project: project.slug }, updatedAt: "2026-10-01T00:00:00Z", cwd: project.root },
    { id: "newer", labels: { seat: "lead", project: project.slug }, updatedAt: "2026-10-29T00:00:00Z", cwd: project.root },
  ]);
  const result = await handlers.leadEnsure({ projectRoot: project.root });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.agentId, "newer");
  assert.deepEqual(fake.archived, ["older"]);
});

test("v0.0.58 resets a linked-worktree Project without changing the main branch", async (t) => {
  const main = makeProject(t, "linked-main");
  const worktree = join(makeTempDir(), "linked");
  disposeDir(t, dirname(worktree));
  execFileSync("git", ["worktree", "add", "-b", "linked-project", worktree], { cwd: main.root, stdio: "pipe" });
  const original = execFileSync("git", ["rev-parse", "HEAD"], { cwd: main.root, encoding: "utf8" });
  const { handlers } = makeSurface(t);
  const result = await handlers.projectReset({ projectRoot: worktree });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim(), "1");
  assert.equal(existsSync(join(worktree, "README.md")), false);
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: main.root, encoding: "utf8" }), original);
});

test("ADR 0036: snapshot surfaces only the Factory Core Skill Pack, pluginsCheckUpdates checks remote versions, and pluginsInstall / pluginsManage install, update, reload, and protect mandatory tools against disable/remove", async (t) => {
  const userHome = makeTempDir("companion-tools-home-");
  disposeDir(t, userHome);
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const fake = fakeDaemon([]);

  const { CORE_SKILL_SOURCES } = await import('../src/companion-tools.ts');
  const toolCalls: Array<{ command: string; args: string[] }> = [];
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    userHome,
    daemon: fake.daemon,
    listPlugins: async () => ({
      ok: true,
      plugins: [{ id: "paseo-factory", path: "/plugins/paseo-factory", enabled: true, status: "running" }],
    }),
    checkPluginUpdates: async () => ({
      ok: true,
      checkedAt: "2026-10-31T12:00:00.000Z",
      statuses: [],
    }),
    companionToolRunner: (command, args) => {
      toolCalls.push({ command, args });
      if (args[0] === 'clone') for (const entry of CORE_SKILL_SOURCES.filter(e => e.sourceUrl === args[3])) {
        mkdirSync(join(args[4]!, entry.skillPath), { recursive: true });
        writeFileSync(join(args[4]!, entry.skillPath, 'SKILL.md'), `# ${entry.name}`);
      }

      if (command === "git" && args[0] === "ls-remote") {
        return { status: 0, stdout: "9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e\tHEAD\n", stderr: "" };
      }
      return { status: 0, stdout: "d0ef4f344dc60fb53df2fa1bcceb8dc3efdb1fb5", stderr: "" };
    },
  });

  // 1. Initial snapshot reports both companionTools as not_installed
  const snap1 = await handlers.snapshot({});
  assert.ok(snap1.ok, snap1.ok ? "" : snap1.error);
  assert.deepEqual(
    snap1.view.companionTools?.map((tool) => [tool.id, tool.status]),
    [
      ["factory-skills-pack", "not_installed"],
    ],
  );

  // 3. Stage a skill in vault-runtime and install factory-skills-pack
  mkdirSync(join(home, "vault-runtime/config/skills/tdd"), { recursive: true });
  writeFileSync(join(home, "vault-runtime/config/skills/tdd/SKILL.md"), "# TDD\n");
  const instPack = await handlers.pluginsInstall({ target: "factory-skills-pack" });
  assert.ok(instPack.ok, instPack.ok ? "" : instPack.error);
  assert.deepEqual(instPack.installed, ["factory-skills-pack"]);
  assert.equal(existsSync(join(userHome, ".agents/skills/tdd/SKILL.md")), true);
  assert.equal(existsSync(join(userHome, ".pi/agent/skills/tdd/SKILL.md")), true);

  // 4. Snapshot now reports both companionTools as running
  const snap2 = await handlers.snapshot({});
  assert.ok(snap2.ok, snap2.ok ? "" : snap2.error);
  assert.deepEqual(
    snap2.view.companionTools?.map((tool) => [tool.id, tool.status, tool.version]),
    [
      ["factory-skills-pack", "running", "10.0.0"],
    ],
  );

  // 5. pluginsCheckUpdates checks remote updates for companionTools too
  const checkRes = await handlers.pluginsCheckUpdates({});
  assert.ok(checkRes.ok, checkRes.ok ? "" : checkRes.error);
  assert.ok(!checkRes.updatesAvailable.includes("impeccable"));
  assert.ok(toolCalls.every(c => c.command !== "npm" && c.command !== "npx"));
  assert.ok(checkRes.updatesAvailable.includes("factory-skills-pack"));

  // 6. Manage reload succeeds, while disable and remove are refused with companion-tool-protected
  const reloadPack = await handlers.pluginsManage({ pluginId: "factory-skills-pack", action: "reload" });
  assert.ok(reloadPack.ok);
  const removePack = await handlers.pluginsManage({ pluginId: "factory-skills-pack", action: "remove" });
  assert.equal(removePack.ok, false);
  if (!removePack.ok) assert.equal(removePack.code, "companion-tool-protected");
});




test("Helper MCP surface sync probes health, toggles provisioning and never exposes secrets", async (t) => {
  const dir = makeTempDir(); disposeDir(t, dir);
  const stateDir = join(dir, "state"), userHome = join(dir, "user");
  mkdirSync(join(userHome, ".pi/agent"), { recursive: true });
  const http = createServer((req, res) => { res.statusCode = req.url === "/denied" ? 401 : req.url === "/broken" ? 503 : 200; res.end("{}"); });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve)); t.after(() => http.close());
  const address = http.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  writeFileSync(join(userHome, ".pi/agent/mcp.json"), JSON.stringify({ mcpServers: {
    good: { url: `${base}/good`, headers: { Authorization: "Bearer secret-token" } },
    denied: { url: `${base}/denied` }, broken: { url: `${base}/broken` },
    exa: { command: "npx", args: ["exa-mcp-server"], env: { EXA_API_KEY: "" } },
    off: { command: "npx", args: ["disabled-server"], disabled: true },
  } }));
  const factory = createFactory({ stateDir });
  const handlers = createSurfaceHandlers({ factory, stateDir, home: dir, userHome, daemon: fakeDaemon([]).daemon });
  const result = await handlers.helperMcpsSyncAndProbe({}); assert.ok(result.ok);
  assert.deepEqual(Object.fromEntries(result.helperMcps.filter(s => ["broken", "denied", "exa", "good", "off"].includes(s.name)).map(s => [s.name, s.status])), { broken: "unreachable", denied: "auth_expired", exa: "missing_env", good: "connected", off: "disabled" });
  assert.doesNotMatch(JSON.stringify(result), /secret-token|Authorization|127\.0\.0\.1/);
  const disabled = await handlers.helperMcpsSetEnabled({ name: "good", enabled: false }); assert.ok(disabled.ok);
  assert.equal(disabled.helperMcps.find(s => s.name === "good")?.status, "disabled");
  assert.equal(JSON.parse(readFileSync(join(stateDir, "pi-agent/agent/mcp.json"), "utf8")).mcpServers.good, undefined);
  const enabled = await handlers.helperMcpsSetEnabled({ name: "off", enabled: true }); assert.ok(enabled.ok);
  assert.equal(enabled.helperMcps.find(s => s.name === "off")?.enabled, true);
  const piMcpAfterEnable = JSON.parse(readFileSync(join(stateDir, "pi-agent/agent/mcp.json"), "utf8")).mcpServers;
  assert.ok(piMcpAfterEnable.paseo_helper_codemode);
  assert.equal(piMcpAfterEnable.off, undefined, "wrapped server stays behind paseo_helper_codemode");
  assert.ok(resolvePeerHelperMcpPartitions({ stateDir, userHome, role: "agent", pi: true }).wrapped.off);
  const scoped = await handlers.helperMcpsSetEnabled({ name: "off", targetProviders: ["claude"], vaultSync: true }); assert.ok(scoped.ok);
  assert.deepEqual(scoped.helperMcps.find(s => s.name === "off")?.targetProviders, ["claude"]);
  assert.equal(scoped.helperMcps.find(s => s.name === "off")?.vaultSync, true);
  assert.equal(JSON.parse(readFileSync(join(stateDir, "pi-agent/agent/mcp.json"), "utf8")).mcpServers.off, undefined);
  assert.equal(resolvePeerHelperMcpPartitions({ stateDir, userHome, role: "agent", pi: true }).wrapped.off, undefined);
  assert.ok(resolvePeerHelperMcpPartitions({ stateDir, userHome, role: "agent", provider: "claude" }).wrapped.off);
  const snap = await handlers.snapshot({}); assert.ok(snap.ok);
  assert.deepEqual(snap.view.helperMcps?.find(s => s.name === "off")?.targetProviders, ["claude"]);
  assert.equal(snap.view.helperMcps?.find(s => s.name === "off")?.vaultSync, true);
  assert.equal(snap.view.helperMcps?.find(s => s.name === "denied")?.status, "auth_expired");
  assert.doesNotMatch(JSON.stringify(snap.view.helperMcps), /secret-token/);
});

test('Open Design catalog links offline bundles, detects updates and accepts remote pushes', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const f = makeSurface(t);
  const data = join(f.dir, 'open-design');
  const source = join(data, 'projects', 'owner-design');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'index.html'), '<main data-screen="home">Owner design</main>');
  writeFileSync(join(source, 'screens.html'), '<section data-screen="home" data-title="Home"></section>');
  writeFileSync(join(source, 'styles.css'), ':root { --accent: #214f3d; --space: 16px; }');
  const db = new DatabaseSync(join(data, 'app.sqlite'));
  db.exec('CREATE TABLE projects (id TEXT, name TEXT, skill_id TEXT, design_system_id TEXT, metadata_json TEXT, created_at INTEGER, updated_at INTEGER, custom_instructions TEXT)');
  db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('owner-design', 'Owner screens', 'editorial-monocle', null, '{}', 1, 2, '');
  db.close();
  const previous = process.env.OPEN_DESIGN_DATA_DIR;
  process.env.OPEN_DESIGN_DATA_DIR = data;
  t.after(() => { if (previous === undefined) delete process.env.OPEN_DESIGN_DATA_DIR; else process.env.OPEN_DESIGN_DATA_DIR = previous; });
  const root = join(f.dir, 'product'); mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  const catalog = await f.handlers.openDesignCatalog({});
  assert.ok(catalog.ok, JSON.stringify(catalog));
  assert.equal(catalog.projects.find(p => p.projectId === 'owner-design')?.projectName, 'Owner screens');
  mkdirSync(join(root, 'design')); writeFileSync(join(root, 'design/DESIGN.md'), 'Independent Owner notes');
  writeFileSync(join(root, 'product.ts'), 'Unrelated staged work'); execFileSync('git', ['-C', root, 'add', 'product.ts']);
  const linked = await f.handlers.openDesignSync({ projectRoot: root, projectId: 'owner-design' });
  assert.ok(linked.ok, JSON.stringify(linked));
  assert.equal(linked.link.screenCount, 1);
  for (const path of ['index.html', 'screens.html', 'styles.css', '.od-frames/iphone.html', '.od-frames/android.html', '.od-frames/neutral.html', '.od-frames/layout.css', 'design-manifest.json', 'open-design-link.json']) assert.ok(existsSync(join(root, 'design', path)), path);
  const manifest = JSON.parse(readFileSync(join(root, 'design/design-manifest.json'), 'utf8'));
  assert.equal(manifest.tokens['--accent'], '#214f3d');
  writeFileSync(join(source, 'styles.css'), ':root { --accent: #123456; }');
  const status = await f.handlers.openDesignStatus({ projectRoot: root });
  assert.ok(status.ok); assert.equal(status.updateAvailable, true);
  const synced = await f.handlers.openDesignSync({ projectRoot: root }); assert.ok(synced.ok);
  assert.match(readFileSync(join(root, 'design/styles.css'), 'utf8'), /#123456/);
  assert.equal(readFileSync(join(root, 'design/DESIGN.md'), 'utf8'), 'Independent Owner notes');
  assert.equal(execFileSync('git', ['-C', root, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim(), 'product.ts');
  const allocated = prepareTaskWorktree({ stateDir: f.stateDir, workspace: root, task: 'linked-peer' }); assert.ok(allocated.ok);
  assert.match(readFileSync(join(allocated.path, 'design/styles.css'), 'utf8'), /#123456/);
  const exported = await f.handlers.openDesignExport({ projectId: 'owner-design' }); assert.ok(exported.ok);
  const remote = join(f.dir, 'remote'); mkdirSync(remote); execFileSync('git', ['init', '-q', remote]);
  const pushed = await f.handlers.openDesignSync({ projectRoot: remote, bundle: exported.bundle }); assert.ok(pushed.ok, JSON.stringify(pushed));
  assert.equal(readFileSync(join(remote, 'design/index.html'), 'utf8'), readFileSync(join(source, 'index.html'), 'utf8'));
  const bad = await f.handlers.openDesignSync({ projectRoot: remote, bundle: { ...exported.bundle, files: [{ path: '../escape', contentBase64: 'eA==' }] } });
  assert.equal(bad.ok, false); assert.equal(existsSync(join(remote, 'escape')), false);
  const unlinked = await f.handlers.openDesignUnlink({ projectRoot: root }); assert.ok(unlinked.ok);
  assert.ok(existsSync(join(root, 'design/index.html')), 'unlink preserves versionable design artifacts');
  assert.equal(existsSync(join(root, 'design/open-design-link.json')), false);
  assert.equal(execFileSync('git', ['-C', root, 'ls-tree', 'HEAD', 'design/open-design-link.json'], { encoding: 'utf8' }).trim(), '');
});

test('linked design RPC Studio renders repository artifacts', async t => {
  const f = makeSurface(t); const project = makeProject(t, 'linked-studio');
  mkdirSync(join(project.root, 'design'));
  writeFileSync(join(project.root, 'design/index.html'), '<html><head></head><body>Linked</body></html>');
  writeFileSync(join(project.root, 'design/screens.html'), '<html><head></head><body>Flow</body></html>');
  writeFileSync(join(project.root, 'design/design-manifest.json'), JSON.stringify({ screens: [{ id: 'home', title: 'Home', surface: 'mobile' }], tokens: { '--accent': '#123456' } }));
  writeFileSync(join(project.root, 'design/open-design-link.json'), JSON.stringify({ projectId: 'owner', projectName: 'Owner flow', sourceUpdatedAt: 1, syncedAt: '2026-11-02', screenCount: 1, digest: 'owner-digest', files: [] }));
  const result = await f.handlers.openDesignPreview({ projectRoot: project.root }); assert.ok(result.ok, JSON.stringify(result));
  assert.ok(result.bundle);
  assert.equal(result.bundle.model.screens[0].id, 'home');
  assert.ok(result.bundle.files['mockups/screens.html']); assert.match(result.bundle.studioHtml, /Flow Board/);
  // ADR 0056 & ADR 0101: the linked bundle preview is read-only (`canMutate: false`), and the legacy Scrum decision relay is gone.
  assert.equal('activeGateId' in result.bundle, false);
  assert.equal(result.bundle.model.canMutate, false);
  assert.doesNotMatch(result.bundle.studioHtml, /data-decision|api\/decision|factory:studio-decision|factory:studio-result|X-Scrum-Preview-Token|Waive Gate|Review &amp; Decision/);
});

test('linked designs sync before Lead mail', async t => {
  const f = makeSurface(t), p = makeProject(t, 'design-aware');
  const source = join(f.dir, 'data/projects/owner'); mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'index.html'), '<html><head></head><body>Original</body></html>');
  const previous = process.env.OPEN_DESIGN_DATA_DIR; process.env.OPEN_DESIGN_DATA_DIR = join(f.dir, 'data');
  t.after(() => { if (previous === undefined) delete process.env.OPEN_DESIGN_DATA_DIR; else process.env.OPEN_DESIGN_DATA_DIR = previous; });
  const linked = await f.handlers.openDesignSync({ projectRoot: p.root, projectId: 'owner' }); assert.ok(linked.ok, JSON.stringify(linked));
  writeFileSync(join(source, 'index.html'), '<html><head></head><body>Latest Owner design</body></html>');
  let dispatched = false;
  const handlers = createSurfaceHandlers({ factory: f.factory, stateDir: f.stateDir, home: f.home, daemon: f.fake.daemon, leadDispatch: async request => {
    assert.match(readFileSync(join(p.root, 'design/index.html'), 'utf8'), /Latest Owner design/); dispatched = true;
    return { id: request.id, ok: true, summary: 'queued' };
  } });
  assert.ok((await handlers.leadDispatch({ projectRoot: p.root, message: 'Build the linked screens' })).ok); assert.ok(dispatched);
  writeFileSync(join(source, 'index.html'), '<html><head></head><body>Owner revision two</body></html>');
  const revised = await handlers.openDesignSync({ projectRoot: p.root }); assert.ok(revised.ok, JSON.stringify(revised));
  assert.match(readFileSync(join(p.root, 'design/index.html'), 'utf8'), /Owner revision two/);
});

test('remote dispatch waits for a fresh client source acknowledgement before queuing mail', async t => {
  const f = makeSurface(t), remote = makeProject(t, 'remote-source');
  const source = join(f.dir, 'data/projects/client'); mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'index.html'), '<html><head></head><body>Before edit</body></html>');
  const previous = process.env.OPEN_DESIGN_DATA_DIR; process.env.OPEN_DESIGN_DATA_DIR = join(f.dir, 'data');
  t.after(() => { if (previous === undefined) delete process.env.OPEN_DESIGN_DATA_DIR; else process.env.OPEN_DESIGN_DATA_DIR = previous; });
  const exported = await f.handlers.openDesignExport({ projectId: 'client' }); assert.ok(exported.ok);
  assert.ok((await f.handlers.openDesignSync({ projectRoot: remote.root, bundle: exported.bundle })).ok);
  let queued = false;
  const handlers = createSurfaceHandlers({ factory: f.factory, stateDir: f.stateDir, home: f.home, daemon: f.fake.daemon, leadDispatch: async request => { queued = true; assert.match(readFileSync(join(remote.root, 'design/index.html'), 'utf8'), /After edit/); return { id: request.id, ok: true, summary: 'queued' }; } });
  writeFileSync(join(source, 'index.html'), '<html><head></head><body>After edit</body></html>');
  const dispatch = handlers.leadDispatch({ projectRoot: remote.root, message: 'Build now' });
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(queued, false);
  const status = await handlers.openDesignStatus({ projectRoot: remote.root }); assert.ok(status.ok); assert.ok(status.syncRequestId);
  const latest = await handlers.openDesignExport({ projectId: 'client' }); assert.ok(latest.ok);
  assert.ok((await handlers.openDesignSync({ projectRoot: remote.root, bundle: latest.bundle, syncRequestId: status.syncRequestId })).ok);
  assert.ok((await dispatch).ok); assert.equal(queued, true);
});

test('design checkpoint retries retain managed deletions after a repository hook failure', async t => {
  const f = makeSurface(t), project = makeProject(t, 'checkpoint-retry');
  const data = join(f.dir, 'source'), source = join(data, 'projects/owner'); mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'index.html'), '<html><head></head><body>Owner</body></html>'); writeFileSync(join(source, 'old.js'), 'old');
  const previous = process.env.OPEN_DESIGN_DATA_DIR; process.env.OPEN_DESIGN_DATA_DIR = data;
  t.after(() => { if (previous === undefined) delete process.env.OPEN_DESIGN_DATA_DIR; else process.env.OPEN_DESIGN_DATA_DIR = previous; });
  assert.ok((await f.handlers.openDesignSync({ projectRoot: project.root, projectId: 'owner' })).ok);
  const hook = join(project.root, '.git/hooks/pre-commit'); writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  rmSync(join(source, 'old.js'));
  const failed = await f.handlers.openDesignSync({ projectRoot: project.root }); assert.equal(failed.ok, false);
  rmSync(hook);
  const retry = await f.handlers.openDesignSync({ projectRoot: project.root }); assert.ok(retry.ok, JSON.stringify(retry));
  assert.equal(execFileSync('git', ['-C', project.root, 'ls-tree', 'HEAD', 'design/old.js'], { encoding: 'utf8' }).trim(), '');
  assert.equal(execFileSync('git', ['-C', project.root, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim(), '');
});

test('Skill Hub RPC imports host skills and persists explicit Project pack overrides', async (t) => {
  const userHome = makeTempDir(); disposeDir(t, userHome);
  const stateDir = makeTempDir(); disposeDir(t, stateDir);
  const repo = makeTempDir(); disposeDir(t, repo);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } })); gitCommitAll(repo);
  const project = resolveProject(repo); assert.ok(project.ok); if (!project.ok) return;
  const { ensureProjectRegistered } = await import('../plugin/server/core/project.ts');
  const { readProjectSettings } = await import('../plugin/server/core/project-settings.ts');
  ensureProjectRegistered(stateDir, project);
  mkdirSync(join(userHome, '.zcode/skills/asc-iap'), { recursive: true });
  writeFileSync(join(userHome, '.zcode/skills/asc-iap/SKILL.md'), '# ASC IAP');
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({ factory, stateDir, home: join(userHome, '.paseo'), userHome, daemon: fakeDaemon([]).daemon, listPlugins: async () => ({ ok: true, plugins: [] }) });
  const before = await handlers.snapshot({ projectRoot: repo }); assert.ok(before.ok); if (!before.ok) return;
  assert.ok(before.view.skillHub?.hostCatalog.some(e => e.id === 'zcode:asc-iap'));
  assert.equal(before.view.skillHub?.projectPacks.find(p => p.id === 'expo')?.enabled, true);
  assert.ok((await handlers.skillsImport({ id: 'zcode:asc-iap' })).ok);
  assert.equal(readFileSync(join(userHome, '.agents/skills/asc-iap/SKILL.md'), 'utf8'), '# ASC IAP');
  assert.ok((await handlers.skillsTogglePack({ projectRoot: repo, pack: 'expo', enabled: false })).ok);
  assert.deepEqual(readProjectSettings(stateDir, project.slug).skillPacks, []);
  factory.setContract({ task: 'qa-iap', workspace: repo, gate: 'true', skills: ['asc-iap'] });
  const after = await handlers.snapshot({ projectRoot: repo }); assert.ok(after.ok); if (!after.ok) return;
  assert.equal(after.view.skillHub?.totalInstalled, 1);
  assert.equal(after.view.skillHub?.hostCatalog.find(e => e.id === 'zcode:asc-iap')?.status, 'linked');
  assert.equal(after.view.skillHub?.projectPacks.find(p => p.id === 'expo')?.enabled, false);
  assert.deepEqual(after.view.skillHub?.roleMatrix.map(r => r.role), ['supervisor', 'lead', 'peer']);
  assert.ok(!after.view.skillHub?.roleMatrix.find(r => r.role === 'peer')?.skills.includes('asc-iap'));
  assert.ok(!after.view.skillHub?.installedSkills.find(s => s.name === 'asc-iap')?.roles.includes('peer')); // Contract skills are scoped to an active Task, not the Project inventory.
});

// ---- Seam 1 (v0.0.89, ADR 0045 §1): the Per-Project Factory registry behind the surface RPCs ----

import { createFactoryRegistry } from "../plugin/server/projects.ts";
import type { FactoryRegistry } from "../plugin/server/projects.ts";
import { readdirSync, statSync } from "node:fs";

/**
 * Two registered Projects behind one surface (spec §Testing Decisions
 * Seam 1): the registry-wired production shape — `createSurfaceHandlers`
 * receives the Per-Project Factory registry alongside the root fallback
 * Factory, and both Projects contract the SAME Task id (`T-01`).
 */
function makeTwinSurface(t: TestContext): {
  dir: string;
  home: string;
  stateDir: string;
  rootA: string;
  rootB: string;
  slugA: string;
  slugB: string;
  registry: FactoryRegistry;
  handlers: ReturnType<typeof createSurfaceHandlers>;
  fake: ReturnType<typeof fakeDaemon>;
} {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const rootA = join(dir, "project-a");
  const rootB = join(dir, "project-b");
  for (const root of [rootA, rootB]) {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "README.md"), "x\n");
    gitCommitAll(root);
  }
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const resolvedA = resolveProject(rootA);
  const resolvedB = resolveProject(rootB);
  assert.ok(resolvedA.ok && resolvedB.ok);
  writeProjectRegistration(stateDir, resolvedA.slug, { root: resolvedA.root });
  writeProjectRegistration(stateDir, resolvedB.slug, { root: resolvedB.root });
  const registry = createFactoryRegistry({ stateDir });
  t.after(() => registry.stop());
  const fake = fakeDaemon([]);
  const handlers = createSurfaceHandlers({
    factory: registry.root,
    registry,
    stateDir,
    home,
    daemon: fake.daemon,
    stopAgent: async () => ({ ok: true }),
    cleanupDaemonWorkspaces: async () => ({ ok: true, removedWorkspaceIds: [], removedProjectIds: [] }),
  });
  return { dir, home, stateDir, rootA, rootB, slugA: resolvedA.slug, slugB: resolvedB.slug, registry, handlers, fake };
}

/** Both Projects' green T-01 loops, driven through the routed spool entrance. */
async function contractGreenT01(setup: ReturnType<typeof makeTwinSurface>, root: string, slug: string): Promise<void> {
  const reply = await handleSpoolRequest(setup.registry.root, { id: `c-${slug}`, kind: "contract", task: "T-01", workspace: root, gate: "true", artifact: "README.md", submitter: "owner" }, {}, setup.registry);
  assert.ok(reply.ok, `contract in ${slug} must land: ${reply.ok ? "" : reply.message}`);
  // The Peer's Correlation binding (issued at spawn time in production) routes
  // the claim — the shared Task id alone would be ambiguous across Projects.
  new CorrelationRegistry(setup.stateDir).issue({ role: "agent", projectSlug: slug, projectRoot: root, task: "T-01", agentId: `peer-${slug}` });
  writeFileSync(join(root, "work.txt"), `${slug}\n`);
  const sha = gitCommitAll(root, `work-${slug}`);
  const claim = await handleSpoolRequest(setup.registry.root, { id: `cl-${slug}`, kind: "claim", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" }, task: "T-01", sha, agent: `peer-${slug}` }, {}, setup.registry);
  assert.ok(claim.ok && claim.verdict === "green", `the claim in ${slug} ends green: ${claim.ok ? "" : claim.message}`);
}

/** A recursive content fingerprint — the untouched-Project proof's observable. */
function treeFingerprint(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (path: string, prefix: string): void => {
    for (const entry of readdirSync(path).sort()) {
      const child = join(path, entry);
      const rel = prefix === "" ? entry : `${prefix}/${entry}`;
      if (statSync(child).isDirectory()) walk(child, rel);
      else out.set(rel, createHash("sha256").update(readFileSync(child)).digest("hex"));
    }
  };
  walk(root, "");
  return out;
}

test("Seam 1: a scoped snapshot counts tasks strictly from factoryForProject; the unscoped view carries no all-projects fold (ADR 0056)", async (t) => {
  const setup = makeTwinSurface(t);
  const { stateDir, rootA, rootB, slugA, slugB, registry, handlers } = setup;
  await contractGreenT01(setup, rootA, slugA);
  await contractGreenT01(setup, rootB, slugB);

  // The scoped snapshot (projectRoot → the workspace's Project): the counts
  // come from THAT Project's Factory alone.
  const scoped = await handlers.snapshot({ projectRoot: rootA });
  assert.ok(scoped.ok, scoped.ok ? "" : scoped.error);
  assert.equal(scoped.view.kpis.running + scoped.view.kpis.readyToAccept + scoped.view.kpis.accepted, 1, "only the selected Project's T-01 counts");
  assert.equal(scoped.view.project?.slug, slugA);
  for (const gone of ["tasks", "ledger", "retro", "projects"]) assert.equal(gone in scoped.view, false, `view.${gone} is gone`);

  // The unscoped view no longer aggregates across Projects: no events, no counts.
  const unscoped = await handlers.snapshot({});
  assert.ok(unscoped.ok, unscoped.ok ? "" : unscoped.error);
  assert.equal(unscoped.view.project, null);
  assert.equal(unscoped.view.kpis.running + unscoped.view.kpis.readyToAccept + unscoped.view.kpis.accepted, 0, "no all-projects fold");
  void slugB;

  // The strict source law: nothing was read from or written to the root ledger.
  assert.ok(!existsSync(join(stateDir, "ledger.jsonl")), "the root fallback Factory never wrote a ledger");
  assert.equal(registry.root.ledger.events.length, 0);
});

test("Seam 1: project reset on project-a leaves project-b's ledger and artifacts completely untouched", async (t) => {
  const setup = makeTwinSurface(t);
  const { stateDir, rootA, rootB, slugA, slugB, handlers } = setup;
  await contractGreenT01(setup, rootA, slugA);
  await contractGreenT01(setup, rootB, slugB);
  const projectBDir = join(stateDir, "projects", slugB);
  const before = treeFingerprint(projectBDir);
  assert.ok(before.size > 0, "project-b holds its ledger and artifacts before the reset");
  assert.ok([...before.keys()].includes("ledger.jsonl"));
  assert.ok([...before.keys()].some((name) => name.startsWith("report-T-01-")));

  // keepSeats: true keeps the act inside Factory state — no git reset of the
  // checkout, no seat retirement; exactly the blast-radius seam under test.
  const reset = await handlers.projectReset({ project: slugA, keepSeats: true });
  assert.ok(reset.ok, reset.ok ? "" : reset.error);

  assert.deepEqual(
    treeFingerprint(projectBDir),
    before,
    "project-b's whole state directory is byte-for-byte untouched by project-a's reset",
  );
  // project-a's own state is gone: its ledger and artifacts purged.
  const projectADir = join(stateDir, "projects", slugA);
  assert.ok(!existsSync(join(projectADir, "ledger.jsonl")) || readFileSync(join(projectADir, "ledger.jsonl"), "utf8").trim() === "", "project-a's ledger is purged");
  assert.ok(!existsSync(join(projectADir, "report-T-01-1.md")), "project-a's report is purged");
  // project-b keeps serving: a fresh contract lands in its own ledger.
  const again = await handleSpoolRequest(setup.registry.root, { id: "c-b2", kind: "contract", task: "T-02", workspace: rootB, gate: "true", artifact: "README.md", submitter: "owner" }, {}, setup.registry);
  assert.ok(again.ok);
});

test("Seam 1: project delete on a missingRoot Project evicts its Factory and leaves project-b untouched", async (t) => {
  const setup = makeTwinSurface(t);
  const { stateDir, rootA, rootB, slugA, slugB, registry, handlers } = setup;
  await contractGreenT01(setup, rootA, slugA);
  await contractGreenT01(setup, rootB, slugB);
  const evicted = registry.factoryForProject(slugA);
  const projectBDir = join(stateDir, "projects", slugB);
  const before = treeFingerprint(projectBDir);

  // The missingRoot shape (v0.0.35, ADR 0024): project-a's checkout is gone
  // from disk, but its registration — and its isolated state directory — remain.
  rmSync(rootA, { recursive: true, force: true });

  const deleted = await handlers.projectDelete({ project: slugA });
  assert.ok(deleted.ok, deleted.ok ? "" : deleted.error);
  assert.ok(!existsSync(join(stateDir, "projects", slugA)), "the deleted Project's state directory is removed");
  assert.deepEqual(treeFingerprint(projectBDir), before, "project-b's state directory is byte-for-byte untouched by project-a's delete");
  // The cached Factory instance was evicted with the directory: the next
  // factoryForProject for that slug opens fresh state, never the stale ledger.
  assert.ok(registry.factoryForProject(slugA) !== evicted, "the evicted Factory is not reused");
  // project-b keeps serving through its own untouched Factory.
  assert.ok(registry.factoryForProject(slugB).contractFor("T-01") !== undefined, "project-b's contract survives the neighbor's delete");
});

// ---- the Project panel view-model (v0.6.0 W5, ADR 0056) ---------------------------------------
//
// The server computes the panel; the client only renders it. Every test below
// drives `factory.snapshot` and asserts on `view.panel` — the one door the
// Owner's surface reads.

/** Seeds the host skill pack so the prerequisite probe is satisfied — a Needs-you item must come from the case under test, never from a bare fixture home. */
function seedCorePack(userHome: string): void {
  for (const name of CORE_FACTORY_SKILLS) {
    mkdirSync(join(userHome, ".agents", "skills", name), { recursive: true });
    writeFileSync(join(userHome, ".agents", "skills", name, "SKILL.md"), `# ${name}\n`);
  }
}

/** A surface whose host prerequisites are complete, over a registered Project with the given live agents. */
function makePanelSurface(t: TestContext, agentsFor: (project: { root: string; slug: string }) => FakeAgent[] = () => [], name = "panel-proj") {
  const project = makeProject(t, name);
  const agents: FakeAgent[] = [];
  const surface = makeSurface(t, agents);
  seedCorePack(surface.home);
  writeProjectRegistration(surface.stateDir, project.slug, { root: project.root, name });
  agents.push(...agentsFor(project));
  return { ...surface, project };
}

const seatLabels = (project: { slug: string }, seat: "supervisor" | "lead") => ({ seat, project: project.slug });

test("panel: a git folder no Project owns is not a Project — the flag is false, onboarding readiness rides, and nothing is registered or initialised", async (t) => {
  const project = makeProject(t, "unregistered");
  const { handlers, stateDir } = makeSurface(t);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  const panel = snap.view.panel;
  assert.equal(panel.isProject, false);
  assert.equal(panel.summary, "Not a Factory Project yet");
  assert.deepEqual(panel.needsYou, [], "no Needs-you list before a Project exists");
  assert.equal(panel.seats, null);
  assert.equal(panel.openDesign, null);
  assert.deepEqual(panel.onboarding, { folder: project.root, gitRepo: true, hasCommits: true, existingLead: false });
  assert.equal(readProjectRegistration(stateDir, project.slug), undefined, "a read never registers a Project");
});

test("panel: a plain folder reports no Git repository and the read never initialises Git; an unborn repository reports no commits", async (t) => {
  const plain = makeTempDir();
  disposeDir(t, plain);
  const { handlers } = makeSurface(t);
  const snap = await handlers.snapshot({ projectRoot: plain });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.project, null, "a folder Git cannot answer for scopes no Project");
  assert.equal(snap.view.panel.isProject, false);
  assert.deepEqual(snap.view.panel.onboarding, { folder: plain, gitRepo: false, hasCommits: false, existingLead: false });
  assert.equal(existsSync(join(plain, ".git")), false, "snapshot must not initialise Git — onboarding offers it");

  const unborn = makeTempDir();
  disposeDir(t, unborn);
  execFileSync("git", ["init", "-q"], { cwd: unborn });
  const second = await handlers.snapshot({ projectRoot: unborn });
  assert.ok(second.ok, second.ok ? "" : second.error);
  assert.deepEqual(second.view.panel.onboarding, { folder: unborn, gitRepo: true, hasCommits: false, existingLead: false });
});

test("panel: a workspace with a live Lead but no Project registration reports existingLead so onboarding can refuse a second chain", async (t) => {
  const project = makeProject(t, "live-lead-unregistered");
  const { handlers } = makeSurface(t, [{ id: "agent-lead-x", labels: seatLabels(project, "lead"), cwd: project.root }]);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.panel.onboarding?.existingLead, true);
});

test("panel: the summary reads like plain language — Lead state, live Peers, and what needs the Owner", async (t) => {
  const { handlers, factory, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), status: "running", cwd: p.root },
    { id: "agent-peer-1", status: "running", cwd: join(p.root, "wt-1") },
    { id: "agent-peer-2", status: "running", cwd: join(p.root, "wt-2") },
  ]);
  factory.ledger.append({ event: "contract_set", task: "T-01", workspace: join(project.root, "wt-1"), gate: "true", artifact: "a" });
  factory.ledger.append({ event: "claim_reported", task: "T-01", attempt: 1, sha: "s", agent: "agent-peer-1" });
  factory.ledger.append({ event: "contract_set", task: "T-02", workspace: join(project.root, "wt-2"), gate: "true", artifact: "b" });
  factory.ledger.append({ event: "claim_reported", task: "T-02", attempt: 1, sha: "s", agent: "agent-peer-2" });
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.panel.isProject, true);
  assert.equal(snap.view.panel.name, basename(project.root), "the Project is named by its folder, never by slug or id");
  assert.equal(snap.view.panel.summary, "Lead working · 2 Peers · nothing needs you");
});

// ---- Needs you ------------------------------------------------------------------------------

/** Seeds a Task red through `attempts` consecutive gate verdicts. */
function seedRedTask(factory: ReturnType<typeof createFactory>, task: string, workspace: string, attempts: number): void {
  factory.ledger.append({ event: "contract_set", task, workspace, gate: "true", artifact: "a" });
  for (let n = 1; n <= attempts; n += 1) {
    factory.ledger.append({ event: "claim_reported", task, attempt: n, sha: `s${n}` });
    factory.ledger.append({ event: "gate_finished", task, attempt: n, exit: 1, verdict: "red", note: `gate failed #${n}` });
    factory.ledger.append({ event: "report_written", task, attempt: n, path: "/r" });
  }
}

test("panel: a healthy Project has an empty Needs-you list and says nothing needs the Owner", async (t) => {
  const { handlers, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root },
  ]);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.needsYou, []);
  assert.equal(snap.view.panel.summary, "Lead idle · nothing needs you");
});

test("panel: a needs-human Task is a Needs-you item with its plain-language reason and one action — Open the Supervisor", async (t) => {
  const { handlers, factory, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root },
  ]);
  factory.ledger.append({ event: "contract_set", task: "T-08", workspace: join(project.root, "wt"), gate: "true", artifact: "a" });
  factory.ledger.append({ event: "repoke_dispatched", task: "T-08", agent: "ag" });
  factory.ledger.append({ event: "needs_human", task: "T-08", reason: "silent-after-repoke", evidence: { denial: 2, repoke: 1 } });
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.needsYou, [
    {
      key: "needs-human:T-08",
      kind: "needs-human",
      title: "T-08 needs your decision",
      detail: "The Peer stayed silent after a re-poke.",
      action: { kind: "open-agent", agentId: "agent-sup", label: "Open Supervisor" },
    },
  ]);
  assert.equal(snap.view.panel.summary, "Lead idle · 1 needs you");
});

test("panel: a Task still red after the last allowed Attempt needs the Owner; a red Task with Attempts left does not", async (t) => {
  const { handlers, factory, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root },
  ]);
  seedRedTask(factory, "T-CEIL", join(project.root, "wt-a"), 3);
  seedRedTask(factory, "T-ROOM", join(project.root, "wt-b"), 2);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.needsYou.map((item) => item.key), ["attempt-ceiling:T-CEIL"]);
  const [item] = snap.view.panel.needsYou;
  assert.equal(item!.title, "T-CEIL stayed red after 3 attempts");
  assert.equal(item!.detail, "gate failed #3");
});

test("panel: an errored seat and a seat stuck on a permission prompt each need the Owner — and open that seat's conversation", async (t) => {
  const { handlers, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), status: "error", lastError: "provider quota exhausted", cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), status: "running", requiresAttention: true, attentionReason: "permission", cwd: p.root },
  ]);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.needsYou, [
    { key: "seat-stuck:supervisor", kind: "seat-stuck", title: "Supervisor errored", detail: "provider quota exhausted", action: { kind: "open-agent", agentId: "agent-sup", label: "Open Supervisor" } },
    { key: "seat-stuck:lead", kind: "seat-stuck", title: "Lead is waiting on a permission prompt", detail: null, action: { kind: "open-agent", agentId: "agent-lead", label: "Open Lead" } },
  ]);
});

test("panel: a Lead handoff past its extraction window is a stuck-handoff item; a fresh handoff is not", async (t) => {
  const { handlers, stateDir, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), status: "running", cwd: p.root },
  ]);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "agent-lead", rotationState: "handing_over", handoffRequestedAt: new Date().toISOString() });
  const fresh = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(fresh.ok, fresh.ok ? "" : fresh.error);
  assert.deepEqual(fresh.view.panel.needsYou, [], "a handoff inside its window is working, not stuck");

  writeProjectRegistration(stateDir, project.slug, { root: project.root, handoffRequestedAt: "2026-01-01T00:00:00.000Z" });
  const stale = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(stale.ok, stale.ok ? "" : stale.error);
  assert.deepEqual(stale.view.panel.needsYou.map((item) => item.kind), ["handoff-stuck"]);
  assert.deepEqual(stale.view.panel.needsYou[0]!.action, { kind: "open-agent", agentId: "agent-lead", label: "Open Lead" });
});

test("panel: a handoff whose outgoing Lead vanished is stuck at once, and points at the Supervisor", async (t) => {
  const { handlers, stateDir, project } = makePanelSurface(t, (p) => [{ id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root }]);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, rotationState: "handing_over", handoffRequestedAt: new Date().toISOString() });
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.needsYou.map((item) => item.kind), ["handoff-stuck"]);
  assert.deepEqual(snap.view.panel.needsYou[0]!.action, { kind: "open-agent", agentId: "agent-sup", label: "Open Supervisor" });
});

test("panel: with no Supervisor and no Lead live, every Needs-you item still carries one action — Start Supervisor", async (t) => {
  const { handlers, factory, stateDir, project } = makePanelSurface(t);
  factory.ledger.append({ event: "contract_set", task: "T-08", workspace: join(project.root, "wt"), gate: "true", artifact: "a" });
  factory.ledger.append({ event: "repoke_dispatched", task: "T-08", agent: "ag" });
  factory.ledger.append({ event: "needs_human", task: "T-08", reason: "silent-after-repoke", evidence: { denial: 2, repoke: 1 } });
  seedRedTask(factory, "T-CEIL", join(project.root, "wt-c"), 3);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, rotationState: "handing_over", handoffRequestedAt: new Date().toISOString() });
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.needsYou.map((item) => item.kind), ["needs-human", "attempt-ceiling", "handoff-stuck"]);
  for (const item of snap.view.panel.needsYou) assert.deepEqual(item.action, { kind: "start-supervisor", label: "Start Supervisor" }, item.kind);
});

test("panel: missing prerequisite tools are a Needs-you item whose action installs them", async (t) => {
  const project = makeProject(t, "prereq");
  const { handlers, stateDir } = makeSurface(t); // no skill pack seeded
  writeProjectRegistration(stateDir, project.slug, { root: project.root });
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.needsYou.map((item) => item.kind), ["prerequisites"]);
  const [item] = snap.view.panel.needsYou;
  assert.deepEqual(item!.action, { kind: "install-prerequisites", label: "Install" });
  assert.match(item!.detail ?? "", /\S/, "the missing tools are named");
});

test("panel: Peer challenge signals queued to the Lead mailbox never reach Needs you", async (t) => {
  const { handlers, stateDir, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root },
  ]);
  const mailbox = join(stateDir, "projects", project.slug, "mailbox.jsonl");
  enqueueLeadMail(mailbox, { from: "peer", kind: "peer_challenge", task: "T-03", text: "REOPEN_REQUEST (API): the Brief's premise does not hold." });
  enqueueLeadMail(mailbox, { from: "peer", kind: "peer_challenge", task: "T-04", text: "DEPENDENCY_REQUEST: an unowned prerequisite." });
  enqueueLeadMail(mailbox, { from: "peer", kind: "peer_challenge", task: "T-05", text: "BLOCKED: external blocker." });
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.needsYou, [], "challenges are the Lead's to rule on, not the Owner's");
  assert.equal(snap.view.panel.summary, "Lead idle · nothing needs you");
});

test("panel: Lead reports held with no live Supervisor raise the no-supervisor item with the waiting count — Start Supervisor is the one action (02, ADR 0057 §5)", async (t) => {
  const { handlers, stateDir, project } = makePanelSurface(t, (p) => [
    { id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root },
  ]);
  const mailbox = join(stateDir, "projects", project.slug, "mailbox.jsonl");
  enqueueLeadMail(mailbox, { to: "supervisor", from: "lead", kind: "report", text: "Wave 1 complete" });
  enqueueLeadMail(mailbox, { to: "supervisor", from: "lead", kind: "report", text: "Wave 2 complete" });
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  const item = snap.view.panel.needsYou.find((entry) => entry.kind === "no-supervisor");
  assert.ok(item !== undefined, "held reports with no Supervisor are Owner-actionable");
  assert.equal(item.title, "No Supervisor · 2 reports waiting");
  assert.deepEqual(item.action, { kind: "start-supervisor", label: "Start Supervisor" });

  // One report alone reads singular; with a live Supervisor the item never appears.
  const single = makePanelSurface(t, (p) => [{ id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root }], "no-supervisor-one");
  enqueueLeadMail(join(single.stateDir, "projects", single.project.slug, "mailbox.jsonl"), { to: "supervisor", from: "lead", kind: "report", text: "Wave 1 complete" });
  const singleSnap = await single.handlers.snapshot({ projectRoot: single.project.root });
  assert.ok(singleSnap.ok, singleSnap.ok ? "" : singleSnap.error);
  assert.equal(singleSnap.view.panel.needsYou.find((entry) => entry.kind === "no-supervisor")?.title, "No Supervisor · 1 report waiting");

  const seated = makePanelSurface(t, (p) => [{ id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root }], "no-supervisor-live");
  enqueueLeadMail(join(seated.stateDir, "projects", seated.project.slug, "mailbox.jsonl"), { to: "supervisor", from: "lead", kind: "report", text: "Wave 1 complete" });
  const seatedSnap = await seated.handlers.snapshot({ projectRoot: seated.project.root });
  assert.ok(seatedSnap.ok, seatedSnap.ok ? "" : seatedSnap.error);
  assert.equal(seatedSnap.view.panel.needsYou.find((entry) => entry.kind === "no-supervisor"), undefined, "a live Supervisor receives the reports — no item");
});

test("panel: with a live Supervisor the seats view names every Supervisor candidate chat in the Project's workspace — the adopt action's rows; with no live Supervisor the list is empty (03, ADR 0057 §5)", async (t) => {
  // A live bound Supervisor plus a picker chat started on the factory-supervisor provider.
  const { handlers, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root },
    { id: "agent-candidate", title: "Chat about release", provider: "factory-supervisor", cwd: p.root },
    { id: "agent-peer", labels: { seat: "agent", project: p.slug, task: "T-01" }, provider: "pi/zcode/glm-5.3", cwd: p.root },
    { id: "agent-stranger", title: "Chat elsewhere", provider: "factory-supervisor", cwd: "/tmp" },
  ], "adopt-rows");
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.ok(snap.view.panel.seats !== null, "the seats view exists");
  const candidates = snap.view.panel.seats.supervisorCandidates;
  assert.deepEqual(
    candidates.map((row) => row.agentId),
    ["agent-candidate"],
    "only the Project-workspace candidate chat is a candidate row — the bound seats, task Peers, and strangers never are",
  );
  assert.equal(candidates[0]?.title, "Chat about release");
  assert.deepEqual(candidates[0]?.allowedActions, ["adopt"]);

  // Without a live Supervisor the auto-bind door owns recovery — no candidate rows.
  const bare = makePanelSurface(t, (p) => [
    { id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root },
    { id: "agent-candidate", provider: "factory-supervisor", cwd: p.root },
  ], "adopt-bare");
  const bareSnap = await bare.handlers.snapshot({ projectRoot: bare.project.root });
  assert.ok(bareSnap.ok, bareSnap.ok ? "" : bareSnap.error);
  assert.deepEqual(bareSnap.view.panel.seats?.supervisorCandidates ?? [], [], "no live Supervisor — the next candidate binds itself, no adopt rows");

  // Catalog-normalized Antigravity lane: legacy antigravity/gemini-4-argon-high matches picker chat on gemini-4-argon.
  const agyCandidates = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root },
    { id: "agent-agy-picker", title: "Antigravity chat", provider: "antigravity", model: "gemini-4-argon", cwd: p.root },
  ], "adopt-agy-normalized");
  writeLanes(agyCandidates.stateDir, { supervisor: "antigravity/gemini-4-argon-high" });
  agyCandidates.fake.daemon.providers = {
    listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }),
    listModels: async () => ({
      models: [{ id: "gemini-4-argon", label: "Gemini 4 Argon", thinkingOptions: [{ id: "low" }, { id: "high" }] }],
    }),
  };
  const agySnap = await agyCandidates.handlers.snapshot({ projectRoot: agyCandidates.project.root });
  assert.ok(agySnap.ok, agySnap.ok ? "" : agySnap.error);
  assert.deepEqual(
    agySnap.view.panel.seats?.supervisorCandidates.map((row) => row.agentId),
    ["agent-agy-picker"],
  );
});

test("panel: Needs you lists every kind in the ADR order — needs-human, ceiling, seat, handoff, prerequisites, Open Design", async (t) => {
  const project = makeProject(t, "ordered");
  const agents: FakeAgent[] = [
    { id: "agent-sup", labels: seatLabels(project, "supervisor"), status: "error", cwd: project.root },
    { id: "agent-lead", labels: seatLabels(project, "lead"), status: "running", cwd: project.root },
  ];
  const { handlers, factory, stateDir } = makeSurface(t, agents); // no skill pack seeded
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "agent-lead", rotationState: "handing_over", handoffRequestedAt: "2026-01-01T00:00:00.000Z" });
  writeProjectSettings(stateDir, project.slug, { schemaVersion: 1, revision: 1, openDesignLink: { projectId: "od-1", projectName: "Mobile Redesign", sourceUpdatedAt: 1, syncedAt: "2026-10-01T00:00:00.000Z", digest: "d", screenCount: 3, files: ["index.html"] } });
  factory.ledger.append({ event: "contract_set", task: "T-HUM", workspace: join(project.root, "wt-h"), gate: "true", artifact: "a" });
  factory.ledger.append({ event: "repoke_dispatched", task: "T-HUM", agent: "ag" });
  factory.ledger.append({ event: "needs_human", task: "T-HUM", reason: "denied-again", evidence: { denial: 2, repoke: 1 } });
  seedRedTask(factory, "T-CEIL", join(project.root, "wt-c"), 3);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(
    snap.view.panel.needsYou.map((item) => item.kind),
    ["needs-human", "attempt-ceiling", "seat-stuck", "handoff-stuck", "prerequisites", "open-design-broken"],
  );
  assert.equal(snap.view.panel.summary, "Lead handing over · 6 need you");
});

// ---- Seats ----------------------------------------------------------------------------------

test("panel: seat rows carry plain-language status and model, draw no colour for healthy seats, and tint only waiting and error", async (t) => {
  const { handlers, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), status: "idle", provider: "claude", model: "opus-4-8", cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), status: "running", provider: "pi/zai/glm-5.3", model: "glm-5.3", thinkingOptionId: "high", cwd: p.root },
  ]);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  const seats = snap.view.panel.seats!;
  assert.deepEqual(
    { vacant: seats.supervisor.vacant, agentId: seats.supervisor.agentId, statusLabel: seats.supervisor.statusLabel, tone: seats.supervisor.tone, model: seats.supervisor.model },
    { vacant: false, agentId: "agent-sup", statusLabel: "idle", tone: "normal", model: "opus-4-8" },
  );
  assert.deepEqual(
    { vacant: seats.lead.vacant, agentId: seats.lead.agentId, statusLabel: seats.lead.statusLabel, tone: seats.lead.tone, model: seats.lead.model },
    { vacant: false, agentId: "agent-lead", statusLabel: "working", tone: "normal", model: "glm-5.3 · high" },
  );
  assert.equal(seats.supervisor.context!.label, "context unknown", "the Supervisor carries its own context bar");
  assert.equal(seats.supervisor.handoff, null, "only the Lead carries a handoff state");
});

test("panel: a waiting seat is amber and an errored seat is red", async (t) => {
  const { handlers, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), status: "running", attentionReason: "permission", requiresAttention: true, cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), status: "error", lastError: "adapter crashed", cwd: p.root },
  ]);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  const seats = snap.view.panel.seats!;
  assert.deepEqual({ label: seats.supervisor.statusLabel, tone: seats.supervisor.tone }, { label: "waiting for permission", tone: "waiting" });
  assert.deepEqual({ label: seats.lead.statusLabel, tone: seats.lead.tone, hint: seats.lead.hint }, { label: "error", tone: "error", hint: "adapter crashed" });
});

test("panel: a vacant Supervisor says so (Start Supervisor is the W6 action); a vacant Lead says to ask the Supervisor and offers nothing", async (t) => {
  const { handlers, project } = makePanelSurface(t);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  const seats = snap.view.panel.seats!;
  assert.deepEqual(
    { vacant: seats.supervisor.vacant, agentId: seats.supervisor.agentId, statusLabel: seats.supervisor.statusLabel, hint: seats.supervisor.hint },
    { vacant: true, agentId: null, statusLabel: "vacant", hint: "No Supervisor is running." },
  );
  assert.deepEqual(
    { vacant: seats.lead.vacant, agentId: seats.lead.agentId, hint: seats.lead.hint, context: seats.lead.context, handoff: seats.lead.handoff },
    { vacant: true, agentId: null, hint: "No Lead is running — ask your Supervisor.", context: null, handoff: null },
  );
  assert.equal(snap.view.panel.summary, "No Supervisor · No Lead · nothing needs you");
});

test("panel: the Lead row shows context and maps legacy rotation state to context-mark progress", async (t) => {
  const { handlers, stateDir, project } = makePanelSurface(t, (p) => [
    { id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root, lastUsage: { contextWindowUsedTokens: 94_400, contextWindowMaxTokens: 200_000 } },
  ]);
  const read = async () => {
    const snap = await handlers.snapshot({ projectRoot: project.root });
    assert.ok(snap.ok, snap.ok ? "" : snap.error);
    return snap.view.panel.seats!.lead;
  };

  const normal = await read();
  assert.deepEqual(normal.context, { state: "used", usedTokens: 94_400, markTokens: 120_000, label: "94k / 120k", fraction: 94_400 / 120_000 });
  assert.equal(normal.handoff, null);

  const mailbox = join(stateDir, "projects", project.slug, "mailbox.jsonl");
  enqueueLeadMail(mailbox, { from: "supervisor", kind: "directive", text: "One." });
  enqueueLeadMail(mailbox, { from: "owner", kind: "directive", text: "Two." });
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "agent-lead", rotationState: "rotation_pending" });
  const pending = await read();
  assert.equal(pending.handoff!.state, "scheduled");
  assert.equal(pending.handoff!.reason, "context-mark");
  assert.equal(pending.handoff!.waitingPeers, 0);
  assert.equal(pending.pendingLane, null);

  writeProjectRegistration(stateDir, project.slug, { root: project.root, rotationState: "handing_over", handoffRequestedAt: new Date().toISOString() });
  const handing = await read();
  assert.equal(handing.handoff!.state, "handing-over");
  assert.equal(handing.handoff!.reason, "context-mark");
});

test("panel: the Lead context bar is honest without a reading and never exceeds full", async (t) => {
  const { handlers, project } = makePanelSurface(t, (p) => [{ id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root }]);
  const none = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(none.ok, none.ok ? "" : none.error);
  assert.deepEqual(none.view.panel.seats!.lead.context, { state: "unknown", usedTokens: null, markTokens: LEAD_ROTATE_TOKENS, label: "context unknown", fraction: null });

  const over = makePanelSurface(t, (p) => [{ id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root, lastUsage: { contextWindowUsedTokens: 150_000, contextWindowMaxTokens: 200_000 } }], "over");
  const snap = await over.handlers.snapshot({ projectRoot: over.project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.panel.seats!.lead.context!.fraction, 1);
});

test("panel: live Peers get one row each — `Peer · <Task>`, disposition, status — and a finished Task's agent is not listed", async (t) => {
  const { handlers, factory, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root },
    { id: "agent-eng", status: "running", provider: "pi/zai/glm-5.3", model: "glm-5.3", cwd: join(p.root, "wt-eng") },
    { id: "agent-rev", status: "idle", cwd: join(p.root, "wt-rev") },
    { id: "agent-done", status: "idle", cwd: join(p.root, "wt-done") },
  ]);
  factory.ledger.append({ event: "contract_set", task: "T-ENG", workspace: join(project.root, "wt-eng"), gate: "true", artifact: "a" });
  factory.ledger.append({ event: "claim_reported", task: "T-ENG", attempt: 1, sha: "s", agent: "agent-eng" });
  factory.ledger.append({ event: "contract_set", task: "T-REV", workspace: join(project.root, "wt-rev"), gate: "true", artifact: "a", disposition: "reviewer" });
  factory.ledger.append({ event: "claim_reported", task: "T-REV", attempt: 1, sha: "s", agent: "agent-rev" });
  factory.ledger.append({ event: "contract_set", task: "T-DONE", workspace: join(project.root, "wt-done"), gate: "true", artifact: "a" });
  factory.ledger.append({ event: "claim_reported", task: "T-DONE", attempt: 1, sha: "s", agent: "agent-done" });
  factory.ledger.append({ event: "gate_finished", task: "T-DONE", attempt: 1, exit: 0, verdict: "green", note: "" });
  factory.ledger.append({ event: "report_written", task: "T-DONE", attempt: 1, path: "/r" });
  factory.ledger.append({ event: "attempt_accepted", task: "T-DONE", attempt: 1, accepted_by: "lead" });
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.seats!.peers, [
    { role: "peer", lane: { provider: "pi", model: "zai/glm-5.3", scope: "machine" }, pendingLane: null, markTokens: PEER_CONTEXT_MARK_TOKENS, handoff: null, allowedActions: ["switch-model", "hand-off-now"], context: { state: "unknown", usedTokens: null, markTokens: PEER_CONTEXT_MARK_TOKENS, label: "context unknown", fraction: null }, agentId: "agent-eng", task: "T-ENG", title: "Peer · T-ENG", disposition: "engineer", statusLabel: "working", tone: "normal", model: "glm-5.3" },
    { role: "peer", lane: { provider: "pi", model: "zai/glm-5.3", scope: "machine" }, pendingLane: null, markTokens: PEER_CONTEXT_MARK_TOKENS, handoff: null, allowedActions: ["switch-model", "hand-off-now"], context: { state: "unknown", usedTokens: null, markTokens: PEER_CONTEXT_MARK_TOKENS, label: "context unknown", fraction: null }, agentId: "agent-rev", task: "T-REV", title: "Peer · T-REV", disposition: "reviewer", statusLabel: "idle", tone: "normal", model: "pi/zai/glm-5.3" },
  ]);
  assert.equal(snap.view.panel.summary, "Lead idle · 2 Peers · nothing needs you");
});

test("panel: with no Peer running the Peers list is empty and the summary names none", async (t) => {
  const { handlers, project } = makePanelSurface(t, (p) => [{ id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root }]);
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.seats!.peers, []);
  assert.doesNotMatch(snap.view.panel.summary, /Peer/);
});

// ---- Open Design ------------------------------------------------------------------------------

test("panel: Open Design is unlinked, linked, or broken — a recorded link whose staged bundle is gone is the broken state", async (t) => {
  const { handlers, stateDir, project } = makePanelSurface(t);
  const read = async () => {
    const snap = await handlers.snapshot({ projectRoot: project.root });
    assert.ok(snap.ok, snap.ok ? "" : snap.error);
    return snap.view.panel;
  };
  assert.deepEqual((await read()).openDesign, {
    state: "unlinked",
    projectName: null,
    syncedAt: null,
    detail: null,
    source: "none",
    status: "not-set",
    archetype: null,
    archetypeLocked: false,
    changedCount: 0,
    pinCount: 0,
  });

  const link = { projectId: "od-1", projectName: "Mobile Redesign", sourceUpdatedAt: 1, syncedAt: "2026-10-01T00:00:00.000Z", digest: "d", screenCount: 3, files: ["index.html"] };
  writeProjectSettings(stateDir, project.slug, { schemaVersion: 1, revision: 1, openDesignLink: link });
  const broken = await read();
  assert.equal(broken.openDesign!.state, "broken");
  assert.equal(broken.openDesign!.projectName, "Mobile Redesign");
  assert.deepEqual(broken.needsYou.map((item) => item.kind), ["open-design-broken"]);
  assert.deepEqual(broken.needsYou[0]!.action, { kind: "sync-open-design", label: "Sync again" });

  mkdirSync(join(project.root, "design"), { recursive: true });
  writeFileSync(join(project.root, "design", "index.html"), "<html></html>");
  const linked = await read();
  assert.deepEqual(linked.openDesign, {
    state: "linked",
    projectName: "Mobile Redesign",
    syncedAt: "2026-10-01T00:00:00.000Z",
    detail: null,
    source: "open-design-link",
    status: "approved",
    archetype: null,
    archetypeLocked: false,
    changedCount: 0,
    pinCount: 0,
  });
  assert.deepEqual(linked.needsYou, [], "a healthy link needs nothing from the Owner");
});

test("panel: a linked design that stages only screens.html is as usable as one with index.html — readiness is the sync law's, not a second opinion", async (t) => {
  const { handlers, stateDir, project } = makePanelSurface(t);
  const link = { projectId: "od-1", projectName: "Flow only", sourceUpdatedAt: 1, syncedAt: "2026-10-01T00:00:00.000Z", digest: "d", screenCount: 1, files: ["screens.html"] };
  writeProjectSettings(stateDir, project.slug, { schemaVersion: 1, revision: 1, openDesignLink: link });
  mkdirSync(join(project.root, "design"), { recursive: true });
  writeFileSync(join(project.root, "design", "screens.html"), "<html></html>");
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.panel.openDesign!.state, "linked");
  assert.deepEqual(snap.view.panel.needsYou, []);
});

// ---- v0.6.0 W6 (ADR 0056, ADR 0017 amendment): Start Supervisor on a vacant seat ----------------

test("supervisor.start: a vacant seat starts through the role provider — recognised, bound to the workspace, directive is the first message, no Lead ever created", async (t) => {
  const project = makeProject(t, "start-sup");
  const { stateDir, handlers, fake } = makeSurface(t, []);
  writeLanes(stateDir, { supervisor: "claude/opus-4-8", lead: "opencode/glm-5.1" });
  const wsCreated: { workspaceId: string; provider: string; title: string; labels: Record<string, string>; parent?: string }[] = [];
  fake.daemon.workspaces = {
    open: async () => ({ id: "ws-panel-main", projectId: "prj-panel-main" }),
    create: async () => ({ id: "ws-unused", projectId: null }),
    archive: async () => ({ archivedAt: new Date().toISOString() }),
    ref: (workspaceId: string) => ({
      agents: {
        create: async (options) => {
          wsCreated.push({ workspaceId, provider: options.config.provider, title: options.title, labels: options.labels, ...(options.parent === undefined ? {} : { parent: options.parent }) });
          return fake.daemon.agents.create({ ...options, cwd: project.root });
        },
      },
    }),
  };

  const reply = await handlers.supervisorStart({ projectRoot: project.root, directive: "Build the login page." });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.slug, project.slug);
  assert.equal(reply.projectRoot, project.root);

  assert.equal(wsCreated.length, 1, "the seat is created inside the Project's Paseo workspace");
  assert.equal(wsCreated[0]!.workspaceId, "ws-panel-main");
  assert.equal(wsCreated[0]!.provider, "factory-supervisor/opus-4-8", "the role provider path — the same id Paseo's native picker launches, carrying the Supervisor lane's model (the host SDK refuses a bare id)");
  assert.equal(wsCreated[0]!.title, "Supervisor");
  assert.deepEqual(wsCreated[0]!.labels, { seat: "supervisor", project: project.slug });
  assert.equal(wsCreated[0]!.parent, undefined);
  assert.deepEqual(fake.sent.map((sent) => sent.agentId), [reply.agentId], "the directive is the seat's first user message");
  // v0.6.1 (ADR 0057 §5, story 16): Start Supervisor with a directive still sends the
  // full Seat kickoff packet — kickoff first, directive in the same first turn.
  const firstTurn = fake.sent[0]?.text ?? "";
  assert.match(firstTurn, /^--- \[paseo-factory seat kickoff packet · role=supervisor · project=/, "the first turn opens with the Seat kickoff packet");
  assert.match(firstTurn, /- Workspace: /);
  assert.match(firstTurn, /--- \[end seat kickoff packet\] ---\n\nBuild the login page\.$/, "the directive follows the packet in the same first turn");
  assert.equal(fake.created.length, 1, "exactly one agent exists — a Lead is never created by a Supervisor start");
  assert.equal(fake.created.some((agent) => agent.labels?.seat === "lead"), false);

  const reg = readProjectRegistration(stateDir, project.slug);
  assert.equal(reg?.supervisor, reply.agentId, "the seat is bound like a native-picker Supervisor");
  assert.equal(reg?.workspaceId, "ws-panel-main");
  assert.equal(reg?.paseoProjectId, "prj-panel-main");
  assert.equal(reg?.lead ?? null, null, "no Lead binding appears");
});

test("supervisor.start: an empty or blank directive starts the seat silently — nothing is sent", async (t) => {
  const project = makeProject(t, "start-sup-silent");
  const { handlers, fake } = makeSurface(t, []);
  const blank = await handlers.supervisorStart({ projectRoot: project.root, directive: "   \n" });
  assert.ok(blank.ok, blank.ok ? "" : blank.error);
  assert.equal(fake.created.length, 1);
  assert.deepEqual(fake.sent, []);
});

test("supervisor.start: refuses while a Supervisor is live — labelled or native-bound — and creates nothing", async (t) => {
  const project = makeProject(t, "start-sup-live");
  const labelled = makeSurface(t, [{ id: "agent-sup-live", labels: { seat: "supervisor", project: project.slug }, title: "Supervisor", cwd: project.root }]);
  const refusal = await labelled.handlers.supervisorStart({ projectRoot: project.root, directive: "Go" });
  assert.ok(!refusal.ok);
  assert.equal(refusal.code, "supervisor-live");
  assert.equal(labelled.fake.created.length, 0);
  assert.deepEqual(labelled.fake.sent, [], "a refused start never reaches the live seat with a directive");

  const native = makeSurface(t, [{ id: "native-sup-1", provider: "factory-supervisor", title: "first message", cwd: project.root }]);
  writeProjectRegistration(native.stateDir, project.slug, { root: project.root, supervisor: "native-sup-1" });
  const nativeRefusal = await native.handlers.supervisorStart({ projectRoot: project.root });
  assert.ok(!nativeRefusal.ok);
  assert.equal(nativeRefusal.code, "supervisor-live");
  assert.equal(native.fake.created.length, 0);
});

test("supervisor.start: a revoked Supervisor leaves the seat vacant and Start works again; an unresolvable root is a named refusal", async (t) => {
  const project = makeProject(t, "start-sup-revoked");
  const { handlers, fake } = makeSurface(t, [{ id: "agent-sup-old", labels: { seat: "supervisor", project: project.slug }, title: "Supervisor", cwd: project.root }]);
  assert.ok((await handlers.supervisorRevoke({ projectRoot: project.root })).ok);
  const started = await handlers.supervisorStart({ projectRoot: project.root, directive: "Resume." });
  assert.ok(started.ok, started.ok ? "" : started.error);
  assert.notEqual(started.agentId, "agent-sup-old");
  assert.equal(fake.created.length, 1);

  const outside = makeTempDir();
  disposeDir(t, outside);
  const unknown = await handlers.supervisorStart({ projectRoot: outside });
  assert.ok(!unknown.ok);
  assert.equal(unknown.code, "unknown-project");
});

// ---- v0.6.0 W7 (ADR 0056, ADR 0017 amendment): the onboarding wizard's two doors ----------------

/** A fake daemon whose workspace registry opens `ws-onboard` and creates agents wherever the test says. */
function wireWorkspaces(fake: ReturnType<typeof fakeDaemon>, cwdOf: () => string): { opened: string[]; created: { workspaceId: string; provider: string; title: string; labels: Record<string, string> }[] } {
  const opened: string[] = [];
  const created: { workspaceId: string; provider: string; title: string; labels: Record<string, string> }[] = [];
  fake.daemon.workspaces = {
    open: async ({ cwd }) => {
      opened.push(cwd);
      return { id: "ws-onboard", projectId: "prj-onboard" };
    },
    create: async () => ({ id: "ws-unused", projectId: null }),
    archive: async () => ({ archivedAt: new Date().toISOString() }),
    ref: (workspaceId: string) => ({
      agents: {
        create: async (options) => {
          created.push({ workspaceId, provider: options.config.provider, title: options.title, labels: options.labels });
          return fake.daemon.agents.create({ ...options, cwd: cwdOf() });
        },
      },
    }),
  };
  return { opened, created };
}

function makeOpenDesignSource(t: TestContext, root: string, id: string, name: string): void {
  const data = join(root, "open-design");
  const source = join(data, "projects", id);
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "index.html"), '<main data-screen="home">Owner design</main>');
  writeFileSync(join(source, "screens.html"), '<section data-screen="home" data-title="Home"></section>');
  const db = new DatabaseSync(join(data, "app.sqlite"));
  db.exec("CREATE TABLE projects (id TEXT, name TEXT, skill_id TEXT, design_system_id TEXT, metadata_json TEXT, created_at INTEGER, updated_at INTEGER, custom_instructions TEXT)");
  db.prepare("INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, name, "editorial-monocle", null, "{}", 1, 2, "");
  db.close();
  const previous = process.env.OPEN_DESIGN_DATA_DIR;
  process.env.OPEN_DESIGN_DATA_DIR = data;
  t.after(() => { if (previous === undefined) delete process.env.OPEN_DESIGN_DATA_DIR; else process.env.OPEN_DESIGN_DATA_DIR = previous; });
}

test("onboarding.inspect: a committed Git folder with no Project and no seats is ready — nothing is written, nothing is registered", async (t) => {
  const project = makeProject(t, "inspect-ready");
  const { handlers, stateDir, home } = makeSurface(t);
  seedCorePack(home);
  const reply = await handlers.onboardingInspect({ folder: project.root });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.folder, project.root);
  assert.equal(reply.gitRepo, true);
  assert.equal(reply.hasCommits, true);
  assert.equal(reply.registered, false);
  assert.equal(reply.existingLead, false);
  assert.equal(reply.existingSupervisor, false);
  assert.deepEqual(reply.missingPrerequisites, []);
  assert.ok(reply.prerequisites.length > 0 && reply.prerequisites.every((item) => item.ready), "every required prerequisite is reported ready");
  assert.equal(readProjectRegistration(stateDir, project.slug), undefined, "an inspection never registers a Project");
});

test("onboarding.inspect: a plain folder is not a Git repo and the inspection never runs git init; an unborn repo reports no commits", async (t) => {
  const plain = makeTempDir();
  disposeDir(t, plain);
  const unborn = makeTempDir();
  disposeDir(t, unborn);
  execFileSync("git", ["init", "-q"], { cwd: unborn });
  const { handlers } = makeSurface(t);
  const a = await handlers.onboardingInspect({ folder: plain });
  assert.ok(a.ok, a.ok ? "" : a.error);
  assert.equal(a.gitRepo, false);
  assert.equal(a.hasCommits, false);
  assert.equal(existsSync(join(plain, ".git")), false, "inspect is read-only");
  const b = await handlers.onboardingInspect({ folder: unborn });
  assert.ok(b.ok, b.ok ? "" : b.error);
  assert.equal(b.gitRepo, true);
  assert.equal(b.hasCommits, false);
});

test("onboarding.inspect: missing prerequisites are named; a missing or non-directory folder is a named refusal with the fix", async (t) => {
  const project = makeProject(t, "inspect-missing");
  const { handlers, dir } = makeSurface(t);
  const reply = await handlers.onboardingInspect({ folder: project.root });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.ok(reply.missingPrerequisites.length > 0, "no core pack seeded, so the required skills are missing");
  assert.ok(reply.prerequisites.some((item) => !item.ready));
  assert.deepEqual(reply.missingPrerequisites, reply.prerequisites.filter((item) => !item.ready).map((item) => item.title));

  const gone = await handlers.onboardingInspect({ folder: join(dir, "no-such-folder") });
  assert.ok(!gone.ok);
  assert.equal(gone.code, "missing-directory");
  const file = join(dir, "a-file.txt");
  writeFileSync(file, "x");
  const notDir = await handlers.onboardingInspect({ folder: file });
  assert.ok(!notDir.ok);
  assert.equal(notDir.code, "missing-directory");
  const empty = await handlers.onboardingInspect({ folder: "   " });
  assert.ok(!empty.ok);
  assert.equal(empty.code, "missing-directory");
});

test("onboarding.inspect: an existing Lead or live Supervisor in the folder is reported, labelled or native-bound", async (t) => {
  const withLead = makeProject(t, "inspect-lead");
  const lead = makeSurface(t, [{ id: "agent-lead-1", labels: { seat: "lead", project: withLead.slug }, title: "Lead", cwd: withLead.root }]);
  const a = await lead.handlers.onboardingInspect({ folder: withLead.root });
  assert.ok(a.ok, a.ok ? "" : a.error);
  assert.equal(a.existingLead, true);
  assert.equal(a.existingSupervisor, false);

  const withSup = makeProject(t, "inspect-sup");
  const sup = makeSurface(t, [{ id: "native-sup-1", provider: "factory-supervisor", title: "first message", cwd: withSup.root }]);
  writeProjectRegistration(sup.stateDir, withSup.slug, { root: withSup.root, supervisor: "native-sup-1" });
  const b = await sup.handlers.onboardingInspect({ folder: withSup.root });
  assert.ok(b.ok, b.ok ? "" : b.error);
  assert.equal(b.existingSupervisor, true);
  assert.equal(b.existingLead, false);
  assert.equal(b.registered, true);
});

test("onboarding.commit: a plain folder with initGit is initialised and registered, the Supervisor is created through the role provider with the directive as its first message, and no Lead exists", async (t) => {
  const { handlers, fake, stateDir, dir } = makeSurface(t, []);
  writeLanes(stateDir, { supervisor: "claude/opus-4-8", lead: "opencode/glm-5.1" });
  const folder = join(dir, "greenfield");
  mkdirSync(folder, { recursive: true });
  const wired = wireWorkspaces(fake, () => folder);

  const reply = await handlers.onboardingCommit({ folder, initGit: true, directive: "Build the login page." });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.bootstrapped, true, "git init ran");
  assert.equal(existsSync(join(folder, ".git")), true);
  assert.match(execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: folder, encoding: "utf8" }).trim(), /^[0-9a-f]{40}$/, "an unborn repo gets its first commit so worktrees can branch");
  const reg = readProjectRegistration(stateDir, reply.slug);
  assert.ok(reg !== undefined, "the Project is registered");
  assert.equal(reg.root, reply.projectRoot);
  assert.equal(reg.workspaceId, "ws-onboard");
  assert.equal(reg.paseoProjectId, "prj-onboard");
  assert.equal(reg.supervisor, reply.agentId, "the Supervisor is bound like a native-picker seat");
  assert.equal(reg.lead ?? null, null, "no Lead binding");
  assert.equal(wired.created.length, 1);
  assert.equal(wired.created[0]!.provider, "factory-supervisor/opus-4-8", "the role provider path, in the host's provider/model form");
  assert.equal(wired.created[0]!.workspaceId, "ws-onboard");
  // v0.6.1 (ADR 0057 §5, story 16): the directive rides the Seat kickoff packet's first turn.
  assert.equal(fake.sent.length, 1, "the directive is the seat's first user message");
  assert.equal(fake.sent[0]!.agentId, reply.agentId);
  assert.match(fake.sent[0]!.text, /\[paseo-factory seat kickoff packet · role=supervisor/);
  assert.ok(fake.sent[0]!.text.endsWith("Build the login page."));
  assert.equal(fake.created.length, 1);
  assert.equal(fake.created.some((agent) => agent.labels?.seat === "lead"), false, "onboarding never creates a Lead");

  const snap = await handlers.snapshot({ projectRoot: folder });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.panel.isProject, true, "the workspace is now a Project");
});

test("onboarding.commit: a committed repo starts the Supervisor with no directive — nothing is sent — and a blank directive counts as none", async (t) => {
  const project = makeProject(t, "commit-silent");
  const { handlers, fake, stateDir } = makeSurface(t, []);
  const reply = await handlers.onboardingCommit({ folder: project.root, directive: "  \n" });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.bootstrapped, false, "an existing repo is never re-initialised");
  assert.equal(fake.created.length, 1);
  assert.deepEqual(fake.sent, []);
  assert.equal(readProjectRegistration(stateDir, project.slug)?.supervisor, reply.agentId);
});

test("onboarding.commit: a non-Git folder without initGit is refused with the fix, and nothing is created, registered or written", async (t) => {
  const { handlers, fake, stateDir, dir } = makeSurface(t, []);
  const folder = join(dir, "plain");
  mkdirSync(folder, { recursive: true });
  const reply = await handlers.onboardingCommit({ folder, directive: "Go" });
  assert.ok(!reply.ok);
  assert.equal(reply.code, "not-a-git-repo");
  assert.match(reply.error, /initiali[sz]e/i, "the refusal says how to fix it");
  assert.equal(existsSync(join(folder, ".git")), false);
  assert.equal(fake.created.length, 0);
  assert.deepEqual(fake.sent, []);
  assert.deepEqual(listProjectRegistrations(stateDir), []);
});

test("onboarding.commit: refuses a folder that already has a Lead or a live Supervisor — before writing anything", async (t) => {
  const withLead = makeProject(t, "commit-lead");
  const lead = makeSurface(t, [{ id: "agent-lead-1", labels: { seat: "lead", project: withLead.slug }, title: "Lead", cwd: withLead.root }]);
  const a = await lead.handlers.onboardingCommit({ folder: withLead.root, models: { worker: "pi/zai/glm-5.3" }, directive: "Go" });
  assert.ok(!a.ok);
  assert.equal(a.code, "lead-live");
  assert.equal(lead.fake.created.length, 0);
  assert.deepEqual(lead.fake.sent, []);
  assert.equal(existsSync(lanesPath(join(lead.stateDir, "projects", withLead.slug))), false, "a refused commit persists no model choice");
  assert.equal(readProjectRegistration(lead.stateDir, withLead.slug), undefined, "a refused commit registers no Project");

  const withSup = makeProject(t, "commit-sup");
  const sup = makeSurface(t, [{ id: "agent-sup-live", labels: { seat: "supervisor", project: withSup.slug }, title: "Supervisor", cwd: withSup.root }]);
  const b = await sup.handlers.onboardingCommit({ folder: withSup.root, directive: "Go" });
  assert.ok(!b.ok);
  assert.equal(b.code, "supervisor-live");
  assert.equal(sup.fake.created.length, 0);
  assert.deepEqual(sup.fake.sent, []);
});

test("onboarding.commit: only model choices that differ from the machine defaults persist as the Project's override", async (t) => {
  const project = makeProject(t, "commit-models");
  const { handlers, stateDir, fake } = makeSurface(t, []);
  writeLanes(stateDir, { supervisor: "claude/opus-4-8", lead: "pi/zcode/glm-5.3", worker: "pi/zcode/glm-5.3" });
  const reply = await handlers.onboardingCommit({
    folder: project.root,
    models: { supervisor: "claude/opus-4-8", lead: "pi/zcode/glm-5.3:high", worker: "pi/zcode/glm-5.3" },
  });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  const projectLanes = loadLanes(stateDir, project.slug);
  assert.ok(projectLanes.ok);
  assert.equal(projectLanes.lanes.lead, "pi/zcode/glm-5.3:high", "the changed lane persists");
  assert.equal(projectLanes.lanes.supervisor, "claude/opus-4-8");
  const written = JSON.parse(readFileSync(lanesPath(join(stateDir, "projects", project.slug)), "utf8")) as Record<string, string>;
  assert.deepEqual(Object.keys(written), ["lead"], "unchanged lanes keep inheriting the machine table");
  assert.equal(fake.created[0]!.config.provider, "factory-supervisor/opus-4-8");

  const plain = makeProject(t, "commit-models-none");
  const none = await handlers.onboardingCommit({ folder: plain.root, models: { supervisor: "claude/opus-4-8", lead: "pi/zcode/glm-5.3", worker: "pi/zcode/glm-5.3" } });
  assert.ok(none.ok, none.ok ? "" : none.error);
  assert.equal(existsSync(lanesPath(join(stateDir, "projects", plain.slug))), false, "choosing the defaults writes no override file");
});

test("onboarding.commit: an Open Design choice links the design to the new Project before the Supervisor starts", async (t) => {
  const project = makeProject(t, "commit-od");
  const f = makeSurface(t, []);
  makeOpenDesignSource(t, f.dir, "owner-design", "Owner screens");
  const reply = await f.handlers.onboardingCommit({ folder: project.root, openDesignProjectId: "owner-design", directive: "Implement the design." });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  const status = await f.handlers.openDesignStatus({ projectRoot: project.root });
  assert.ok(status.ok, status.ok ? "" : status.error);
  assert.equal(status.link?.projectId, "owner-design");
  assert.equal(readProjectSettings(f.stateDir, project.slug).openDesignLink?.projectName, "Owner screens", "the link is persisted in the Project settings record");
  assert.ok(existsSync(join(project.root, "design", "index.html")), "the design is staged in the repository");
  // v0.6.1 (ADR 0057 §5, story 16): the directive rides the Seat kickoff packet's first turn.
  assert.equal(f.fake.sent.length, 1);
  assert.equal(f.fake.sent[0]!.agentId, reply.agentId);
  assert.match(f.fake.sent[0]!.text, /\[paseo-factory seat kickoff packet · role=supervisor/);
  assert.ok(f.fake.sent[0]!.text.endsWith("Implement the design."));
});

test("onboarding.commit: a failed Open Design link is a named refusal that starts no Supervisor, and the same commit succeeds once the design exists", async (t) => {
  const project = makeProject(t, "commit-od-fail");
  const f = makeSurface(t, []);
  makeOpenDesignSource(t, f.dir, "owner-design", "Owner screens");
  const failed = await f.handlers.onboardingCommit({ folder: project.root, openDesignProjectId: "no-such-design", directive: "Go" });
  assert.ok(!failed.ok);
  assert.equal(failed.code, "open-design-failed");
  assert.match(failed.error, /Open Design/);
  assert.equal(f.fake.created.length, 0, "no Supervisor starts over a half-configured Project");
  assert.deepEqual(f.fake.sent, []);

  const retried = await f.handlers.onboardingCommit({ folder: project.root, openDesignProjectId: "owner-design", directive: "Go" });
  assert.ok(retried.ok, retried.ok ? "" : retried.error);
  assert.equal(f.fake.created.length, 1);
});

test("onboarding.commit: an unusable lane is a named refusal that starts no Supervisor", async (t) => {
  const project = makeProject(t, "commit-bad-lane");
  const { handlers, fake } = makeSurface(t, []);
  const reply = await handlers.onboardingCommit({ folder: project.root, models: { lead: "not a lane" } });
  assert.ok(!reply.ok);
  assert.equal(reply.code, "invalid-lane");
  assert.equal(fake.created.length, 0);
});

test("02-profiles: onboarding.commit applies profileId first (preserving watch lane and activeProfileByScope), then applies any overridden models", async (t) => {
  const { readLaneProfilesFile, saveLaneProfile } = await import("../plugin/server/core/lanes.ts");
  const { onboardingCommit } = await import("../plugin/shared/rpc.ts");
  assert.equal(onboardingCommit.input.safeParse({ folder: "/work/a", profileId: "fast" }).success, true);
  assert.equal(onboardingCommit.input.safeParse({ folder: "/work/a", profileId: "" }).success, false);

  // 1. Unknown profileId is refused up front before registering or starting a Supervisor.
  const missingProject = makeProject(t, "commit-missing-profile");
  const missingSurface = makeSurface(t, []);
  const refused = await missingSurface.handlers.onboardingCommit({ folder: missingProject.root, profileId: "no-such-profile" });
  assert.ok(!refused.ok);
  assert.equal(refused.code, "profile-not-found");
  assert.equal(missingSurface.fake.created.length, 0);
  assert.equal(readProjectRegistration(missingSurface.stateDir, missingProject.slug), undefined);

  // 1b. Incomplete profile in profiles.json is refused up front with accurate 5-lane wording before registering.
  const { laneProfilesPath } = await import("../plugin/server/core/lanes.ts");
  const badProfileProject = makeProject(t, "commit-bad-profile");
  const badProfileSurface = makeSurface(t, []);
  writeFileSync(
    laneProfilesPath(badProfileSurface.stateDir),
    JSON.stringify({
      profiles: {
        broken: {
          name: "Broken",
          lanes: {
            supervisor: "claude/claude-sonnet-4-6",
            lead: "codex/gpt-5.4:low",
            worker: "opencode/glm-5.1",
            watch: "claude/claude-haiku-4-5",
          },
          updatedAt: "2026-11-18T00:00:00Z",
        },
      },
    }),
  );
  const badProfileReply = await badProfileSurface.handlers.onboardingCommit({ folder: badProfileProject.root, profileId: "broken" });
  assert.ok(!badProfileReply.ok);
  assert.equal(badProfileReply.code, "invalid-profile");
  assert.match(badProfileReply.error, /all five lanes whole/);
  assert.equal(badProfileSurface.fake.created.length, 0);
  assert.equal(readProjectRegistration(badProfileSurface.stateDir, badProfileProject.slug), undefined);

  // 2. Profile applied intact: all 5 lanes (including watch) and activeProfileByScope persist.
  const cleanProject = makeProject(t, "commit-profile-clean");
  const { handlers, stateDir, fake } = makeSurface(t, []);
  writeLanes(stateDir, { supervisor: "claude/opus-4-8", lead: "pi/zcode/glm-5.3", worker: "pi/zcode/glm-5.3", watch: "pi/zcode/glm-5.3" });
  saveLaneProfile(stateDir, {
    id: "fast",
    name: "Fast",
    lanes: {
      supervisor: "claude/claude-sonnet-4-6",
      lead: "codex/gpt-5.4:low",
      worker: "opencode/glm-5.1",
      watch: "claude/claude-haiku-4-5",
      freshEyes: "claude/claude-sonnet-4-6",
    },
  });
  const cleanReply = await handlers.onboardingCommit({
    folder: cleanProject.root,
    profileId: "fast",
    models: {
      supervisor: "claude/claude-sonnet-4-6",
      lead: "codex/gpt-5.4:low",
      worker: "opencode/glm-5.1",
    },
  });
  assert.ok(cleanReply.ok, cleanReply.ok ? "" : cleanReply.error);
  const cleanLanes = loadLanes(stateDir, cleanProject.slug);
  assert.ok(cleanLanes.ok);
  assert.equal(cleanLanes.lanes.supervisor, "claude/claude-sonnet-4-6");
  assert.equal(cleanLanes.lanes.lead, "codex/gpt-5.4:low");
  assert.equal(cleanLanes.lanes.worker, "opencode/glm-5.1");
  assert.equal(cleanLanes.lanes.watch, "claude/claude-haiku-4-5", "profile watch lane is preserved");
  assert.equal(readLaneProfilesFile(stateDir).activeProfileByScope?.[cleanProject.slug], "fast");
  assert.equal(fake.created[0]!.config.provider, "factory-supervisor/claude-sonnet-4-6");
  const cleanSnap = await handlers.snapshot({ projectRoot: cleanProject.root });
  assert.ok(cleanSnap.ok, cleanSnap.ok ? "" : cleanSnap.error);
  assert.equal(cleanSnap.view.activeProfileId, "fast");
  assert.equal(cleanSnap.view.activeProfileModified, false);

  // 3. Profile applied + individual seat override: watch lane and activeProfileByScope stay intact; snapshot shows modified.
  const modifiedProject = makeProject(t, "commit-profile-modified");
  const modReply = await handlers.onboardingCommit({
    folder: modifiedProject.root,
    profileId: "fast",
    models: {
      supervisor: "claude/claude-sonnet-4-6",
      lead: "claude/opus-4-8:high",
      worker: "opencode/glm-5.1",
    },
  });
  assert.ok(modReply.ok, modReply.ok ? "" : modReply.error);
  const modLanes = loadLanes(stateDir, modifiedProject.slug);
  assert.ok(modLanes.ok);
  assert.equal(modLanes.lanes.lead, "claude/opus-4-8:high", "overridden seat lands after profile");
  assert.equal(modLanes.lanes.supervisor, "claude/claude-sonnet-4-6", "unmodified profile seat remains");
  assert.equal(modLanes.lanes.watch, "claude/claude-haiku-4-5", "profile watch lane stays preserved after seat override");
  assert.equal(readLaneProfilesFile(stateDir).activeProfileByScope?.[modifiedProject.slug], "fast");
  const modSnap = await handlers.snapshot({ projectRoot: modifiedProject.root });
  assert.ok(modSnap.ok, modSnap.ok ? "" : modSnap.error);
  assert.equal(modSnap.view.activeProfileId, "fast");
  assert.equal(modSnap.view.activeProfileModified, true);
});

test("05-commit: onboarding.commit handles initGit + profileId + model override + directive end-to-end and returns agentId and resolved projectRoot", async (t) => {
  const { readLaneProfilesFile, saveLaneProfile } = await import("../plugin/server/core/lanes.ts");
  const { handlers, fake, stateDir, dir } = makeSurface(t, []);
  const folder = join(dir, "global-non-git");
  mkdirSync(folder, { recursive: true });
  saveLaneProfile(stateDir, {
    id: "balanced",
    name: "Balanced",
    lanes: {
      supervisor: "claude/claude-sonnet-4-6",
      lead: "codex/gpt-5.4:medium",
      worker: "opencode/glm-5.1",
      watch: "claude/claude-haiku-4-5",
      freshEyes: "claude/claude-sonnet-4-6",
    },
  });

  const reply = await handlers.onboardingCommit({
    folder,
    initGit: true,
    profileId: "balanced",
    models: {
      supervisor: "claude/claude-opus-4-8:high",
      lead: "codex/gpt-5.4:medium",
      worker: "opencode/glm-5.1",
    },
    directive: "Bootstrap and inspect.",
  });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.equal(reply.bootstrapped, true);
  assert.ok(reply.agentId);
  assert.equal(reply.projectRoot, realpathSync(folder));
  const reg = readProjectRegistration(stateDir, reply.slug);
  assert.equal(reg?.root, reply.projectRoot);
  assert.equal(reg?.supervisor, reply.agentId);
  const lanes = loadLanes(stateDir, reply.slug);
  assert.ok(lanes.ok);
  assert.equal(lanes.lanes.supervisor, "claude/claude-opus-4-8:high");
  assert.equal(lanes.lanes.lead, "codex/gpt-5.4:medium");
  assert.equal(lanes.lanes.watch, "claude/claude-haiku-4-5");
  assert.equal(readLaneProfilesFile(stateDir).activeProfileByScope?.[reply.slug], "balanced");
  assert.equal(fake.sent.length, 1);
  assert.ok(fake.sent[0]!.text.endsWith("Bootstrap and inspect."));
});

// ---- the seat directory (v0.6.1 W4 spike, ADR 0057 §8/§11) ---------------------------------------
//
// `factory.seats.directory` is the spike's one read: every live seat across
// ALL Projects — the header-button and composer-pill starter's whole world —
// plus the per-Project root workspace and Needs-you count the header button
// renders. The fake-daemon suites above are the pattern; the daemon-half law
// (never a failed read) governs.

/**
 * Two registered Projects over one registry-wired surface with live agents,
 * host prerequisites complete so the Needs-you counts are deterministic (the
 * makeTwinSurface shape, plus seats — the panel suite's seedCorePack law).
 */
function makeSeatedTwinSurface(
  t: TestContext,
  agentsFor: (project: { root: string; slug: string }, which: "a" | "b") => FakeAgent[],
): {
  home: string;
  stateDir: string;
  rootA: string;
  rootB: string;
  slugA: string;
  slugB: string;
  registry: FactoryRegistry;
  handlers: ReturnType<typeof createSurfaceHandlers>;
  fake: ReturnType<typeof fakeDaemon>;
} {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const projects: { root: string; slug: string }[] = [];
  for (const name of ["directory-a", "directory-b"]) {
    const root = join(dir, name);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "README.md"), "x\n");
    gitCommitAll(root);
    const resolved = resolveProject(root);
    assert.ok(resolved.ok, resolved.ok ? "" : resolved.reason);
    projects.push({ root: resolved.root, slug: resolved.slug });
  }
  const [projectA, projectB] = projects;
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  writeProjectRegistration(stateDir, projectA!.slug, { root: projectA!.root });
  writeProjectRegistration(stateDir, projectB!.slug, { root: projectB!.root });
  const registry = createFactoryRegistry({ stateDir });
  t.after(() => registry.stop());
  const agents: FakeAgent[] = [];
  const fake = fakeDaemon(agents);
  const handlers = createSurfaceHandlers({
    factory: registry.root,
    registry,
    stateDir,
    home,
    daemon: fake.daemon,
    stopAgent: async () => ({ ok: true }),
    cleanupDaemonWorkspaces: async () => ({ ok: true, removedWorkspaceIds: [], removedProjectIds: [] }),
  });
  seedCorePack(home);
  agents.push(...agentsFor(projectA!, "a"), ...agentsFor(projectB!, "b"));
  return { home, stateDir, rootA: projectA!.root, rootB: projectB!.root, slugA: projectA!.slug, slugB: projectB!.slug, registry, handlers, fake };
}

test("seat directory: every live seat across two Projects carries its identity, context mark and unrecorded handoff state", async (t) => {
  const { rootA, rootB, slugA, slugB, registry, handlers } = makeSeatedTwinSurface(t, (p, which) => {
    if (which === "a") {
      return [
        { id: "agent-sup-a", labels: seatLabels(p, "supervisor"), cwd: p.root, workspaceId: "ws-a", model: "glm-5.3", thinkingOptionId: "high", lastUsage: { contextWindowUsedTokens: 40_000, contextWindowMaxTokens: 200_000 } },
        { id: "agent-lead-a", labels: seatLabels(p, "lead"), cwd: p.root, workspaceId: "ws-a" },
        // The production Peer shape (spool.ts): labeled at spawn, no ledger binding needed.
        { id: "agent-peer-a", labels: { seat: "agent", project: p.slug, task: "T-07" }, cwd: join(p.root, "wt-1"), workspaceId: "wt-ws-a" },
        // A stranger chat shares the daemon census but belongs to no Project.
        { id: "agent-stranger", title: "Unrelated", provider: "claude/opus-4-8" },
      ];
    }
    return [
      { id: "agent-sup-b", labels: seatLabels(p, "supervisor"), cwd: p.root, workspaceId: "ws-b", status: "error", lastError: "provider quota exhausted" },
      { id: "agent-lead-b", labels: seatLabels(p, "lead"), cwd: p.root, workspaceId: "ws-b" },
      // A ledger-bound unlabeled Peer (the panel's identification path).
      { id: "agent-peer-b", cwd: join(p.root, "wt-2"), workspaceId: "wt-ws-b", status: "running" },
    ];
  });
  // Project B's Peer is bound by its own ledger: a contract + claim in B's Factory.
  const factoryB = registry.factoryForProject(slugB);
  factoryB.ledger.append({ event: "contract_set", task: "T-02", workspace: join(rootB, "wt-2"), gate: "true", artifact: "a" });
  factoryB.ledger.append({ event: "claim_reported", task: "T-02", attempt: 1, sha: "s1", agent: "agent-peer-b" });

  const reply = await handlers.seatsDirectory({});
  assert.ok(reply.ok, "the directory read never refuses — the daemon law");
  assert.equal(reply.daemonError, null);

  const byAgent = new Map(reply.seats.map((seat) => [seat.agentId, seat]));
  const supA = byAgent.get("agent-sup-a");
  assert.ok(supA !== undefined, "project-a's Supervisor rides the directory");
  assert.equal(supA.slug, slugA);
  assert.equal(supA.workspaceId, "ws-a");
  assert.equal(supA.role, "supervisor");
  assert.equal(supA.provider, "pi/zai/glm-5.3");
  assert.equal(supA.model, "glm-5.3");
  assert.equal(supA.thinking, "high");
  assert.equal(supA.contextUsedTokens, 40_000, "the live usage reading rides the seat");
  assert.equal(supA.markTokens, 160_000, "the 200k window is clipped at 80% (160k), below the 200k Supervisor cap");
  assert.equal(supA.handoffState, null, "no recorded handoff is null");

  const leadA = byAgent.get("agent-lead-a");
  assert.ok(leadA !== undefined, "project-a's Lead rides the directory");
  assert.equal(leadA.role, "lead");
  assert.equal(leadA.slug, slugA);
  assert.equal(leadA.contextUsedTokens, null, "no daemon usage reading reads as null, never a fabricated zero");

  const peerA = byAgent.get("agent-peer-a");
  assert.ok(peerA !== undefined, "a labeled production Peer (seat=agent + project) is a seat");
  assert.equal(peerA.role, "peer");
  assert.equal(peerA.slug, slugA);
  assert.equal(peerA.workspaceId, "wt-ws-a");

  const peerB = byAgent.get("agent-peer-b");
  assert.ok(peerB !== undefined, "a ledger-bound unlabeled Peer is a seat too");
  assert.equal(peerB.role, "peer");
  assert.equal(peerB.slug, slugB);

  for (const id of ["agent-sup-b", "agent-lead-b"]) {
    const seat = byAgent.get(id);
    assert.ok(seat !== undefined, `${id} rides the directory`);
    assert.equal(seat.slug, slugB);
  }
  assert.equal(byAgent.has("agent-stranger"), false, "a stranger chat is never a seat");
  for (const seat of reply.seats) assert.equal(seat.handoffState, null, "no handoff is invented for idle seats");

  // The projects half — the header-button rows: root workspace and Needs-you count.
  assert.equal(reply.projects.length, 2, "one row per registered Project");
  const projA = reply.projects.find((row) => row.slug === slugA);
  assert.ok(projA !== undefined);
  assert.equal(projA.root, rootA, "pill writes carry the owning Project root, never its worktree");
  assert.equal(reply.projects.find(row => row.slug === slugB)?.root, rootB);
  assert.equal(projA.workspaceId, "ws-a", "the registration names no workspace — the live Supervisor's stands in");
  assert.equal(projA.needsYouCount, 0, "a healthy Project needs nobody");
  const projB = reply.projects.find((row) => row.slug === slugB);
  assert.ok(projB !== undefined);
  assert.equal(projB.workspaceId, "ws-b");
  assert.equal(projB.needsYouCount, 1, "the errored Supervisor is one seat-stuck Needs-you item");
});

test("seat directory: the Needs-you count rides the panel fold — held Supervisor reports with no live Supervisor count (W4, ADR 0057 §5)", async (t) => {
  const { stateDir, slugA, slugB, handlers } = makeSeatedTwinSurface(t, (p, which) =>
    which === "a"
      ? [{ id: "agent-lead-a", labels: seatLabels(p, "lead"), cwd: p.root, workspaceId: "ws-a" }]
      : [{ id: "agent-sup-b", labels: seatLabels(p, "supervisor"), cwd: p.root, workspaceId: "ws-b" }, { id: "agent-lead-b", labels: seatLabels(p, "lead"), cwd: p.root, workspaceId: "ws-b" }],
  );
  const mailbox = join(stateDir, "projects", slugA, "mailbox.jsonl");
  enqueueLeadMail(mailbox, { to: "supervisor", from: "lead", kind: "report", text: "Wave 1 complete" });
  enqueueLeadMail(mailbox, { to: "supervisor", from: "lead", kind: "report", text: "Wave 2 complete" });

  const reply = await handlers.seatsDirectory({});
  assert.ok(reply.ok, "the directory read never refuses — the daemon law");
  const projA = reply.projects.find((row) => row.slug === slugA);
  assert.ok(projA !== undefined);
  assert.equal(projA.needsYouCount, 1, "the no-supervisor item with its two waiting reports is exactly one Needs-you item");
  const projB = reply.projects.find((row) => row.slug === slugB);
  assert.ok(projB !== undefined);
  assert.equal(projB.needsYouCount, 0);
  // The seat rows: the Lead lives without a Supervisor — a seat, never a hidden Supervisor.
  assert.deepEqual(
    reply.seats.filter((seat) => seat.slug === slugA).map((seat) => seat.role),
    ["lead"],
  );
});

test("seat directory: a daemon that cannot answer degrades to an empty seat list with the error named — never a failed read (W4)", async (t) => {
  const project = makeProject(t, "directory-degraded");
  const surface = makeSurface(t, []);
  seedCorePack(surface.home);
  writeProjectRegistration(surface.stateDir, project.slug, { root: project.root, workspaceId: "ws-degraded" });
  const handlers = createSurfaceHandlers({
    factory: surface.factory,
    stateDir: surface.stateDir,
    home: surface.home,
    daemon: {
      ...surface.fake.daemon,
      agents: { ...surface.fake.daemon.agents, list: async () => { throw new Error("daemon socket closed"); } },
    },
  });

  const reply = await handlers.seatsDirectory({});
  assert.ok(reply.ok, "the daemon-half law holds — a dead daemon is data, never an exception");
  assert.deepEqual(reply.seats, [], "no daemon answer means no live seats");
  assert.match(reply.daemonError ?? "", /daemon unavailable: daemon socket closed/);
  // The projects half still answers — the Project, its workspace and a Needs-you count need no daemon.
  assert.equal(reply.projects.length, 1);
  assert.equal(reply.projects[0]!.workspaceId, "ws-degraded");
});

test("snapshot: the Lead context mark follows its model window and keeps unknown usage honest", async (t) => {
  for (const [window, mark] of [[1_000_000, LEAD_ROTATE_TOKENS], [128_000, 83_200], [undefined, LEAD_ROTATE_TOKENS], [0, LEAD_ROTATE_TOKENS], [-1, LEAD_ROTATE_TOKENS], [Number.NaN, LEAD_ROTATE_TOKENS]] as const) {
    const { handlers, project } = makePanelSurface(t, (p) => [{ id: "window-lead", labels: seatLabels(p, "lead"), cwd: p.root, lastUsage: { contextWindowMaxTokens: window } }], `window-${window}`);
    const snap = await handlers.snapshot({ projectRoot: project.root });
    assert.ok(snap.ok, snap.ok ? "" : snap.error);
    assert.equal(snap.view.panel.seats!.lead.context!.markTokens, mark);
    assert.equal(snap.view.panel.seats!.lead.context!.usedTokens, null);
    assert.equal(snap.view.panel.seats!.lead.context!.label, "context unknown");
  }
});

test("snapshot and seat directory expose each role's model mark and context reading", async (t) => {
  const { handlers, factory, project } = makePanelSurface(t, (p) => [
    { id: "small-sup", labels: seatLabels(p, "supervisor"), cwd: p.root, lastUsage: { contextWindowUsedTokens: 60_000, contextWindowMaxTokens: 128_000 } },
    { id: "small-lead", labels: seatLabels(p, "lead"), cwd: p.root, lastUsage: { contextWindowUsedTokens: 0, contextWindowMaxTokens: 128_000 } },
    { id: "small-peer", cwd: join(p.root, "wt"), lastUsage: { contextWindowUsedTokens: 100_000, contextWindowMaxTokens: 128_000 } },
  ]);
  factory.ledger.append({ event: "contract_set", task: "T-WINDOW", workspace: join(project.root, "wt"), gate: "true", artifact: "a" });
  factory.ledger.append({ event: "claim_reported", task: "T-WINDOW", attempt: 1, sha: "s", agent: "small-peer" });
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.equal(snap.view.panel.seats!.supervisor.context!.markTokens, 102_400);
  assert.equal(snap.view.panel.seats!.supervisor.context!.usedTokens, 60_000);
  assert.equal(snap.view.panel.seats!.lead.context!.usedTokens, 0, "a reported empty context is known");
  assert.equal(snap.view.panel.seats!.peers[0]!.context!.markTokens, 102_400);
  assert.equal(snap.view.panel.seats!.peers[0]!.context!.usedTokens, 100_000);
  const directory = await handlers.seatsDirectory({});
  assert.ok(directory.ok);
  assert.deepEqual(directory.seats.map(row => [row.agentId, row.contextUsedTokens, row.markTokens]).sort(), [
    ["small-lead", 0, 83_200], ["small-peer", 100_000, 102_400], ["small-sup", 60_000, 102_400],
  ]);
});

test("snapshot and directory recover opencode context after restart from the latest assistant, preserving its window", async (t) => {
  const { handlers, project, dir, stateDir, factory, fake } = makePanelSurface(t, (p) => [{
    id: "restart-lead", labels: seatLabels(p, "lead"), cwd: p.root, provider: "opencode/moonshot/kimi-k3",
    persistence: { nativeHandle: "ses-restart" }, lastUsage: { contextWindowMaxTokens: 128_000 },
  }]);
  const path = join(dir, ".local", "share", "opencode", "opencode.db");
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, cost REAL, model TEXT)");
  db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)");
  db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("ses-restart", 1_000_000, 200_000, 500_000, 3_000_000, 400_000, 12, "{}");
  const insert = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)");
  insert.run("z-old", "ses-restart", "assistant", 1, 10, JSON.stringify({ tokens: { input: 9_000, output: 1_000, cache: { read: 150_000, write: 5_000 } } }));
  insert.run("a-new", "ses-restart", "assistant", 2, 20, JSON.stringify({ tokens: { input: 3_000, output: 2_000, reasoning: 800, cache: { read: 80_000, write: 1_000 } } }));
  insert.run("later-user", "ses-restart", "user", 3, 30, JSON.stringify({ tokens: { input: 999_999 } }));
  insert.run("later-no-usage", "ses-restart", "assistant", 4, 40, "{}");
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snap.ok, snap.ok ? "" : snap.error);
  assert.deepEqual(snap.view.panel.seats!.lead.context, { state: "used", usedTokens: 86_000, markTokens: 83_200, label: "86k / 83k", fraction: 1 });
  const directory = await handlers.seatsDirectory({});
  assert.ok(directory.ok);
  assert.equal(directory.seats[0]!.contextUsedTokens, 86_000);
  assert.equal(directory.seats[0]!.markTokens, 83_200);
  insert.run("newest-assistant", "ses-restart", "assistant", 5, 50, JSON.stringify({ tokens: { input: 3_000, output: 2_000, cache: { read: 90_000, write: 1_000 } } }));
  const fresh = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(fresh.ok);
  assert.equal(fresh.view.panel.seats!.lead.context!.usedTokens, 96_000, "WAL-only writes advance the native reading");
  const runtime = createLeadMailRuntime({ factory, stateDir, daemon: fake.daemon,
    usagePaths: { userHome: dir, stateDir }, ensureLead: input => handlers.leadEnsure(input), retireLead: input => handlers.leadRotate(input) });
  t.after(() => runtime.stop());
  writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "restart-lead" });
  await runtime.onLeadTurnEnded({ agentId: "restart-lead", outcome: { kind: "completed" }, timeline: [] });
  assert.equal(readProjectRegistration(stateDir, project.slug)?.rotationState, "handing_over", "native occupancy triggers the same mark shown by the surface");
  assert.match(fake.sent.at(-1)!.text, /handoff/i);
  db.exec("DELETE FROM session_message");
  const missing = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(missing.ok);
  assert.equal(missing.view.panel.seats!.lead.context!.label, "context unknown", "cumulative totals never replace a missing per-message reading");
});

test("panel handoff actions follow progress and retain View handover after done expires", async (t) => {
  const { handlers, stateDir, project } = makePanelSurface(t, (p) => [
    { id: "agent-sup", labels: seatLabels(p, "supervisor"), cwd: p.root },
    { id: "agent-lead", labels: seatLabels(p, "lead"), cwd: p.root },
  ]);
  const dir = join(stateDir, "projects", project.slug);
  const base = { seat: "lead", reason: "provider-change", fromLane: { provider: "pi", model: "old" }, toLane: { provider: "codex", model: "new" }, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  for (const [state, expected] of [
    [null, ["switch-model", "hand-off-now"]],
    ["scheduled", ["switch-model", "hand-off-now", "cancel"]],
    ["handing-over", ["switch-model", "hand-off-now", "replace-now"]],
    ["substitute", ["switch-model", "hand-off-now", "replace-now"]],
    ["creating-successor", ["switch-model", "hand-off-now", "replace-now"]],
    ["failed", ["switch-model", "hand-off-now", "replace-now", "retry", "cancel"]],
    ["done", ["switch-model", "hand-off-now", "view-handover"]],
  ] as const) {
    if (state) writeFileSync(join(dir, "handoff-lead.json"), JSON.stringify({ ...base, state }));
    const snapshot = await handlers.snapshot({ projectRoot: project.root });
    assert.ok(snapshot.ok);
    assert.deepEqual(snapshot.view.panel.seats!.lead.allowedActions, expected, String(state));
    if (state) {
      const progressActions = {
        scheduled: ["hand-off-now", "cancel"],
        "handing-over": ["replace-now"],
        substitute: ["replace-now"],
        "creating-successor": ["replace-now"],
        failed: ["replace-now", "retry", "cancel"],
        done: ["view-handover"],
      };
      assert.deepEqual(snapshot.view.panel.handoffs[0]?.allowedActions, progressActions[state], `independent progress ${state}`);
    }
    const directory = await handlers.seatsDirectory({});
    assert.deepEqual(directory.seats.find(s => s.agentId === "agent-lead")?.allowedActions, expected, `directory ${state}`);
  }
  writeFileSync(join(dir, "lead-handoff.md"), "The successor received these continuity notes.");
  writeFileSync(join(dir, "handoff-lead.json"), JSON.stringify({ ...base, state: "done", updatedAt: "2000-01-01T00:00:00.000Z" }));
  const snapshot = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snapshot.ok);
  assert.equal(snapshot.view.panel.seats!.lead.handoff, null);
  assert.ok(snapshot.view.panel.seats!.lead.allowedActions.includes("view-handover"));
});

test("panel Default worker inherits the individual role scope and header profiles match the applied preset", async (t) => {
  const { handlers, stateDir, project } = makePanelSurface(t);
  const initial = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(initial.ok);
  assert.equal(initial.view.version, 5);
  assert.equal(initial.view.panel.defaultWorker!.lane.scope, "machine");
  assert.equal(initial.view.panel.profile.active, null);
  assert.ok(saveLanes(stateDir, { lead: "codex/other" }, project.slug).ok);
  const leadOnly = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(leadOnly.ok);
  assert.equal(leadOnly.view.panel.defaultWorker!.lane.scope, "machine", "a Lead override does not make Worker Project-scoped");
  assert.equal(leadOnly.view.panel.seats!.lead.lane.scope, "project");
  assert.ok(saveLanes(stateDir, { worker: "codex/worker:high" }, project.slug).ok);
  const changed = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(changed.ok);
  assert.deepEqual(changed.view.panel.defaultWorker!.lane, { provider: "codex", model: "worker", thinking: "high", scope: "project" });
  const saved = await handlers.profilesSave({ name: "Owner preset", projectRoot: project.root });
  assert.ok(saved.ok);
  const applied = await handlers.profilesApply({ profileId: saved.profile.id, projectRoot: project.root });
  assert.ok(applied.ok);
  const preset = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(preset.ok);
  assert.equal(preset.view.panel.profile.active!.id, saved.profile.id);
  assert.equal(preset.view.panel.profile.list[0]!.name, "Owner preset");
  assert.equal(preset.view.panel.profile.modified, false);
});

test("Project profile save captures inherited lanes and activates the new profile without changing live seats", async (t) => {
  const { handlers, stateDir, project, fake, factory, home } = makePanelSurface(t, p => [
    { id: "profile-supervisor", labels: seatLabels(p, "supervisor"), provider: "pi", model: "running-supervisor", cwd: p.root },
    { id: "profile-lead", labels: seatLabels(p, "lead"), provider: "codex", model: "running-lead", cwd: p.root },
  ]);
  const { applyLaneProfile } = await import("../src/lanes.ts");
  const old = await handlers.profilesSave({ name: "Previous preset", projectRoot: project.root });
  assert.ok(old.ok);
  applyLaneProfile(stateDir, old.profile.id, project.slug);
  // The next save must replace recorded active metadata, not rely on a matching-profile fallback.
  const lanesPath = join(stateDir, "projects", project.slug, "lanes.json");
  writeFileSync(lanesPath, JSON.stringify({ worker: "codex/project-worker:high", watch: "pi/project-watch" }));
  const before = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(before.ok);
  assert.equal(before.view.panel.profile.modified, true);
  const lanesBefore = readFileSync(lanesPath, "utf8");
  const saved = await handlers.profilesSave({ name: "Project tuning", projectRoot: project.root });
  assert.ok(saved.ok);
  assert.deepEqual(saved.profile.lanes, {
    supervisor: "pi/zcode/glm-5.3", lead: "pi/zcode/glm-5.3", worker: "codex/project-worker:high",
    watch: "pi/project-watch", freshEyes: "pi/zcode/glm-5.3",
  });
  const restarted = createSurfaceHandlers({ factory, stateDir, home, daemon: fake.daemon });
  const snapshot = await restarted.snapshot({ projectRoot: project.root });
  assert.ok(snapshot.ok);
  assert.equal(snapshot.view.panel.profile.active?.id, saved.profile.id);
  assert.equal(snapshot.view.panel.profile.modified, false);
  assert.equal(readFileSync(lanesPath, "utf8"), lanesBefore);
  assert.deepEqual(snapshot.view.panel.seats, before.view.panel.seats);
  assert.deepEqual(fake.created, []);
  assert.deepEqual(fake.archived, []);

  assert.ok(saveLanes(stateDir, { watch: "codex/updated-watch" }, project.slug).ok);
  const modified = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(modified.ok);
  assert.equal(modified.view.panel.profile.modified, true);
  const updated = await handlers.profilesSave({ id: saved.profile.id, name: "Project tuning", projectRoot: project.root });
  assert.ok(updated.ok);
  assert.equal(updated.profile.lanes.watch, "codex/updated-watch");
  const afterUpdate = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(afterUpdate.ok);
  assert.equal(afterUpdate.view.panel.profile.active?.id, saved.profile.id);
  assert.equal(afterUpdate.view.panel.profile.modified, false);
  assert.equal(afterUpdate.view.panel.profile.list.length, 2, "updating preserves the same profile id");
  assert.deepEqual(afterUpdate.view.panel.seats, before.view.panel.seats);
  assert.deepEqual(fake.created, []);
  assert.deepEqual(fake.archived, []);
});

test("panel retains a failed standing handoff when the outgoing seat is absent", async (t) => {
  const { handlers, stateDir, project } = makePanelSurface(t);
  const dir = join(stateDir, "projects", project.slug);
  writeFileSync(join(dir, "handoff-supervisor.json"), JSON.stringify({ seat: "supervisor", reason: "owner", state: "failed", fromLane: { provider: "pi", model: "old" }, toLane: { provider: "codex", model: "new" }, failure: "provider unavailable", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
  const snapshot = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snapshot.ok);
  assert.equal(snapshot.view.panel.seats!.supervisor.handoff?.state, "failed");
  assert.deepEqual(snapshot.view.panel.seats!.supervisor.allowedActions, ["replace-now", "retry", "cancel"]);
  assert.equal(snapshot.view.panel.needsYou.find(i => i.kind === "handoff-failed")?.detail, "provider unavailable");
  const directory = await handlers.seatsDirectory({});
  assert.equal(directory.projects[0]!.needsYouCount, snapshot.view.panel.needsYou.length);
});

test("seat directory quick switches prefer active profile models, then real role history, deduplicate and survive restart", async (t) => {
  const f = makeSeatedTwinSurface(t, (p, which) => [
    { id: `lead-${which}`, labels: seatLabels(p, "lead"), provider: "codex", model: which === "a" ? "current" : "other-project", cwd: p.root, updatedAt: "2026-11-01T00:00:00Z" },
    { id: `supervisor-${which}`, labels: seatLabels(p, "supervisor"), provider: "pi", model: "supervisor-only", cwd: p.root, updatedAt: "2026-11-01T00:00:00Z" },
  ]);
  const list = f.fake.daemon.agents.list;
  let observed = "current";
  let day = 2;
  f.fake.daemon.agents.list = async options => {
    const result = await list(options);
    for (const { agent } of result.entries) if (agent.id === "lead-a") { agent.model = observed; agent.updatedAt = `2026-11-${String(day).padStart(2, "0")}T00:00:00Z`; }
    return result;
  };
  for (const model of ["used-one", "used-two", "used-three", "used-four", "used-five", "used-six", "used-seven"]) {
    observed = model; day++;
    await f.handlers.seatsDirectory({});
  }
  const saved = await f.handlers.profilesSave({ name: "Quick choices", lanes: { supervisor: "pi/preset", lead: "codex/preset-lead", worker: "pi/preset", watch: "pi/preset-watch", freshEyes: "eye.json" } });
  assert.ok(saved.ok);
  // Copy-on-Apply metadata is fixture state, preserving actual live seats for the read.
  const { applyLaneProfile } = await import("../src/lanes.ts");
  applyLaneProfile(f.stateDir, saved.profile.id, f.slugA);
  const directory = await f.handlers.seatsDirectory({});
  const quick = directory.seats.find(s => s.agentId === "lead-a")!.quickSwitchModels;
  // lead-a now runs codex/used-seven, so its own model is not offered back as a no-op switch (v0.8.2).
  assert.deepEqual(quick.map(l => `${l.provider}/${l.model}`), ["pi/preset", "codex/preset-lead", "pi/preset-watch", "codex/used-six", "codex/used-five", "codex/used-four"]);
  const b = directory.seats.find(s => s.agentId === "lead-b")!;
  assert.equal(b.quickSwitchModels[0]!.model, "used-seven", "the other Project has no applied profile and starts with role history");
  assert.ok(b.quickSwitchModels.every(l => l.model !== "supervisor-only" && !l.model.startsWith("preset")), "other roles and inactive presets are not fabricated role history");
  const fresh = createSurfaceHandlers({ factory: f.registry.root, registry: f.registry, stateDir: f.stateDir, home: f.home, daemon: f.fake.daemon });
  const restarted = await fresh.seatsDirectory({});
  assert.deepEqual(restarted.seats.find(s => s.agentId === "lead-a")!.quickSwitchModels, quick);
});

test("panel handoff list retains failed Peers without live agents and drops closed Task progress", async t => {
  const { handlers, factory, stateDir, project } = makePanelSurface(t);
  factory.setContract({ task: "T-recover", workspace: project.root, gate: "true" });
  const dir = join(stateDir, "projects", project.slug);
  const progress = { seat: "peer:T-recover", reason: "owner", state: "failed", fromLane: { provider: "pi", model: "old" }, toLane: { provider: "codex", model: "new" }, failure: "successor unavailable", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  writeFileSync(join(dir, "handoff-peer-T-recover.json"), JSON.stringify(progress));
  const snapshot = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(snapshot.ok);
  assert.deepEqual(snapshot.view.panel.handoffs, [{ ...progress, allowedActions: ["replace-now", "retry", "cancel"] }]);
  assert.deepEqual(snapshot.view.panel.seats!.peers, []);
  assert.equal(snapshot.view.panel.needsYou.filter(i => i.kind === "handoff-failed").length, 1);
  factory.ledger.append({ event: "task_closed", task: "T-recover", reason: "superseded", by: "lead" });
  const closed = await handlers.snapshot({ projectRoot: project.root });
  assert.ok(closed.ok);
  assert.deepEqual(closed.view.panel.handoffs, []);
  assert.equal(closed.view.panel.needsYou.some(i => i.kind === "handoff-failed"), false);
});

test("snapshot and global directory expose the same per-role lane, pending lane, mark, context and real handoff", async t => {
  const f = makeSeatedTwinSurface(t, (p, which) => which === "a" ? [
    { id: "sup-consistent", labels: seatLabels(p, "supervisor"), provider: "pi/old", model: "old", cwd: p.root, lastUsage: { contextWindowUsedTokens: 84000, contextWindowMaxTokens: 128000 } },
    { id: "lead-consistent", labels: seatLabels(p, "lead"), provider: "pi/old", model: "old", cwd: p.root },
    { id: "peer-consistent", labels: { seat: "agent", project: p.slug, task: "T-shared" }, provider: "pi/old", model: "old", cwd: p.root, lastUsage: { contextWindowUsedTokens: 50000, contextWindowMaxTokens: 128000 } },
  ] : []);
  const factory = f.registry.factoryForProject(f.slugA);
  factory.setContract({ task: "T-shared", workspace: f.rootA, gate: "true" });
  saveLanes(f.stateDir, { supervisor: "codex/new", worker: "codex/worker" }, f.slugA);
  const at = new Date().toISOString();
  const progress = { seat: "supervisor", reason: "provider-change", state: "handing-over", fromLane: { provider: "pi", model: "old" }, toLane: { provider: "codex", model: "new" }, startedAt: at, updatedAt: at };
  writeFileSync(join(f.stateDir, "projects", f.slugA, "handoff-supervisor.json"), JSON.stringify(progress));
  writeFileSync(join(f.stateDir, "projects", f.slugA, "handoff-peer-T-shared.json"), JSON.stringify({ ...progress, seat: "peer:T-shared", reason: "owner" }));
  const snapshot = await f.handlers.snapshot({ projectRoot: f.rootA }); assert.ok(snapshot.ok);
  const directory = await f.handlers.seatsDirectory({});
  const rows = snapshot.view.panel.seats!;
  for (const row of [rows.supervisor, rows.lead, ...rows.peers]) {
    const seat = directory.seats.find(s => s.agentId === row.agentId)!;
    for (const key of ["lane", "pendingLane", "markTokens", "context", "handoff", "allowedActions"] as const) assert.deepEqual(seat[key], row[key], `${row.role} ${key}`);
  }
  assert.deepEqual(rows.supervisor.lane, { provider: "pi", model: "old", scope: "project" });
  assert.deepEqual(rows.supervisor.pendingLane, { provider: "codex", model: "new", scope: "project" });
  assert.equal(rows.supervisor.markTokens, 102400);
  assert.equal(rows.peers[0]!.markTokens, 102400);
  assert.equal(rows.peers[0]!.lane.scope, "project");
  assert.equal(snapshot.view.panel.needsYou.some(i => i.kind === "supervisor-near-mark"), false, "an active handoff supersedes the near-mark suggestion");
  assert.equal(directory.projects.find(p => p.slug === f.slugA)!.needsYouCount, snapshot.view.panel.needsYou.length);
});

test('custom skill pack RPC round trip projects membership and resets to auto detect', async (t) => {
  const { handlers, stateDir } = makeSurface(t);
  const repo = makeTempDir(); disposeDir(t, repo);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } })); gitCommitAll(repo);
  const saved = await handlers.skillsPackSave({ name: 'Release tools', skills: ['asc-iap'] });
  assert.ok(saved.ok, JSON.stringify(saved)); if (!saved.ok) return;
  assert.equal(saved.pack.id, 'release-tools');
  const duplicate = await handlers.skillsPackSave({name: 'Release tools', skills: []});
  assert.ok(duplicate.ok); if (!duplicate.ok) return;
  assert.equal(duplicate.pack.id, 'release-tools-2');
  const updated = await handlers.skillsPackSave({id: saved.pack.id, name: 'Shipping tools', description: 'Ship safely', skills: ['research']});
  assert.ok(updated.ok); if (!updated.ok) return;
  assert.deepEqual(updated.pack.skills, ['research']);
  assert.ok((await handlers.skillsTogglePack({ projectRoot: repo, pack: saved.pack.id, enabled: true })).ok);
  let snapshot = await handlers.snapshot({ projectRoot: repo }); assert.ok(snapshot.ok); if (!snapshot.ok) return;
  assert.equal(snapshot.view.skillHub?.projectPacks.find(p => p.id === saved.pack.id)?.kind, 'custom');
  assert.ok(snapshot.view.skillHub?.projectPacks.find(p => p.id === saved.pack.id)?.enabled);
  assert.ok((await handlers.skillsPackReset({ projectRoot: repo })).ok);
  const project = resolveProject(repo); assert.ok(project.ok); if (!project.ok) return;
  assert.equal(readProjectSettings(stateDir, project.slug).skillPacks, undefined);
  assert.ok((await handlers.skillsPackDelete({ id: saved.pack.id })).ok);
  snapshot = await handlers.snapshot({ projectRoot: repo }); assert.ok(snapshot.ok); if (!snapshot.ok) return;
  assert.ok(!snapshot.view.skillHub?.projectPacks.some(p => p.id === saved.pack.id));
});

test('Skill Hub groups source skills and custom memberships with installed counts', async (t) => {
  const userHome = makeTempDir(); disposeDir(t, userHome);
  const stateDir = makeTempDir(); disposeDir(t, stateDir);
  const repo = makeTempDir(); disposeDir(t, repo); writeFileSync(join(repo, 'README.md'), '# App'); gitCommitAll(repo);
  for (const name of ['tdd', 'deploy', 'audit', 'expo-router']) {
    mkdirSync(join(userHome, '.agents/skills', name), {recursive:true});
    writeFileSync(join(userHome, '.agents/skills', name, 'SKILL.md'), '# Skill');
  }
  writeFileSync(join(userHome, '.agents/.skill-lock.json'), JSON.stringify({ version: 3, skills: {
    deploy: {source:'owner/release', sourceUrl:'https://github.com/owner/release'},
    audit: {source:'owner/release', sourceUrl:'https://github.com/owner/release'},
  }}));
  const factory = createFactory({stateDir, eyeCliProbe: () => false});
  const handlers = createSurfaceHandlers({factory, stateDir, home:join(userHome,'.paseo'), userHome, daemon:fakeDaemon([]).daemon, listPlugins:async()=>({ok:true,plugins:[]})});
  const initial = await handlers.snapshot({projectRoot:repo}); assert.ok(initial.ok); if (!initial.ok) return;
  const source = initial.view.skillHub?.projectPacks.find(p => p.label === 'owner/release');
  assert.ok(source); assert.deepEqual(source.skills, ['audit','deploy']); assert.equal(source.installedCount, 2);
  const saved = await handlers.skillsPackSave({name:'Release bundle', skills:['deploy','missing']}); assert.ok(saved.ok); if (!saved.ok) return;
  assert.ok((await handlers.skillsTogglePack({projectRoot:repo, pack: saved.pack.id, enabled:true})).ok);
  const active = await handlers.snapshot({projectRoot:repo}); assert.ok(active.ok); if (!active.ok) return;
  const custom = active.view.skillHub?.projectPacks.find(p => p.id === saved.pack.id);
  assert.equal(custom?.installedCount, 1); assert.deepEqual(custom?.skills, ['deploy','missing']);
  assert.deepEqual(active.view.skillHub?.installedSkills.find(p => p.name === 'deploy')?.packs, [source.id, saved.pack.id]);
  const peer = active.view.skillHub?.roleMatrix.find(r => r.role === 'peer')?.skills ?? [];
  assert.ok(peer.includes('deploy')); assert.ok(!peer.includes('audit')); assert.ok(!peer.includes('expo-router'));
  assert.ok((await handlers.skillsTogglePack({projectRoot:repo, pack: `  ${saved.pack.id}  `, enabled:false})).ok);
  const disabled = await handlers.snapshot({projectRoot:repo}); assert.ok(disabled.ok); if (!disabled.ok) return;
  assert.equal(disabled.view.skillHub?.projectPacks.find(p => p.id === saved.pack.id)?.enabled, false);
  const invalid = await handlers.skillsTogglePack({projectRoot:repo, pack:'../escape', enabled:true}); assert.equal(invalid.ok,false);
});

test("ADR 0061 (Wave 02): releaseSettingsRead / releaseSettingsWrite enforce Owner-only writes, resolve default branch, and drop Release requests on Rotate/Reset/mode-leave", async (t) => {
  const dir = makeTempDir("surface-release-settings-");
  disposeDir(t, dir);
  const repo = join(dir, "repo");
  const bareOrigin = join(dir, "origin.git");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "README.md"), "# Demo\n");
  gitCommitAll(repo);

  const fakeGhCalls: VaultRunnerCall[] = [];
  let ghAuthed = true;
  let ghDefaultBranch = "trunk";
  let ghPrivate = true;
  const runner: VaultRunner = async (call) => {
    if (call.command === "gh") {
      fakeGhCalls.push(call);
      if (call.args[0] === "auth" && call.args[1] === "status") {
        if (!ghAuthed) throw new Error("You are not logged into any GitHub hosts.");
        return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ active: true, login: "andrewpham", state: "success" }] } }));
      }
      if (call.args[0] === "repo" && call.args[1] === "view") {
        if (!ghAuthed) throw new Error("not logged in");
        return Buffer.from(JSON.stringify({
          nameWithOwner: "andrewpham/demo",
          isPrivate: ghPrivate,
          defaultBranchRef: { name: ghDefaultBranch },
        }));
      }
      throw new Error(`unexpected gh call: ${call.args.join(" ")}`);
    }
    return builtinVaultRunner(call);
  };

  // Helper surface with rotate wired + fake gh runner
  const { stateDir, factory, handlers } = makeRotateSurface(t, [], { vaultRunner: runner });
  const project = resolveProject(repo);
  assert.ok(project.ok);
  if (!project.ok) return;
  writeProjectRegistration(stateDir, project.slug, { root: project.root });

  // 1. No origin: reads as mode "off", origin null ("not on GitHub"), resolvedBranch = checked-out branch
  const checkedOut = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const noOrigin = await handlers.releaseSettingsRead({ projectRoot: repo });
  assert.ok(noOrigin.ok, JSON.stringify(noOrigin));
  assert.equal(noOrigin.settings.mode, "off");
  assert.equal(noOrigin.settings.origin, null);
  assert.equal(noOrigin.settings.resolvedBranch, checkedOut);
  assert.deepEqual(noOrigin.settings.branchCandidates, []);
  assert.equal(noOrigin.settings.lastRelease, null);
  assert.equal(noOrigin.settings.gh.authenticated, true);

  // 2. Add origin bare repo with branches main and trunk: defaultBranchRef ("trunk") wins over checked-out branch
  execFileSync("git", ["init", "--bare", bareOrigin], { stdio: "pipe" });
  execFileSync("git", ["remote", "add", "origin", bareOrigin], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["push", "origin", `HEAD:refs/heads/${checkedOut}`], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["push", "origin", "HEAD:refs/heads/trunk"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["fetch", "origin"], { cwd: repo, stdio: "pipe" });

  const withOrigin = await handlers.releaseSettingsRead({ projectRoot: repo });
  assert.ok(withOrigin.ok, JSON.stringify(withOrigin));
  assert.equal(withOrigin.settings.origin?.slug, "andrewpham/demo");
  assert.equal(withOrigin.settings.origin?.visibility, "private");
  assert.equal(withOrigin.settings.defaultBranch, "trunk");
  assert.equal(withOrigin.settings.resolvedBranch, "trunk");
  assert.ok(withOrigin.settings.branchCandidates.includes("trunk"));
  assert.ok(withOrigin.settings.branchCandidates.includes(checkedOut));

  // 3. Stamped seat is refused seat-cannot-grant and changes nothing
  for (const seat of ["supervisor", "lead", "agent"]) {
    const refused = await handlers.releaseSettingsWrite({ projectRoot: repo, mode: "auto" }, { seat });
    assert.ok(!refused.ok);
    assert.equal(refused.code, "seat-cannot-grant");
    assert.equal(readReleaseSettings(stateDir, project.slug).mode, "off");
  }

  // 4. Owner write persists mode + branch + updatedAt
  const written = await handlers.releaseSettingsWrite({ projectRoot: repo, mode: "on-request", branch: checkedOut });
  assert.ok(written.ok, JSON.stringify(written));
  assert.equal(written.settings.mode, "on-request");
  assert.equal(written.settings.branch, checkedOut);
  assert.equal(written.settings.resolvedBranch, checkedOut);
  assert.ok(written.settings.updatedAt !== null);

  // 5. Pending Release request survives Rotate seats? NO — Rotate drops request, keeps settings!
  setReleaseRequest(stateDir, project.slug, { version: "0.14.0", requestedAt: "2026-11-18T12:00:00.000Z" });
  const rotated = await handlers.projectRotate({ projectRoot: repo });
  assert.ok(rotated.ok, JSON.stringify(rotated));
  assert.equal(readReleaseRequest(stateDir, project.slug), undefined, "Rotate seats drops Release request");
  assert.equal(readReleaseSettings(stateDir, project.slug).mode, "on-request", "Rotate seats keeps Release settings");
  assert.equal(readReleaseSettings(stateDir, project.slug).branch, checkedOut);

  // 6. Leaving on-request drops pending request
  setReleaseRequest(stateDir, project.slug, { version: "0.15.0", requestedAt: "2026-11-18T12:01:00.000Z" });
  const leftOnRequest = await handlers.releaseSettingsWrite({ projectRoot: repo, mode: "auto" });
  assert.ok(leftOnRequest.ok, JSON.stringify(leftOnRequest));
  assert.equal(leftOnRequest.droppedPendingRequest, true);
  assert.equal(readReleaseRequest(stateDir, project.slug), undefined);

  // 7. Project reset drops pending request and keeps Release settings
  setReleaseRequest(stateDir, project.slug, { requestedAt: "2026-11-18T12:02:00.000Z" });
  const reset = await handlers.projectReset({ projectRoot: repo });
  assert.ok(reset.ok, JSON.stringify(reset));
  assert.equal(readReleaseRequest(stateDir, project.slug), undefined, "Project reset drops Release request");
  assert.equal(readReleaseSettings(stateDir, project.slug).mode, "auto", "Project reset keeps Release settings");

  // 8. Unauthenticated gh degrades gracefully to checked-out branch
  ghAuthed = false;
  clearGhAuthCache();
  await handlers.releaseSettingsWrite({ projectRoot: repo, branch: null });
  const unauthedRead = await handlers.releaseSettingsRead({ projectRoot: repo });
  assert.ok(unauthedRead.ok, JSON.stringify(unauthedRead));
  assert.equal(unauthedRead.settings.gh.authenticated, false);
  assert.equal(unauthedRead.settings.resolvedBranch, checkedOut);
});

test("githubPublishPreflight & githubPublish enforce Owner-only seat check, public typed-name, sensitive-file scan & override, and gh repo create with zero Ledger events", async (t) => {
  const rootParent = makeTempDir("gh-publish-parent-");
  disposeDir(t, rootParent);
  const repo = join(rootParent, "cool-widget");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "README.md"), "# Cool Widget\n");
  writeFileSync(join(repo, ".env"), "SECRET=1\n");
  writeFileSync(join(repo, "key.pem"), "PEM\n");
  writeFileSync(join(repo, "AuthKey.p8"), "P8\n");
  writeFileSync(join(repo, "app.keystore"), "KS\n");
  writeFileSync(join(repo, "id_rsa"), "RSA\n");
  writeFileSync(join(repo, "google-services.json"), "{}\n");
  writeFileSync(join(repo, "GoogleService-Info.plist"), "<plist/>\n");
  writeFileSync(join(repo, ".env.untracked"), "UNTRACKED=1\n");
  execFileSync("git", ["init"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repo });
  execFileSync("git", ["add", "README.md", ".env", "key.pem", "AuthKey.p8", "app.keystore", "id_rsa", "google-services.json", "GoogleService-Info.plist"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });

  const project = resolveProject(repo);
  assert.ok(project.ok);
  if (!project.ok) return;

  let ghInstalled = true;
  let ghAuthed = true;
  const ghCalls: string[][] = [];
  clearGhAuthCache();

  const { stateDir, factory, handlers } = makeRotateSurface(t, [], {
    vaultRunner: async (call: VaultRunnerCall) => {
      if (call.command === "gh") {
        ghCalls.push([...call.args]);
        if (!ghInstalled) {
          const err = new Error("spawn gh ENOENT") as Error & { code?: string };
          err.code = "ENOENT";
          throw err;
        }
        if (call.args[0] === "auth" && call.args[1] === "status") {
          if (!ghAuthed) throw new Error("not logged in");
          return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ active: true, login: "octo", state: "success" }] } }));
        }
        if (call.args[0] === "api" && call.args[1] === "user") {
          return Buffer.from("octo\n");
        }
        if (call.args[0] === "api" && call.args[1] === "user/orgs") {
          return Buffer.from("acme-org\n");
        }
        if (call.args[0] === "repo" && call.args[1] === "create") {
          const targetSlug = call.args[2]!;
          execFileSync("git", ["remote", "add", "origin", `https://github.com/${targetSlug}.git`], { cwd: repo, stdio: "pipe" });
          return Buffer.from(`https://github.com/${targetSlug}\n`);
        }
        if (call.args[0] === "repo" && call.args[1] === "view") {
          return Buffer.from(JSON.stringify({ nameWithOwner: "acme-org/cool-widget", isPrivate: true, defaultBranchRef: { name: "main" } }));
        }
      }
      return builtinVaultRunner(call);
    },
  });
  writeProjectRegistration(stateDir, project.slug, { root: project.root });

  // 1. Preflight discovers owners, folder basename, and tracked sensitive files (excluding untracked)
  const pre = await (handlers as any).githubPublishPreflight({ projectRoot: repo });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.equal(pre.originPresent, false);
  assert.equal(pre.gh.authenticated, true);
  assert.deepEqual(pre.owners, ["octo", "acme-org"]);
  assert.equal(pre.defaultOwner, "octo");
  assert.equal(pre.defaultName, "cool-widget");
  assert.deepEqual([...pre.sensitiveFiles].sort(), [
    ".env",
    "AuthKey.p8",
    "GoogleService-Info.plist",
    "app.keystore",
    "google-services.json",
    "id_rsa",
    "key.pem",
  ].sort());
  assert.equal(pre.sensitiveFiles.includes(".env.untracked"), false);
  assert.match(pre.commitHistoryNotScannedNote, /not scanned/i);

  // 2. Seat caller is refused with seat-cannot-publish
  for (const seat of ["supervisor", "lead", "agent"] as const) {
    const denied = await (handlers as any).githubPublish({
      projectRoot: repo,
      owner: "octo",
      name: "cool-widget",
      visibility: "private",
      allowSensitiveFiles: true,
      seat,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "seat-cannot-publish");
  }

  // 3. Unauthenticated gh is refused loudly
  ghAuthed = false;
  clearGhAuthCache();
  const unauthed = await (handlers as any).githubPublish({
    projectRoot: repo,
    owner: "octo",
    name: "cool-widget",
    visibility: "private",
    allowSensitiveFiles: true,
  });
  assert.equal(unauthed.ok, false);
  assert.equal(unauthed.code, "gh-unauthenticated");
  ghAuthed = true;
  clearGhAuthCache();

  // 4. Sensitive files present without override is refused on Public publish
  const blockedSensitive = await (handlers as any).githubPublish({
    projectRoot: repo,
    owner: "acme-org",
    name: "cool-widget",
    visibility: "public",
    confirmPublicName: "cool-widget",
  });
  assert.equal(blockedSensitive.ok, false);
  assert.equal(blockedSensitive.code, "sensitive-files-present");

  // 5. Public visibility without typed-name confirmation is refused server-side
  const blockedPublic = await (handlers as any).githubPublish({
    projectRoot: repo,
    owner: "acme-org",
    name: "cool-widget",
    visibility: "public",
    confirmPublicName: "wrong-name",
    allowSensitiveFiles: true,
  });
  assert.equal(blockedPublic.ok, false);
  assert.equal(blockedPublic.code, "public-confirmation-required");

  // 6. Private publish executes gh repo create ... --description --source=<root> --remote=origin --push without needing sensitive override and appends NO Ledger events
  const eventsBefore = factory.ledger.events.length;
  const published = await (handlers as any).githubPublish({
    projectRoot: repo,
    owner: "acme-org",
    name: "cool-widget",
    description: "Small demo widget",
    visibility: "private",
  });
  assert.equal(published.ok, true, JSON.stringify(published));
  assert.equal(published.slug, "acme-org/cool-widget");
  assert.equal(published.visibility, "private");
  assert.equal(published.url, "https://github.com/acme-org/cool-widget");
  assert.equal(published.settings.origin.slug, "acme-org/cool-widget");
  const createCmd = ghCalls.find((args) => args[0] === "repo" && args[1] === "create");
  assert.ok(createCmd !== undefined);
  assert.ok(createCmd.includes("acme-org/cool-widget"));
  assert.ok(createCmd.includes("--private"));
  const descIdx = createCmd.indexOf("--description");
  assert.ok(descIdx !== -1 && createCmd[descIdx + 1] === "Small demo widget");
  assert.ok(createCmd.some((a) => a.startsWith("--source=")));
  assert.ok(createCmd.includes("--remote=origin"));
  assert.ok(createCmd.includes("--push"));
  assert.equal(factory.ledger.events.length, eventsBefore, "GitHub publish writes no Ledger event");

  // 7. Re-publishing once origin exists refuses origin-already-configured
  const already = await (handlers as any).githubPublish({
    projectRoot: repo,
    owner: "acme-org",
    name: "cool-widget",
    visibility: "private",
    allowSensitiveFiles: true,
  });
  assert.equal(already.ok, false);
  assert.equal(already.code, "origin-already-configured");
});

function makeBrowseSurface(t: TestContext, onStateChange?: (event: { handler: string }) => void) {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const paseoHome = join(userHome, ".paseo");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  mkdirSync(userHome, { recursive: true });
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home: paseoHome,
    userHome,
    daemon: fakeDaemon([]).daemon,
    ...(onStateChange === undefined ? {} : { onStateChange }),
  });
  return { userHome, factory, handlers };
}

test("onboarding.browse: omitted or empty path defaults to $HOME, lists sorted visible subdirectories with gitRepo hints, and is read-only", async (t) => {
  const stateChanges: string[] = [];
  const { userHome, factory, handlers } = makeBrowseSurface(t, (event) => { stateChanges.push(event.handler); });
  mkdirSync(join(userHome, "zeta-app"), { recursive: true });
  mkdirSync(join(userHome, "AlphaRepo", ".git"), { recursive: true });
  mkdirSync(join(userHome, ".hidden-dir"), { recursive: true });
  writeFileSync(join(userHome, "notes.txt"), "hi");
  const expectedHome = realpathSync(userHome);
  const eventsBefore = factory.ledger.events.length;

  const omitted = await handlers.onboardingBrowse({});
  assert.ok(omitted.ok, omitted.ok ? "" : omitted.error);
  assert.equal(omitted.home, expectedHome);
  assert.equal(omitted.path, expectedHome);
  assert.equal(omitted.parent, dirname(expectedHome));
  assert.deepEqual(omitted.entries, [
    { name: "AlphaRepo", path: join(expectedHome, "AlphaRepo"), gitRepo: true },
    { name: "zeta-app", path: join(expectedHome, "zeta-app"), gitRepo: false },
  ]);

  const empty = await handlers.onboardingBrowse({ path: "   " });
  assert.ok(empty.ok, empty.ok ? "" : empty.error);
  assert.equal(empty.path, expectedHome);
  assert.deepEqual(empty.entries, omitted.entries);
  assert.deepEqual(stateChanges, [], "onboardingBrowse is read-only and never triggers onStateChange");
  assert.equal(factory.ledger.events.length, eventsBefore, "onboardingBrowse writes no ledger events");
});

test("onboarding.browse: normalizes ~ paths, traverses subdirectories and parents cleanly up to filesystem root", async (t) => {
  const { userHome, handlers } = makeBrowseSurface(t);
  const nested = join(userHome, "workspace", "nested-repo");
  mkdirSync(join(nested, ".git"), { recursive: true });
  const expectedHome = realpathSync(userHome);
  const expectedWorkspace = realpathSync(join(userHome, "workspace"));

  const tildeOnly = await handlers.onboardingBrowse({ path: "~" });
  assert.ok(tildeOnly.ok, tildeOnly.ok ? "" : tildeOnly.error);
  assert.equal(tildeOnly.path, expectedHome);

  const tildeSlash = await handlers.onboardingBrowse({ path: "~/" });
  assert.ok(tildeSlash.ok, tildeSlash.ok ? "" : tildeSlash.error);
  assert.equal(tildeSlash.path, expectedHome);

  const tildeSub = await handlers.onboardingBrowse({ path: "~/workspace" });
  assert.ok(tildeSub.ok, tildeSub.ok ? "" : tildeSub.error);
  assert.equal(tildeSub.path, expectedWorkspace);
  assert.equal(tildeSub.parent, expectedHome);
  assert.deepEqual(tildeSub.entries, [
    { name: "nested-repo", path: join(expectedWorkspace, "nested-repo"), gitRepo: true },
  ]);

  // Parent traversal back to home, and quick jump to filesystem root where parent is null.
  assert.ok(tildeSub.parent !== null);
  const backHome = await handlers.onboardingBrowse({ path: tildeSub.parent });
  assert.ok(backHome.ok, backHome.ok ? "" : backHome.error);
  assert.equal(backHome.path, expectedHome);

  const rootDir = await handlers.onboardingBrowse({ path: "/" });
  assert.ok(rootDir.ok, rootDir.ok ? "" : rootDir.error);
  assert.equal(rootDir.path, "/");
  assert.equal(rootDir.parent, null);
  assert.ok(Array.isArray(rootDir.entries));
});

test("onboarding.browse: returns structured Failure for missing, non-directory, and unreadable paths", async (t) => {
  const { userHome, handlers } = makeBrowseSurface(t);
  const filePath = join(userHome, "file.txt");
  writeFileSync(filePath, "hello");
  const lockedDir = join(userHome, "locked");
  mkdirSync(lockedDir, { recursive: true });

  const missing = await handlers.onboardingBrowse({ path: join(userHome, "does-not-exist") });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "missing-directory");
  assert.match(missing.error, /does not exist/i);

  const notDir = await handlers.onboardingBrowse({ path: filePath });
  assert.equal(notDir.ok, false);
  assert.equal(notDir.code, "not-a-directory");
  assert.match(notDir.error, /not a folder/i);

  if (process.getuid?.() !== 0) {
    chmodSync(lockedDir, 0o000);
    try {
      const unreadable = await handlers.onboardingBrowse({ path: lockedDir });
      assert.equal(unreadable.ok, false);
      assert.equal(unreadable.code, "unreadable-directory");
      assert.match(unreadable.error, /cannot be read/i);
    } finally {
      chmodSync(lockedDir, 0o755);
    }
  }
});

// ---- ADR 0065: async onboarding run (factory.onboarding.start + factory.onboarding.status) ----

test("onboarding.start & status: RPC schemas and read-only status baseline", async (t) => {
  const {
    OnboardingPhaseSchema,
    OnboardingRunSchema,
    onboardingStart,
    onboardingStatus,
    onboardingCommit,
    supervisorStart,
  } = await import("../plugin/shared/rpc.ts");
  assert.equal(onboardingStart.name, "factory.onboarding.start");
  assert.equal(onboardingStatus.name, "factory.onboarding.status");
  assert.equal(onboardingCommit.input.safeParse({ folder: "/tmp/p", directive: "hi" }).success, true);
  assert.equal(supervisorStart.input.safeParse({ projectRoot: "/tmp/p", directive: "hi" }).success, true);
  assert.equal(onboardingStart.input.safeParse({ folder: "/tmp/p", directive: "hi", initGit: true }).success, true);
  assert.equal(
    OnboardingPhaseSchema.safeParse({
      id: "checking",
      label: "Checking folder & preconditions",
      status: "done",
      startedAt: "2026-11-20T00:00:00.000Z",
      finishedAt: "2026-11-20T00:00:00.000Z",
      error: null,
    }).success,
    true,
  );
  assert.equal(
    OnboardingRunSchema.safeParse({
      runId: "run-1",
      folder: "/tmp/p",
      status: "running",
      phases: [],
      startedAt: "2026-11-20T00:00:00.000Z",
      updatedAt: "2026-11-20T00:00:00.000Z",
      result: null,
      error: null,
      errorCode: null,
    }).success,
    true,
  );

  const project = makeProject(t, "status-baseline");
  const stateChanges: Array<{ handler: string }> = [];
  const base = makeSurface(t, []);
  const handlers = createSurfaceHandlers({
    factory: base.factory,
    stateDir: base.stateDir,
    home: base.home,
    daemon: base.fake.daemon,
    onStateChange: (event) => stateChanges.push(event),
  });

  const missingTarget = await handlers.onboardingStatus({});
  assert.equal(missingTarget.ok, false);
  assert.equal(missingTarget.code, "missing-target");

  const byFolder = await handlers.onboardingStatus({ folder: project.root });
  assert.deepEqual(byFolder, { ok: true, run: null });
  const byRunId = await handlers.onboardingStatus({ runId: "no-such-run" });
  assert.deepEqual(byRunId, { ok: true, run: null });
  assert.deepEqual(stateChanges, [], "onboardingStatus is read-only and never triggers onStateChange");
});

test("onboarding.start: refuses invalid setups synchronously with zero disk writes or progress emissions", async (t) => {
  const { symlinkSync } = await import("node:fs");
  const base = makeSurface(t, []);
  const changes: Array<{ handler: string; projectSlug?: string; projectRoot?: string }> = [];
  const makeTracked = (agents: FakeAgent[] = []) => {
    const s = makeSurface(t, agents);
    const tracked = createSurfaceHandlers({
      factory: s.factory,
      stateDir: s.stateDir,
      home: s.home,
      daemon: s.fake.daemon,
      onStateChange: (e) => changes.push(e),
    });
    return { ...s, tracked };
  };

  // 1. missing-directory
  const missingSurface = makeTracked();
  const missing = await missingSurface.tracked.onboardingStart({ folder: join(missingSurface.dir, "missing") });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "missing-directory");
  assert.equal(changes.some((e) => e.handler === "onboarding.progress"), false);

  // 2. not-a-git-repo (plain folder without initGit)
  const plainSurface = makeTracked();
  const plainFolder = join(plainSurface.dir, "plain-folder");
  mkdirSync(plainFolder, { recursive: true });
  const notGit = await plainSurface.tracked.onboardingStart({ folder: plainFolder });
  assert.equal(notGit.ok, false);
  assert.equal(notGit.code, "not-a-git-repo");
  assert.equal(existsSync(join(plainFolder, ".git")), false);
  assert.deepEqual(listProjectRegistrations(plainSurface.stateDir), []);
  assert.equal(plainSurface.fake.created.length, 0);
  assert.equal(changes.some((e) => e.handler === "onboarding.progress"), false);

  // 3. lead-live
  const withLead = makeProject(t, "start-lead-live");
  const leadSurface = makeTracked([{ id: "lead-1", labels: { seat: "lead", project: withLead.slug }, title: "Lead", cwd: withLead.root }]);
  const leadRefused = await leadSurface.tracked.onboardingStart({ folder: withLead.root, models: { worker: "pi/zai/glm-5.3" } });
  assert.equal(leadRefused.ok, false);
  assert.equal(leadRefused.code, "lead-live");
  assert.equal(readProjectRegistration(leadSurface.stateDir, withLead.slug), undefined);
  assert.equal(existsSync(lanesPath(join(leadSurface.stateDir, "projects", withLead.slug))), false);
  assert.equal(leadSurface.fake.created.length, 0);
  assert.equal(changes.some((e) => e.handler === "onboarding.progress"), false);

  // 4. supervisor-live
  const withSup = makeProject(t, "start-sup-live");
  const supSurface = makeTracked([{ id: "sup-1", labels: { seat: "supervisor", project: withSup.slug }, title: "Supervisor", cwd: withSup.root }]);
  const supRefused = await supSurface.tracked.onboardingStart({ folder: withSup.root });
  assert.equal(supRefused.ok, false);
  assert.equal(supRefused.code, "supervisor-live");
  assert.equal(supSurface.fake.created.length, 0);
  assert.equal(changes.some((e) => e.handler === "onboarding.progress"), false);

  // 5. profile-not-found
  const missingProfileProj = makeProject(t, "start-missing-profile");
  const profileSurface = makeTracked();
  const profileRefused = await profileSurface.tracked.onboardingStart({ folder: missingProfileProj.root, profileId: "does-not-exist" });
  assert.equal(profileRefused.ok, false);
  assert.equal(profileRefused.code, "profile-not-found");
  assert.equal(readProjectRegistration(profileSurface.stateDir, missingProfileProj.slug), undefined);
  assert.equal(profileSurface.fake.created.length, 0);
  assert.equal(changes.some((e) => e.handler === "onboarding.progress"), false);

  // 6. invalid-lane
  const badLaneProj = makeProject(t, "start-bad-lane");
  const laneSurface = makeTracked();
  const laneRefused = await laneSurface.tracked.onboardingStart({ folder: badLaneProj.root, models: { lead: "not a lane" } });
  assert.equal(laneRefused.ok, false);
  assert.equal(laneRefused.code, "invalid-lane");
  assert.equal(readProjectRegistration(laneSurface.stateDir, badLaneProj.slug), undefined);
  assert.equal(laneSurface.fake.created.length, 0);
  assert.equal(changes.some((e) => e.handler === "onboarding.progress"), false);

  // Clean up unused base symlink import check
  assert.equal(typeof symlinkSync, "function");
  assert.ok(base.stateDir);
});

test("onboarding.start: minimal git folder executes applicable phases asynchronously, emits onboarding.progress, and resolves status by runId or canonical folder", async (t) => {
  const { symlinkSync } = await import("node:fs");
  const project = makeProject(t, "start-minimal-async");
  const base = makeSurface(t, []);
  const symlinkPath = join(base.dir, "minimal-link");
  symlinkSync(project.root, symlinkPath);

  let releaseCreate: (value: { id: string }) => void = () => {};
  let createCalls = 0;
  const origCreate = base.fake.daemon.agents.create;
  base.fake.daemon.agents.create = async (options) => {
    createCalls += 1;
    await new Promise<{ id: string }>((resolve) => {
      releaseCreate = async (val) => {
        const res = await origCreate(options);
        resolve(res ?? val);
      };
    });
    return { id: `agent-created-${createCalls}` };
  };

  const progressEvents: Array<{ handler: string; projectSlug?: string; projectRoot?: string }> = [];
  const handlers = createSurfaceHandlers({
    factory: base.factory,
    stateDir: base.stateDir,
    home: base.home,
    daemon: base.fake.daemon,
    onStateChange: (event) => {
      if (event.handler === "onboarding.progress") progressEvents.push(event);
    },
  });

  const started = await handlers.onboardingStart({ folder: symlinkPath });
  assert.ok(started.ok, started.ok ? "" : started.error);
  assert.equal(started.run.status, "running");
  assert.equal(started.run.folder, project.root, "folder is canonicalized");
  assert.deepEqual(
    started.run.phases.map((p) => p.id),
    ["checking", "register-and-lanes", "start-supervisor"],
    "minimal git repo omits init-git and open-design",
  );
  assert.equal(started.run.phases[0]!.status, "done");

  // Wait until background runner reaches start-supervisor (agents.create is pending).
  const deadline = Date.now() + 2_000;
  while (createCalls === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(createCalls, 1, "start-supervisor has started agents.create");

  const midById = await handlers.onboardingStatus({ runId: started.run.runId });
  assert.ok(midById.ok && midById.run !== null);
  assert.equal(midById.run.status, "running");
  assert.equal(midById.run.phases.find((p) => p.id === "register-and-lanes")?.status, "done");
  assert.equal(midById.run.phases.find((p) => p.id === "start-supervisor")?.status, "running");

  const midBySymlink = await handlers.onboardingStatus({ folder: symlinkPath });
  assert.ok(midBySymlink.ok && midBySymlink.run !== null);
  assert.equal(midBySymlink.run.runId, started.run.runId);

  // Release Supervisor creation and wait for run completion.
  releaseCreate({ id: "agent-created-1" });
  const doneDeadline = Date.now() + 2_000;
  let finalRun = midById.run;
  while (finalRun.status === "running" && Date.now() < doneDeadline) {
    await new Promise((r) => setTimeout(r, 10));
    const poll = await handlers.onboardingStatus({ runId: started.run.runId });
    if (poll.ok && poll.run) finalRun = poll.run;
  }

  assert.equal(finalRun.status, "succeeded");
  assert.deepEqual(
    finalRun.phases.map((p) => p.status),
    ["done", "done", "done"],
  );
  assert.ok(finalRun.result !== null);
  assert.equal(finalRun.result.projectRoot, project.root);
  assert.equal(finalRun.result.slug, project.slug);
  assert.equal(finalRun.result.bootstrapped, false);
  assert.equal(finalRun.result.agentId, "agent-created-1");
  assert.equal(readProjectRegistration(base.stateDir, project.slug)?.supervisor, "agent-created-1");
  assert.ok(progressEvents.length >= 3, "emitted onboarding.progress across run creation, phase transitions, and completion");
  assert.ok(progressEvents.every((e) => e.projectRoot === project.root));
});

test("onboarding.start: full non-git setup runs all 5 server phases (init-git, register-and-lanes, open-design, start-supervisor) in order", async (t) => {
  const { readLaneProfilesFile, saveLaneProfile } = await import("../plugin/server/core/lanes.ts");
  const base = makeSurface(t, []);
  const folder = join(base.dir, "full-greenfield");
  mkdirSync(folder, { recursive: true });
  makeOpenDesignSource(t, base.dir, "owner-design", "Owner screens");
  saveLaneProfile(base.stateDir, {
    id: "fast",
    name: "Fast",
    lanes: {
      supervisor: "claude/claude-sonnet-4-6",
      lead: "codex/gpt-5.4:low",
      worker: "opencode/glm-5.1",
      watch: "claude/claude-haiku-4-5",
      freshEyes: "claude/claude-sonnet-4-6",
    },
  });

  const progressEvents: Array<{ handler: string; projectRoot?: string }> = [];
  const handlers = createSurfaceHandlers({
    factory: base.factory,
    stateDir: base.stateDir,
    home: base.home,
    daemon: base.fake.daemon,
    onStateChange: (event) => {
      if (event.handler === "onboarding.progress") progressEvents.push(event);
    },
  });

  const started = await handlers.onboardingStart({
    folder,
    initGit: true,
    profileId: "fast",
    models: { supervisor: "claude/claude-opus-4-8:high" },
    openDesignProjectId: "owner-design",
    directive: "Build from Open Design.",
  });
  assert.ok(started.ok, started.ok ? "" : started.error);
  assert.deepEqual(
    started.run.phases.map((p) => [p.id, p.label, p.status]),
    [
      ["checking", "Checking folder & preconditions", "done"],
      ["init-git", "Initialising Git repository", "running"],
      ["register-and-lanes", "Registering Project & saving model lanes", "pending"],
      ["open-design", "Linking Open Design", "pending"],
      ["start-supervisor", "Starting Supervisor", "pending"],
    ],
  );

  const deadline = Date.now() + 3_000;
  let current = started.run;
  while (current.status === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
    const poll = await handlers.onboardingStatus({ runId: started.run.runId });
    if (poll.ok && poll.run) current = poll.run;
  }

  assert.equal(current.status, "succeeded");
  assert.deepEqual(
    current.phases.map((p) => p.status),
    ["done", "done", "done", "done", "done"],
  );
  assert.ok(current.phases.every((p) => p.startedAt !== null && p.finishedAt !== null && p.error === null));
  assert.ok(current.result !== null);
  assert.equal(current.result.bootstrapped, true);
  assert.equal(existsSync(join(folder, ".git")), true);
  assert.equal(existsSync(join(folder, "design", "index.html")), true);
  const lanes = loadLanes(base.stateDir, current.result.slug);
  assert.ok(lanes.ok);
  assert.equal(lanes.lanes.supervisor, "claude/claude-opus-4-8:high");
  assert.equal(lanes.lanes.watch, "claude/claude-haiku-4-5");
  assert.equal(readLaneProfilesFile(base.stateDir).activeProfileByScope?.[current.result.slug], "fast");
  assert.equal(base.fake.sent.length, 1);
  assert.ok(base.fake.sent[0]!.text.endsWith("Build from Open Design."));
  // 1 initial + 3 transitions + 1 succeeded = 5 progress events
  assert.equal(progressEvents.length, 5);
  assert.ok(progressEvents.every((e) => e.projectRoot === current.result!.projectRoot));
});

test("onboarding.start: enforces per-folder single-flight across concurrent and symlinked calls", async (t) => {
  const { symlinkSync } = await import("node:fs");
  const project = makeProject(t, "start-single-flight");
  const base = makeSurface(t, []);
  const symlinkPath = join(base.dir, "sf-link");
  symlinkSync(project.root, symlinkPath);

  let releaseCreate: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseCreate = resolve; });
  let createCalls = 0;
  const origCreate = base.fake.daemon.agents.create;
  base.fake.daemon.agents.create = async (options) => {
    createCalls += 1;
    await gate;
    return origCreate(options);
  };

  const [first, second] = await Promise.all([
    base.handlers.onboardingStart({ folder: project.root }),
    base.handlers.onboardingStart({ folder: symlinkPath }),
  ]);
  assert.ok(first.ok, first.ok ? "" : first.error);
  assert.ok(second.ok, second.ok ? "" : second.error);
  assert.equal(second.run.runId, first.run.runId, "concurrent calls return the same single-flight run");

  const deadline = Date.now() + 2_000;
  while (createCalls === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(createCalls, 1);

  const third = await base.handlers.onboardingStart({ folder: symlinkPath });
  assert.ok(third.ok, third.ok ? "" : third.error);
  assert.equal(third.run.runId, first.run.runId, "in-flight call via symlink re-attaches to existing active run");
  assert.equal(third.run.status, "running");

  releaseCreate();
  let finalRun = third.run;
  const doneDeadline = Date.now() + 2_000;
  while (finalRun.status === "running" && Date.now() < doneDeadline) {
    await new Promise((r) => setTimeout(r, 10));
    const poll = await base.handlers.onboardingStatus({ runId: first.run.runId });
    if (poll.ok && poll.run) finalRun = poll.run;
  }
  assert.equal(finalRun.status, "succeeded");
  assert.equal(createCalls, 1, "only one Supervisor is created");
});

test("onboarding.start: partial failures retain completed phases as done and support idempotent retry", async (t) => {
  // 1. open-design failure after register-and-lanes succeeded, then retry with valid design
  const projA = makeProject(t, "start-partial-od");
  const fA = makeSurface(t, []);
  makeOpenDesignSource(t, fA.dir, "owner-design", "Owner screens");

  const failOdStart = await fA.handlers.onboardingStart({
    folder: projA.root,
    openDesignProjectId: "missing-design",
  });
  assert.ok(failOdStart.ok);

  const waitForRun = async (handlers: typeof fA.handlers, runId: string) => {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const poll = await handlers.onboardingStatus({ runId });
      assert.ok(poll.ok && poll.run !== null);
      if (poll.run.status !== "running") return poll.run;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`run ${runId} did not settle`);
  };

  const failedOd = await waitForRun(fA.handlers, failOdStart.run.runId);
  assert.equal(failedOd.status, "failed");
  assert.equal(failedOd.errorCode, "open-design-failed");
  assert.match(failedOd.error ?? "", /Open Design/);
  assert.deepEqual(
    failedOd.phases.map((p) => [p.id, p.status]),
    [
      ["checking", "done"],
      ["register-and-lanes", "done"],
      ["open-design", "failed"],
      ["start-supervisor", "pending"],
    ],
  );
  assert.ok(failedOd.phases[2]!.error !== null);
  assert.ok(readProjectRegistration(fA.stateDir, projA.slug) !== undefined, "Project remains registered");
  assert.equal(fA.fake.created.length, 0);

  const retryOdStart = await fA.handlers.onboardingStart({
    folder: projA.root,
    openDesignProjectId: "owner-design",
  });
  assert.ok(retryOdStart.ok);
  assert.notEqual(retryOdStart.run.runId, failOdStart.run.runId);
  const succeededOd = await waitForRun(fA.handlers, retryOdStart.run.runId);
  assert.equal(succeededOd.status, "succeeded");
  assert.deepEqual(
    succeededOd.phases.map((p) => p.status),
    ["done", "done", "done", "done"],
  );
  const latestByFolder = await fA.handlers.onboardingStatus({ folder: projA.root });
  assert.ok(latestByFolder.ok && latestByFolder.run !== null);
  assert.equal(latestByFolder.run.runId, retryOdStart.run.runId);
  assert.equal(latestByFolder.run.status, "succeeded");

  // 2. start-supervisor failure after register-and-lanes succeeded, then retry cleanly
  const projB = makeProject(t, "start-partial-sup");
  const fB = makeSurface(t, []);
  const origCreate = fB.fake.daemon.agents.create;
  let shouldFailCreate = true;
  fB.fake.daemon.agents.create = async (options) => {
    if (shouldFailCreate) throw new Error("provider temporarily unavailable");
    return origCreate(options);
  };

  const failSupStart = await fB.handlers.onboardingStart({ folder: projB.root });
  assert.ok(failSupStart.ok);
  const failedSup = await waitForRun(fB.handlers, failSupStart.run.runId);
  assert.equal(failedSup.status, "failed");
  assert.match(failedSup.error ?? "", /provider temporarily unavailable/);
  assert.deepEqual(
    failedSup.phases.map((p) => [p.id, p.status]),
    [
      ["checking", "done"],
      ["register-and-lanes", "done"],
      ["start-supervisor", "failed"],
    ],
  );
  assert.ok(readProjectRegistration(fB.stateDir, projB.slug) !== undefined);

  shouldFailCreate = false;
  const retrySupStart = await fB.handlers.onboardingStart({ folder: projB.root });
  assert.ok(retrySupStart.ok);
  const succeededSup = await waitForRun(fB.handlers, retrySupStart.run.runId);
  assert.equal(succeededSup.status, "succeeded");
  assert.equal(fB.fake.created.length, 1);
  assert.equal(readProjectRegistration(fB.stateDir, projB.slug)?.supervisor, succeededSup.result?.agentId);
});

test("onboarding.start: watchdog times out hung Supervisor creation and ignores late resolution", async (t) => {
  const project = makeProject(t, "start-watchdog-timeout");
  const base = makeSurface(t, []);
  let releaseLateCreate: () => void = () => {};
  const lateGate = new Promise<void>((resolve) => { releaseLateCreate = resolve; });
  const origCreate = base.fake.daemon.agents.create;
  base.fake.daemon.agents.create = async (options) => {
    await lateGate;
    return origCreate(options);
  };

  const progressEvents: Array<{ handler: string; projectRoot?: string }> = [];
  const handlers = createSurfaceHandlers({
    factory: base.factory,
    stateDir: base.stateDir,
    home: base.home,
    daemon: base.fake.daemon,
    onboardingSupervisorTimeoutMs: 40,
    onStateChange: (event) => {
      if (event.handler === "onboarding.progress") progressEvents.push(event);
    },
  });

  const started = await handlers.onboardingStart({ folder: project.root });
  assert.ok(started.ok);

  const deadline = Date.now() + 2_000;
  let timedOutRun = started.run;
  while (timedOutRun.status === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
    const poll = await handlers.onboardingStatus({ runId: started.run.runId });
    if (poll.ok && poll.run) timedOutRun = poll.run;
  }

  assert.equal(timedOutRun.status, "failed");
  assert.equal(timedOutRun.errorCode, "supervisor-start-timeout");
  assert.match(timedOutRun.error ?? "", /timed out/i);
  assert.equal(timedOutRun.result, null);
  assert.deepEqual(
    timedOutRun.phases.map((p) => [p.id, p.status]),
    [
      ["checking", "done"],
      ["register-and-lanes", "done"],
      ["start-supervisor", "failed"],
    ],
  );
  const eventsAtFailure = progressEvents.length;

  // Late resolution of the underlying create must NOT overwrite the failed run or emit extra progress.
  releaseLateCreate();
  await new Promise((r) => setTimeout(r, 60));

  const afterLate = await handlers.onboardingStatus({ runId: started.run.runId });
  assert.ok(afterLate.ok && afterLate.run !== null);
  assert.equal(afterLate.run.status, "failed");
  assert.equal(afterLate.run.errorCode, "supervisor-start-timeout");
  assert.equal(afterLate.run.result, null);
  assert.equal(progressEvents.length, eventsAtFailure);

  // Subsequent inspection cleanly detects the live Supervisor if it landed late.
  const inspected = await handlers.onboardingInspect({ folder: project.root });
  assert.ok(inspected.ok);
  assert.equal(inspected.existingSupervisor, true);
});

test("ADR 0066 (Ticket 03): storeReleaseRead / storeReleaseWrite enforce Owner-only writes, survive Rotate/Reset while dropping pending requests, and aggregate readiness/platforms/runner/runs", async (t) => {
  const dir = makeTempDir("surface-store-release-");
  disposeDir(t, dir);
  const nonMobileRepo = join(dir, "backend-repo");
  const mobileRepo = join(dir, "mobile-repo");
  const otherRepo = join(dir, "other-mobile-repo");
  for (const repoPath of [nonMobileRepo, mobileRepo, otherRepo]) {
    mkdirSync(repoPath, { recursive: true });
    writeFileSync(join(repoPath, "README.md"), "# Demo\n");
    gitCommitAll(repoPath);
  }
  // Configure mobileRepo with Android + iOS + Expo markers
  mkdirSync(join(mobileRepo, "android", "app"), { recursive: true });
  writeFileSync(join(mobileRepo, "android", "app", "build.gradle"), 'android { defaultConfig { applicationId "com.example.demo" } }\n');
  mkdirSync(join(mobileRepo, "ios", "DemoApp.xcodeproj"), { recursive: true });
  writeFileSync(join(mobileRepo, "ios", "Podfile"), "platform :ios, '15.0'\n");
  writeFileSync(join(mobileRepo, "app.json"), JSON.stringify({ expo: { name: "Demo", slug: "demo" } }));

  let listedPlugins: DaemonPluginItem[] = [];
  const { stateDir, home, handlers } = makeRotateSurface(t, [], {
    listPlugins: async () => ({ ok: true, plugins: listedPlugins }),
  });

  const nonMobileProject = resolveProject(nonMobileRepo);
  const mobileProject = resolveProject(mobileRepo);
  assert.ok(nonMobileProject.ok && mobileProject.ok);
  if (!nonMobileProject.ok || !mobileProject.ok) return;
  writeProjectRegistration(stateDir, nonMobileProject.slug, { root: nonMobileProject.root });
  writeProjectRegistration(stateDir, mobileProject.slug, { root: mobileProject.root });

  // 1. Non-mobile repo reads defaults: mode=off, isMobile=false, platforms=[], runner not_installed, vault all false, lastRun/activeHole null
  const nonMobileRead = await handlers.storeReleaseRead({ projectRoot: nonMobileRepo });
  assert.ok(nonMobileRead.ok, JSON.stringify(nonMobileRead));
  assert.equal(nonMobileRead.settings.mode, "off");
  assert.equal(nonMobileRead.settings.updatedAt, null);
  assert.equal(nonMobileRead.settings.pendingRequest, null);
  assert.deepEqual(nonMobileRead.settings.platforms, []);
  assert.equal(nonMobileRead.settings.isMobile, false);
  assert.deepEqual(nonMobileRead.settings.vault, { ascKey: false, appleTeamId: false, gplayJson: false });
  assert.equal(nonMobileRead.settings.runner.installed, false);
  assert.equal(nonMobileRead.settings.runner.status, "not_installed");
  assert.equal(nonMobileRead.settings.lastRun, null);
  assert.equal(nonMobileRead.settings.activeHole, null);

  // 2. Stamped seats are refused seat-cannot-grant and mutate nothing
  for (const seat of ["supervisor", "lead", "agent"]) {
    const refused = await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "auto-staging" }, { seat });
    assert.ok(!refused.ok);
    assert.equal(refused.code, "seat-cannot-grant");
    assert.equal(readStoreReleaseSettings(stateDir, mobileProject.slug).mode, "off");
  }

  // 3. Owner write persists mode + updatedAt
  const written = await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "on-request" });
  assert.ok(written.ok, JSON.stringify(written));
  assert.equal(written.droppedPendingRequest, false);
  assert.equal(written.settings.mode, "on-request");
  assert.ok(written.settings.updatedAt !== null);
  assert.deepEqual(written.settings.platforms, ["android", "ios", "expo"]);
  assert.equal(written.settings.isMobile, true);

  // 4. Pending Store release request is dropped on Rotate seats, while project-settings.json survives
  setStoreReleaseRequest(stateDir, mobileProject.slug, {
    target: "staging",
    platforms: ["android"],
    requestedAt: "2026-11-20T12:00:00.000Z",
    requestedBy: "supervisor",
  });
  const rotated = await handlers.projectRotate({ projectRoot: mobileRepo });
  assert.ok(rotated.ok, JSON.stringify(rotated));
  assert.equal(readStoreReleaseRequest(stateDir, mobileProject.slug), undefined, "Rotate seats drops Store release request");
  assert.equal(readStoreReleaseSettings(stateDir, mobileProject.slug).mode, "on-request", "Rotate seats keeps Store release settings");

  // 5. Leaving on-request drops pending Store release request
  setStoreReleaseRequest(stateDir, mobileProject.slug, {
    target: "production",
    requestedAt: "2026-11-20T12:01:00.000Z",
  });
  const leftOnRequest = await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "auto-staging" });
  assert.ok(leftOnRequest.ok, JSON.stringify(leftOnRequest));
  assert.equal(leftOnRequest.droppedPendingRequest, true);
  assert.equal(readStoreReleaseRequest(stateDir, mobileProject.slug), undefined);

  // 6. Project reset drops pending Store release request and keeps Store release settings
  setStoreReleaseRequest(stateDir, mobileProject.slug, {
    target: "staging",
    requestedAt: "2026-11-20T12:02:00.000Z",
  });
  const reset = await handlers.projectReset({ projectRoot: mobileRepo });
  assert.ok(reset.ok, JSON.stringify(reset));
  assert.equal(readStoreReleaseRequest(stateDir, mobileProject.slug), undefined, "Project reset drops Store release request");
  assert.equal(readStoreReleaseSettings(stateDir, mobileProject.slug).mode, "auto-staging", "Project reset keeps Store release settings");

  // 7. Vault runtime env readiness booleans (never secret values)
  const runtimeDir = join(home, "vault-runtime");
  mkdirSync(runtimeDir, { recursive: true });
  const secretSentinelTeam = "SECRET_TEAM_999";
  const secretSentinelAscPath = join(runtimeDir, "secrets", "shared", "asc-api-key.p8");
  const secretSentinelGplayPath = join(runtimeDir, "secrets", "shared", "gplay-service-account.json");
  writeFileSync(
    join(runtimeDir, "env.json"),
    JSON.stringify({
      ASC_KEY_PATH: secretSentinelAscPath,
      ASC_KEY_ID: "SECRET_KEY_ID",
      ASC_ISSUER: "00000000-0000-0000-0000-000000000000",
      APPLE_TEAM_ID: secretSentinelTeam,
      GPLAY_KEY_PATH: secretSentinelGplayPath,
    }),
  );

  // 8. Managed factory-release-lab runner directory resolution + bin/release-lab.mjs probe
  const oldPluginDir = join(home, "plugins", "factory-release-lab", "v1", "plugin");
  const newRootDir = join(home, "plugins", "factory-release-lab", "v2");
  const newPluginDir = join(newRootDir, "plugin");
  mkdirSync(oldPluginDir, { recursive: true });
  mkdirSync(join(newRootDir, "bin"), { recursive: true });
  mkdirSync(newPluginDir, { recursive: true });
  writeFileSync(join(newRootDir, "bin", "release-lab.mjs"), "#!/usr/bin/env node\n");
  listedPlugins = [
    {
      id: "factory-release-lab",
      path: oldPluginDir,
      enabled: true,
      status: "running",
      installation: { identity: { kind: "git", remote: "https://github.com/daymanondev/factory-release-lab", pluginPath: "plugin" } },
    },
  ];

  // 9. Latest matching run / active Hole aggregation from <paseoHome>/release-lab/runs/
  const runsDir = join(home, "release-lab", "runs");
  mkdirSync(runsDir, { recursive: true });
  // Unrelated project run (even newer timestamp) must be ignored
  writeFileSync(
    join(runsDir, "run-other.json"),
    JSON.stringify({
      id: "run-other",
      playbook: "stage-release",
      projectSlug: "other-mobile-repo",
      projectRoot: otherRepo,
      platforms: ["android"],
      status: "failed",
      createdAt: 9000,
      updatedAt: 9999,
      error: "other failure",
      phases: [],
    }),
  );
  // Older completed run for mobileRepo
  writeFileSync(
    join(runsDir, "run-1.json"),
    JSON.stringify({
      id: "run-1",
      playbook: "preflight-audit",
      projectSlug: "mobile-repo",
      projectRoot: mobileRepo,
      platforms: ["android", "ios"],
      status: "completed",
      createdAt: 1000,
      updatedAt: 2000,
      completedAt: 2000,
      phases: [],
    }),
  );
  // Newer paused-hole run for mobileRepo
  writeFileSync(
    join(runsDir, "run-2.json"),
    JSON.stringify({
      id: "run-2",
      playbook: "full-release",
      projectSlug: "mobile-repo",
      projectRoot: mobileRepo,
      platforms: ["android", "ios"],
      status: "paused-hole",
      createdAt: 3000,
      updatedAt: 5000,
      phases: [
        { id: "preflight", state: "green", attempts: 1, history: [] },
        {
          id: "submit-production",
          state: "paused-hole",
          attempts: 1,
          history: [],
          hole: {
            kind: "final-release-approval",
            payload: { version: "1.0.0" },
            resolutionSpec: { kind: "final-release-approval", type: "object", properties: { approved: "boolean" } },
            defaultResolution: { approved: false },
            pausedAt: 5000,
          },
        },
      ],
    }),
  );

  const aggregated = await handlers.storeReleaseRead({ projectRoot: mobileRepo });
  assert.ok(aggregated.ok, JSON.stringify(aggregated));
  assert.deepEqual(aggregated.settings.vault, { ascKey: true, appleTeamId: true, gplayJson: true });
  const serialized = JSON.stringify(aggregated);
  assert.equal(serialized.includes(secretSentinelTeam), false, "team ID secret value must never leak");
  assert.equal(serialized.includes("SECRET_KEY_ID"), false, "key ID secret value must never leak");
  assert.equal(serialized.includes("asc-api-key.p8"), false, "key path must never leak");
  assert.equal(serialized.includes("gplay-service-account.json"), false, "gplay path must never leak");
  assert.equal(aggregated.settings.runner.installed, true);
  assert.equal(aggregated.settings.runner.enabled, true);
  assert.equal(aggregated.settings.runner.status, "running");
  assert.equal(aggregated.settings.runner.path, newPluginDir);
  assert.equal(aggregated.settings.runner.binPath, join(newRootDir, "bin", "release-lab.mjs"));
  assert.equal(aggregated.settings.lastRun?.id, "run-2");
  assert.equal(aggregated.settings.lastRun?.status, "paused-hole");
  assert.equal(aggregated.settings.lastRun?.playbook, "full-release");
  assert.deepEqual(aggregated.settings.lastRun?.platforms, ["android", "ios"]);
  assert.equal(aggregated.settings.activeHole?.runId, "run-2");
  assert.equal(aggregated.settings.activeHole?.kind, "final-release-approval");
  assert.equal(aggregated.settings.activeHole?.phase, "submit-production");
});

test("ADR 0066 (C3): storeReleaseRead resolves factory-release-lab via config.json and managed directory fallback when daemon plugin list fails", async (t) => {
  const dir = makeTempDir("surface-store-release-fallback-");
  disposeDir(t, dir);
  const mobileRepo = join(dir, "mobile-repo");
  mkdirSync(join(mobileRepo, "android", "app"), { recursive: true });
  writeFileSync(join(mobileRepo, "android", "app", "build.gradle"), "android {}\n");
  gitCommitAll(mobileRepo);

  const { stateDir, home, handlers } = makeRotateSurface(t, [], {
    listPlugins: async () => ({ ok: false, reason: "daemon offline" }),
  });
  const project = resolveProject(mobileRepo);
  assert.ok(project.ok);
  if (!project.ok) return;
  writeProjectRegistration(stateDir, project.slug, { root: project.root });

  // 1. Managed directory scan fallback when daemon is offline
  const managedRoot = join(home, "plugins", "factory-release-lab", "v-managed");
  mkdirSync(join(managedRoot, "bin"), { recursive: true });
  mkdirSync(join(managedRoot, "plugin"), { recursive: true });
  const managedBin = join(managedRoot, "bin", "release-lab.mjs");
  writeFileSync(managedBin, "#!/usr/bin/env node\n");

  const managedRead = await handlers.storeReleaseRead({ projectRoot: mobileRepo });
  assert.ok(managedRead.ok, JSON.stringify(managedRead));
  assert.equal(managedRead.settings.runner.installed, true);
  assert.equal(managedRead.settings.runner.enabled, true);
  assert.equal(managedRead.settings.runner.binPath, managedBin);

  // 2. config.json path + enabled=false takes precedence over managed dir scan
  const localLab = join(dir, "local-release-lab");
  mkdirSync(join(localLab, "bin"), { recursive: true });
  mkdirSync(join(localLab, "plugin"), { recursive: true });
  const localBin = join(localLab, "bin", "release-lab.mjs");
  writeFileSync(localBin, "#!/usr/bin/env node\n");
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ plugins: { "factory-release-lab": { path: join(localLab, "plugin"), enabled: true } } }),
  );

  const configRead = await handlers.storeReleaseRead({ projectRoot: mobileRepo });
  assert.ok(configRead.ok, JSON.stringify(configRead));
  assert.equal(configRead.settings.runner.installed, true);
  assert.equal(configRead.settings.runner.enabled, true);
  assert.equal(configRead.settings.runner.path, join(localLab, "plugin"));
  assert.equal(configRead.settings.runner.binPath, localBin);

  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ plugins: { "factory-release-lab": { path: join(localLab, "plugin"), enabled: false } } }),
  );
  const disabledRead = await handlers.storeReleaseRead({ projectRoot: mobileRepo });
  assert.ok(disabledRead.ok, JSON.stringify(disabledRead));
  assert.equal(disabledRead.settings.runner.installed, true);
  assert.equal(disabledRead.settings.runner.enabled, false);
  assert.equal(disabledRead.settings.runner.status, "disabled");
});

test("ADR 0068 (Ticket 05): overview snapshot, PanelView queue projection, and Gate queue write RPCs (pause, resume, concurrency, cancel)", async (t) => {
  const { createGateQueue } = await import("../plugin/server/gate-queue.ts");
  const { overview, gateQueuePause, gateQueueResume, gateQueueConcurrency, gateQueueCancel } = await import("../plugin/shared/rpc.ts");
  const dir = makeTempDir("surface-overview-");
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const rootA = join(dir, "alpha-app");
  const rootB = join(dir, "beta-app");
  mkdirSync(rootA, { recursive: true });
  mkdirSync(rootB, { recursive: true });
  writeFileSync(join(rootA, "README.md"), "# alpha\n");
  writeFileSync(join(rootB, "README.md"), "# beta\n");
  const shaA = gitCommitAll(rootA, "init-a");
  const shaB = gitCommitAll(rootB, "init-b");
  const resA = resolveProject(rootA);
  const resB = resolveProject(rootB);
  assert.ok(resA.ok && resB.ok);

  writeLanes(stateDir, {
    supervisor: "pi/zai/glm-5.3",
    lead: "pi/zai/glm-5.3",
    worker: "pi/zai/glm-5.3",
    watch: "pi/zai/glm-5.3",
    freshEyes: "pi/zai/glm-5.3",
  });
  writeProjectRegistration(stateDir, resA.slug, { root: resA.root, name: "Alpha", workspaceId: "ws-alpha", lead: "lead-a", supervisor: "sup-a" });
  writeProjectRegistration(stateDir, resB.slug, { root: resB.root, name: "Beta", workspaceId: "ws-beta", lead: "lead-b" });

  const rootFactory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: rootFactory });
  const fA = registry.factoryForProject(resA.slug);
  const fB = registry.factoryForProject(resB.slug);

  const sent: Array<{ agentId: string; text: string }> = [];
  const agents: SurfaceAgentSnapshot[] = [
    { id: "sup-a", provider: "pi/zai/glm-5.3", title: "Sup A", status: "idle", model: "zai/glm-5.3", labels: { seat: "supervisor", project: resA.slug }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-11-22T10:00:00.000Z", cwd: resA.root, workspaceId: "ws-alpha" },
    { id: "lead-a", provider: "pi/zai/glm-5.3", title: "Lead A", status: "running", model: "zai/glm-5.3", labels: { seat: "lead", project: resA.slug }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-11-22T10:00:00.000Z", cwd: resA.root, workspaceId: "ws-alpha" },
    { id: "peer-a", provider: "pi/zai/glm-5.3", title: "Peer A", status: "idle", model: "zai/glm-5.3", labels: { seat: "agent", project: resA.slug, task: "TA-1" }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-11-22T10:00:00.000Z", cwd: resA.root },
    { id: "lead-b", provider: "pi/zai/glm-5.3", title: "Lead B", status: "idle", model: "zai/glm-5.3", labels: { seat: "lead", project: resB.slug }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-11-22T10:00:00.000Z", cwd: resB.root, workspaceId: "ws-beta" },
    { id: "peer-b", provider: "pi/zai/glm-5.3", title: "Peer B", status: "idle", model: "zai/glm-5.3", labels: { seat: "agent", project: resB.slug, task: "TB-1" }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-11-22T10:00:00.000Z", cwd: resB.root },
  ];
  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async (opts) => ({
        entries: agents
          .filter((a) => opts?.filter?.includeArchived || a.archivedAt === null)
          .filter((a) => !opts?.filter?.labels || Object.entries(opts.filter.labels).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent })),
      }),
      create: async () => ({ id: "created-1" }),
      ref: (id) => ({
        send: async (text: string) => { sent.push({ agentId: id, text }); },
        archive: async () => ({ archivedAt: new Date().toISOString() }),
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "pi", available: true }] }),
      listModels: async () => ({ models: [{ id: "zai/glm-5.3", label: "GLM 5.3" }] }),
    },
  };

  let gateQueue!: ReturnType<typeof createGateQueue>;
  const changes: string[] = [];
  const handlers = createSurfaceHandlers({
    factory: rootFactory,
    registry,
    stateDir,
    home,
    userHome: dir,
    daemon,
    gateQueue: () => gateQueue,
    onStateChange: (ev) => changes.push(ev.handler),
    listPlugins: async () => ({ ok: true, plugins: [] }),
  });
  const leadMail = createLeadMailRuntime({
    factory: rootFactory,
    registry,
    stateDir,
    daemon,
    ensureLead: (i) => handlers.leadEnsure(i),
    retireLead: (i) => handlers.leadRotate(i),
  });
  const { settleClaimOutcome } = await import("../plugin/server/spool.ts");
  gateQueue = createGateQueue({
    stateDir,
    factory: rootFactory,
    registry,
    onSettled: async ({ item, outcome }) => {
      await settleClaimOutcome({
        factory: registry.factoryForProject(item.projectSlug),
        task: item.task,
        agent: item.agent,
        outcome,
        sha: item.sha,
        workspace: item.cwd,
        peerMail: leadMail.notifyPeer,
        daemon,
        projectSlug: item.projectSlug,
      });
    },
  });
  t.after(() => {
    gateQueue.stop();
    leadMail.stop();
    registry.stop();
  });

  const holdFlag = join(dir, "release-hold");
  const holdScript = join(dir, "hold-gate.mjs");
  writeFileSync(
    holdScript,
    `import { existsSync } from "node:fs";\nconst iv = setInterval(() => { if (existsSync(${JSON.stringify(holdFlag)})) { clearInterval(iv); process.exit(0); } }, 20);\n`,
  );
  fA.setContract({
    task: "TA-1",
    workspace: resA.root,
    gate: `${JSON.stringify(process.execPath)} ${JSON.stringify(holdScript)}`,
    artifact: "README.md",
  });
  fB.setContract({ task: "TB-1", workspace: resB.root, gate: "echo beta-ok", artifact: "README.md" });
  fB.setContract({ task: "TB-2", workspace: resB.root, gate: "echo beta-two", artifact: "README.md", scope: ["docs"] });
  // Seed a historical finished gate on TB-2 to verify latestGate projection.
  fB.ledger.append({ event: "gate_finished", task: "TB-2", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: shaB });

  const handoff = { outcome: "complete" as const, scope: "README.md", verification: "ok", unknowns: "none" };
  const cA = await handleSpoolRequest(rootFactory, { id: "c-a", kind: "claim", task: "TA-1", sha: shaA, handoff, agent: "peer-a", projectSlug: resA.slug }, { gateQueue }, registry);
  assert.ok(cA.ok && cA.queueId);
  const deadline = Date.now() + 5_000;
  while (gateQueue.snapshot().running.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  assert.equal(gateQueue.snapshot().running[0]?.task, "TA-1");

  const cB = await handleSpoolRequest(rootFactory, { id: "c-b", kind: "claim", task: "TB-1", sha: shaB, handoff, agent: "peer-b", projectSlug: resB.slug }, { gateQueue }, registry);
  assert.ok(cB.ok && cB.queueId);

  // 1. Read overview snapshot — must NOT emit onStateChange, and matches Zod schema.
  const countBeforeOverview = changes.length;
  const ovRaw = await handlers.overview({});
  assert.equal(changes.length, countBeforeOverview, "overview is a pure read");
  const ov = overview.output.parse(ovRaw);
  assert.ok(ov.ok);
  assert.equal(ov.gateQueue.paused, false);
  assert.equal(ov.gateQueue.concurrency, 1);
  assert.equal(ov.gateQueue.running.length, 1);
  assert.equal(ov.gateQueue.queued.length, 1);
  assert.equal(ov.gateQueue.running[0]!.id, cA.queueId);
  assert.equal(ov.gateQueue.running[0]!.projectSlug, resA.slug);
  assert.equal(ov.gateQueue.running[0]!.projectName, "Alpha");
  assert.equal(ov.gateQueue.running[0]!.workspaceId, "ws-alpha");
  assert.equal(ov.gateQueue.running[0]!.position, 1);
  assert.match(ov.gateQueue.running[0]!.logPath ?? "", /gate-TA-1-1\.log$/);
  assert.equal(ov.gateQueue.queued[0]!.id, cB.queueId);
  assert.equal(ov.gateQueue.queued[0]!.position, 2);
  assert.equal(ov.gateQueue.queued[0]!.aheadCount, 1);
  assert.equal(ov.gateQueue.queued[0]!.ahead[0]!.task, "TA-1");

  const projA = ov.projects.find((p) => p.slug === resA.slug)!;
  const projB = ov.projects.find((p) => p.slug === resB.slug)!;
  assert.equal(projA.supervisor.statusLabel, "idle");
  assert.equal(projA.lead.statusLabel, "working");
  assert.equal(projA.peers[0]?.task, "TA-1");
  assert.equal(projA.peers[0]?.disposition, "engineer");
  assert.equal(projA.latestGate?.state, "running");
  assert.equal(projB.supervisor.statusLabel, "vacant");
  assert.equal(projB.latestGate?.state, "queued");
  assert.equal(projB.latestGate?.task, "TB-1");

  // 2. snapshot() projects Gate queue context onto PanelView and PanelPeerRow.
  const snapB = await handlers.snapshot({ projectRoot: resB.root });
  assert.ok(snapB.ok);
  assert.equal(snapB.view.panel.gateQueue?.length, 1);
  assert.equal(snapB.view.panel.gateQueue?.[0]?.status, "queued");
  assert.equal(snapB.view.panel.gateQueue?.[0]?.position, 2);
  assert.equal(snapB.view.panel.gateQueue?.[0]?.aheadLabel, "Alpha · TA-1");
  assert.equal(snapB.view.panel.seats?.peers[0]?.gateQueue?.status, "queued");
  assert.equal(snapB.view.panel.seats?.peers[0]?.gateQueue?.position, 2);

  // 3. Owner write RPCs: pause, resume, concurrency validation + update, cancel (by projectSlug + task and by queueId).
  const pauseRes = gateQueuePause.output.parse(await handlers.gateQueuePause({}));
  assert.ok(pauseRes.ok);
  assert.equal(pauseRes.gateQueue.paused, true);

  const concBad = await handlers.gateQueueConcurrency({ concurrency: 0 });
  assert.equal(concBad.ok, false);
  const concGood = gateQueueConcurrency.output.parse(await handlers.gateQueueConcurrency({ concurrency: 2 }));
  assert.ok(concGood.ok);
  assert.equal(concGood.gateQueue.concurrency, 2);

  // Cancel queued TB-1 by projectSlug + task while paused.
  const cancelQueued = gateQueueCancel.output.parse(await handlers.gateQueueCancel({ projectSlug: resB.slug, task: "TB-1" }));
  assert.ok(cancelQueued.ok);
  assert.deepEqual(cancelQueued.cancelledIds, [cB.queueId!]);
  assert.equal(cancelQueued.gateQueue.queued.length, 0);
  const tb1Gate = fB.ledger.eventsFor("TB-1").findLast((e) => e.event === "gate_finished");
  assert.equal(tb1Gate?.event === "gate_finished" && tb1Gate.verdict, "red");
  assert.equal(tb1Gate?.event === "gate_finished" && tb1Gate.note, "cancelled-by-owner");

  // Cancel running TA-1 by queueId.
  const cancelRun = gateQueueCancel.output.parse(await handlers.gateQueueCancel({ queueId: cA.queueId! }));
  assert.ok(cancelRun.ok);
  assert.deepEqual(cancelRun.cancelledIds, [cA.queueId!]);
  assert.equal(cancelRun.gateQueue.running.length, 0);

  // Cancel missing id returns queue-item-not-found failure.
  const cancelMissing = await handlers.gateQueueCancel({ queueId: "gq-does-not-exist" });
  assert.equal(cancelMissing.ok, false);
  if (!cancelMissing.ok) assert.equal(cancelMissing.code, "queue-item-not-found");

  // Resume returns paused=false and overview reflects idle empty queue + historical latestGate on Beta.
  const resumeRes = gateQueueResume.output.parse(await handlers.gateQueueResume({}));
  assert.ok(resumeRes.ok);
  assert.equal(resumeRes.gateQueue.paused, false);
  const snapAfter = await handlers.snapshot({});
  assert.ok(snapAfter.ok);
  assert.equal(snapAfter.view.gateQueueConcurrency, 2, "snapshot view includes updated gateQueueConcurrency for Settings");
  const ovAfter = overview.output.parse(await handlers.overview({}));
  assert.ok(ovAfter.ok);
  assert.equal(ovAfter.gateQueue.paused, false);
  assert.equal(ovAfter.gateQueue.concurrency, 2);
  assert.equal(ovAfter.projects.find((p) => p.slug === resB.slug)?.latestGate?.state, "red");
  assert.ok(changes.includes("gateQueuePause"));
  assert.ok(changes.includes("gateQueueResume"));
  assert.ok(changes.includes("gateQueueConcurrency"));
  assert.ok(changes.includes("gateQueueCancel"));
});

test("ADR 0071 (Issue 04): storeReleaseWrite off <-> on retires unstarted 0-turn idle/closed seats at zero tokens", async (t) => {
  const dir = makeTempDir("surface-store-release-refresh-0turn-");
  disposeDir(t, dir);
  const mobileRepo = join(dir, "mobile-repo");
  mkdirSync(join(mobileRepo, "ios", "DemoApp.xcodeproj"), { recursive: true });
  writeFileSync(join(mobileRepo, "ios", "Podfile"), "platform :ios, '15.0'\n");
  gitCommitAll(mobileRepo);

  const project = resolveProject(mobileRepo);
  assert.ok(project.ok);
  if (!project.ok) return;

  const agents: FakeAgent[] = [
    {
      id: "sup-0turn",
      status: "idle",
      labels: { seat: "supervisor", project: project.slug },
      cwd: project.root,
      lastUserMessageAt: null,
    },
    {
      id: "lead-0turn",
      status: "closed",
      labels: { seat: "lead", project: project.slug },
      cwd: project.root,
      lastUserMessageAt: null,
    },
  ];
  const { stateDir, handlers, fake } = makeRotateSurface(t, agents);
  writeProjectRegistration(stateDir, project.slug, {
    root: project.root,
    supervisor: "sup-0turn",
    lead: "lead-0turn",
  });

  // off -> on-request retires both 0-turn seats without sending any prompt
  const raw = await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "on-request" });
  const parsed = storeReleaseWrite.output.parse(raw);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.equal(parsed.supervisorNeedsHandoff, false);
  assert.deepEqual([...(parsed.refreshedSeats ?? [])].sort(), ["lead", "supervisor"]);
  assert.deepEqual([...fake.archived].sort(), ["lead-0turn", "sup-0turn"]);
  assert.equal(fake.sent.length, 0, "unstarted seats must retire at zero tokens");
  const regAfterOn = readProjectRegistration(stateDir, project.slug);
  assert.equal(regAfterOn?.supervisor, undefined);
  assert.equal(regAfterOn?.lead, undefined);

  // Re-seat an unstarted closed Supervisor and flip on-request -> off -> retires cleanly too
  agents.push({
    id: "sup-0turn-2",
    status: "closed",
    labels: { seat: "supervisor", project: project.slug },
    cwd: project.root,
    lastUserMessageAt: null,
  });
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "sup-0turn-2" });
  const rawOff = await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "off" });
  const parsedOff = storeReleaseWrite.output.parse(rawOff);
  assert.ok(parsedOff.ok);
  assert.equal(parsedOff.supervisorNeedsHandoff, false);
  assert.deepEqual(parsedOff.refreshedSeats, ["supervisor"]);
  assert.ok(fake.archived.includes("sup-0turn-2"));
});

test("ADR 0071 (Issue 04): storeReleaseWrite off <-> on triggers immediate or quiet-point Lead Handoff for started Lead seats", async (t) => {
  // 1. Started idle Lead (no Peers in flight) -> immediate handing-over
  {
    const dir = makeTempDir("surface-sr-lead-idle-");
    disposeDir(t, dir);
    const mobileRepo = join(dir, "mobile-repo");
    mkdirSync(join(mobileRepo, "android", "app"), { recursive: true });
    writeFileSync(join(mobileRepo, "android", "app", "build.gradle"), "android {}\n");
    gitCommitAll(mobileRepo);
    const project = resolveProject(mobileRepo);
    assert.ok(project.ok);
    if (!project.ok) return;

    const agents: FakeAgent[] = [
      {
        id: "lead-started-idle",
        status: "idle",
        labels: { seat: "lead", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-25T10:00:00.000Z",
      },
    ];
    const { stateDir, handlers, fake, leadMail } = makeRotateSurface(t, agents);
    writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "lead-started-idle" });

    const res = storeReleaseWrite.output.parse(await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "on-request" }));
    assert.ok(res.ok);
    assert.deepEqual(res.refreshedSeats, []);
    assert.equal(res.supervisorNeedsHandoff, false);
    assert.equal(readHandoffProgress(stateDir, project.slug, "lead")?.state, "handing-over");
    assert.equal(fake.sent.filter((s) => s.agentId === "lead-started-idle").length, 1);

    await leadMail.onLeadTurnEnded({
      agentId: "lead-started-idle",
      outcome: { kind: "completed" },
      timeline: [{ type: "assistant_message", text: "# Lead continuity\nReloaded with Store Release." }],
    });
    assert.equal(readHandoffProgress(stateDir, project.slug, "lead")?.state, "done");
    assert.equal(fake.created.length, 1);
  }

  // 2. Started busy Lead (status: running, 0 Peers in flight) -> rotation_pending until Lead turn ends
  {
    const dir = makeTempDir("surface-sr-lead-busy-");
    disposeDir(t, dir);
    const mobileRepo = join(dir, "mobile-repo");
    mkdirSync(join(mobileRepo, "android", "app"), { recursive: true });
    writeFileSync(join(mobileRepo, "android", "app", "build.gradle"), "android {}\n");
    gitCommitAll(mobileRepo);
    const project = resolveProject(mobileRepo);
    assert.ok(project.ok);
    if (!project.ok) return;

    const agents: FakeAgent[] = [
      {
        id: "lead-started-busy",
        status: "running",
        labels: { seat: "lead", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-25T10:00:00.000Z",
      },
    ];
    const { stateDir, handlers, fake, leadMail } = makeRotateSurface(t, agents);
    writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "lead-started-busy" });

    const res = storeReleaseWrite.output.parse(await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "auto-staging" }));
    assert.ok(res.ok);
    assert.deepEqual(res.refreshedSeats, []);
    assert.equal(res.supervisorNeedsHandoff, false);
    assert.equal(readProjectRegistration(stateDir, project.slug)?.rotationState, "rotation_pending");
    assert.equal(readHandoffProgress(stateDir, project.slug, "lead")?.state, "scheduled");
    assert.equal(fake.sent.length, 0);

    agents[0]!.status = "idle";
    await leadMail.onLeadTurnEnded({ agentId: "lead-started-busy", outcome: { kind: "completed" } });
    assert.equal(readHandoffProgress(stateDir, project.slug, "lead")?.state, "handing-over");
    assert.equal(fake.sent.filter((s) => s.agentId === "lead-started-busy").length, 1);
  }

  // 3. Started idle Lead with in-flight Peer -> rotation_pending until Peer settles
  {
    const dir = makeTempDir("surface-sr-lead-peer-");
    disposeDir(t, dir);
    const mobileRepo = join(dir, "mobile-repo");
    mkdirSync(join(mobileRepo, "ios", "DemoApp.xcodeproj"), { recursive: true });
    writeFileSync(join(mobileRepo, "ios", "Podfile"), "platform :ios, '15.0'\n");
    gitCommitAll(mobileRepo);
    const project = resolveProject(mobileRepo);
    assert.ok(project.ok);
    if (!project.ok) return;

    const agents: FakeAgent[] = [
      {
        id: "lead-with-peer",
        status: "idle",
        labels: { seat: "lead", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-25T10:00:00.000Z",
      },
    ];
    const { stateDir, handlers, fake, leadMail, factory } = makeRotateSurface(t, agents);
    const peerCwd = join(stateDir, "projects", project.slug, "worktrees", "T-sr-peer");
    factory.setContract({ task: "T-sr-peer", workspace: project.root, gate: "true" });
    factory.requestSpawn({ task: "T-sr-peer", provider: "pi/model", arity: 1, worktree: peerCwd });
    agents.push({
      id: "peer-sr-active",
      status: "running",
      labels: { task: "T-sr-peer", project: project.slug },
      cwd: peerCwd,
    });
    writeProjectRegistration(stateDir, project.slug, { root: project.root, lead: "lead-with-peer" });

    // Enable first so we test on -> off as well
    setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
    const res = storeReleaseWrite.output.parse(await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "off" }));
    assert.ok(res.ok);
    assert.deepEqual(res.refreshedSeats, []);
    assert.equal(readProjectRegistration(stateDir, project.slug)?.rotationState, "rotation_pending");
    assert.equal(readHandoffProgress(stateDir, project.slug, "lead")?.state, "scheduled");
    assert.equal(fake.sent.length, 0);

    agents[1]!.status = "closed";
    factory.ledger.append({ event: "gate_finished", task: "T-sr-peer", attempt: 1, verdict: "green", exit: 0, note: "ok" });
    await leadMail.notifyPeer({ task: "T-sr-peer", kind: "verdict", text: "GREEN T-sr-peer" });
    assert.equal(readHandoffProgress(stateDir, project.slug, "lead")?.state, "handing-over");
    assert.equal(fake.sent.filter((s) => s.agentId === "lead-with-peer").length, 1);
  }
});

test("ADR 0071 (Issue 04): storeReleaseWrite off <-> on never interrupts a started Supervisor chat and returns supervisorNeedsHandoff: true", async (t) => {
  const dir = makeTempDir("surface-sr-sup-started-");
  disposeDir(t, dir);
  const mobileRepo = join(dir, "mobile-repo");
  mkdirSync(join(mobileRepo, "android", "app"), { recursive: true });
  writeFileSync(join(mobileRepo, "android", "app", "build.gradle"), "android {}\n");
  gitCommitAll(mobileRepo);
  const project = resolveProject(mobileRepo);
  assert.ok(project.ok);
  if (!project.ok) return;

  // 1. Started Supervisor (lastUserMessageAt set) + 0-turn Lead -> retires Lead, keeps Supervisor untouched, supervisorNeedsHandoff: true
  {
    const agents: FakeAgent[] = [
      {
        id: "sup-started",
        status: "idle",
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-25T10:00:00.000Z",
      },
      {
        id: "lead-0turn",
        status: "idle",
        labels: { seat: "lead", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: null,
      },
    ];
    const { stateDir, handlers, fake, stopped } = makeRotateSurface(t, agents);
    writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "sup-started", lead: "lead-0turn" });

    const res = storeReleaseWrite.output.parse(await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "on-request" }));
    assert.ok(res.ok);
    assert.equal(res.supervisorNeedsHandoff, true);
    assert.deepEqual(res.refreshedSeats, ["lead"]);
    assert.equal(fake.archived.includes("sup-started"), false, "started Supervisor must never be archived");
    assert.equal(stopped.includes("sup-started"), false, "started Supervisor must never be canceled");
    assert.equal(fake.sent.filter((s) => s.agentId === "sup-started").length, 0, "started Supervisor must not receive handoff prompt");
    assert.equal(readHandoffProgress(stateDir, project.slug, "supervisor"), null);
    assert.equal(readProjectRegistration(stateDir, project.slug)?.supervisor, "sup-started");
  }

  // 2. Supervisor started via kickoffSent (even if fake daemon didn't set lastUserMessageAt) -> detected via isSeatStarted
  {
    const agents: FakeAgent[] = [
      {
        id: "sup-kickoff-started",
        status: "idle",
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: null,
      },
    ];
    const { stateDir, handlers, fake, leadMail } = makeRotateSurface(t, agents);
    writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "sup-kickoff-started" });
    setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
    leadMail.markKickoffSent("sup-kickoff-started");

    const res = storeReleaseWrite.output.parse(await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "off" }));
    assert.ok(res.ok);
    assert.equal(res.supervisorNeedsHandoff, true);
    assert.deepEqual(res.refreshedSeats, []);
    assert.equal(fake.archived.length, 0);
  }
});

test("ADR 0071 (Issue 04): storeReleaseWrite on-request <-> auto-staging, non-mobile projects, and same-mode writes trigger zero seat churn", async (t) => {
  // 1. Mobile Project: on-request <-> auto-staging with both 0-turn and started seats
  {
    const dir = makeTempDir("surface-sr-no-churn-");
    disposeDir(t, dir);
    const mobileRepo = join(dir, "mobile-repo");
    mkdirSync(join(mobileRepo, "android", "app"), { recursive: true });
    writeFileSync(join(mobileRepo, "android", "app", "build.gradle"), "android {}\n");
    gitCommitAll(mobileRepo);
    const project = resolveProject(mobileRepo);
    assert.ok(project.ok);
    if (!project.ok) return;

    const agents: FakeAgent[] = [
      {
        id: "sup-live",
        status: "idle",
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-25T10:00:00.000Z",
      },
      {
        id: "lead-live",
        status: "idle",
        labels: { seat: "lead", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-25T10:00:00.000Z",
      },
    ];
    const { stateDir, handlers, fake } = makeRotateSurface(t, agents);
    writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "sup-live", lead: "lead-live" });
    setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });

    const toAuto = storeReleaseWrite.output.parse(await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "auto-staging" }));
    assert.ok(toAuto.ok);
    assert.deepEqual(toAuto.refreshedSeats, []);
    assert.equal(toAuto.supervisorNeedsHandoff, false);
    assert.equal(fake.archived.length, 0);
    assert.equal(fake.sent.length, 0);
    assert.equal(readHandoffProgress(stateDir, project.slug, "lead"), null);

    const toOnRequest = storeReleaseWrite.output.parse(await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "on-request" }));
    assert.ok(toOnRequest.ok);
    assert.deepEqual(toOnRequest.refreshedSeats, []);
    assert.equal(toOnRequest.supervisorNeedsHandoff, false);
    assert.equal(fake.archived.length, 0);
    assert.equal(fake.sent.length, 0);
    assert.equal(readHandoffProgress(stateDir, project.slug, "lead"), null);

    const sameMode = storeReleaseWrite.output.parse(await handlers.storeReleaseWrite({ projectRoot: mobileRepo, mode: "on-request" }));
    assert.ok(sameMode.ok);
    assert.deepEqual(sameMode.refreshedSeats, []);
    assert.equal(sameMode.supervisorNeedsHandoff, false);
    assert.equal(fake.archived.length, 0);
  }

  // 2. Non-mobile Project: off -> on-request causes zero seat refreshes or handoffs
  {
    const dir = makeTempDir("surface-sr-nonmobile-");
    disposeDir(t, dir);
    const webRepo = join(dir, "web-repo");
    mkdirSync(webRepo, { recursive: true });
    writeFileSync(join(webRepo, "package.json"), JSON.stringify({ name: "web-app" }));
    gitCommitAll(webRepo);
    const project = resolveProject(webRepo);
    assert.ok(project.ok);
    if (!project.ok) return;

    const agents: FakeAgent[] = [
      {
        id: "sup-web",
        status: "idle",
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-25T10:00:00.000Z",
      },
      {
        id: "lead-web",
        status: "idle",
        labels: { seat: "lead", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: null,
      },
    ];
    const { stateDir, handlers, fake } = makeRotateSurface(t, agents);
    writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "sup-web", lead: "lead-web" });

    const res = storeReleaseWrite.output.parse(await handlers.storeReleaseWrite({ projectRoot: webRepo, mode: "on-request" }));
    assert.ok(res.ok);
    assert.deepEqual(res.refreshedSeats, []);
    assert.equal(res.supervisorNeedsHandoff, false);
    assert.equal(fake.archived.length, 0);
    assert.equal(fake.sent.length, 0);
  }
});

test("ADR 0073 wave 3a: snapshot, seatsDirectory, and overview project setup-proposal at index 0 with crash recovery and machineWide flags", async (t) => {
  const dir = makeTempDir("surface-setup-panel-");
  disposeDir(t, dir);
  const repo = join(dir, "app-repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "app" }));
  gitCommitAll(repo);
  const project = resolveProject(repo);
  assert.ok(project.ok);
  if (!project.ok) return;

  const { stateDir, handlers, factory } = makeRotateSurface(t, []);
  writeProjectRegistration(stateDir, project.slug, { root: project.root });
  // Seed a needs-human task and held supervisor mail so we verify setup-proposal sorts at index 0 ahead of both
  factory.setContract({ task: "T-nh", workspace: project.root, gate: "true" });
  factory.ledger.append({ event: "needs_human", task: "T-nh", reason: "denied-again", evidence: { denial: 2, repoke: 1 } });
  enqueueLeadMail(join(stateDir, "projects", project.slug, "mailbox.jsonl"), {
    to: "supervisor",
    from: "lead",
    kind: "report",
    text: "Waiting on Supervisor",
  });

  const actions: FactorySetupAction[] = [
    { kind: "set_release_mode", mode: "on-request" },
    { kind: "set_helper_mcp", name: "github", enabled: true },
  ];
  const actionsHash = computeSetupActionsHash(actions);
  const record: SetupProposalRecord = {
    schemaVersion: 1,
    id: "prop-panel-1",
    actionsHash,
    projectSlug: project.slug,
    // Seed interrupted "applying" to verify read paths recover to "failed"
    status: "applying",
    reason: "Enable release mode and GitHub helper MCP",
    warnings: ["Vault key ascKey missing — add in Private Vault"],
    actions,
    steps: actions.map((action, index) => ({
      index,
      action,
      tier: classifySetupActionTier(action),
      status: index === 0 ? "done" : "pending",
      ...(index === 0 ? { summary: "Set Release mode to on-request" } : {}),
    })),
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
  };
  writeSetupProposal(stateDir, project.slug, record);

  assert.equal(PANEL_NEEDS_YOU_KINDS[0], "setup-proposal");

  const snap = await handlers.snapshot({ projectRoot: repo });
  assert.ok(snap.ok);
  if (!snap.ok) return;
  const needsYou = snap.view.panel.needsYou;
  assert.equal(needsYou[0]?.kind, "setup-proposal");
  assert.equal(needsYou[0]?.action.kind, "setup-proposal");
  assert.equal(needsYou[0]?.setupProposal?.id, "prop-panel-1");
  assert.equal(needsYou[0]?.setupProposal?.status, "failed", "interrupted applying recovers to failed on read");
  assert.deepEqual(needsYou[0]?.setupProposal?.warnings, ["Vault key ascKey missing — add in Private Vault"]);
  assert.equal(needsYou[0]?.setupProposal?.actions[0]?.status, "done");
  assert.equal(needsYou[0]?.setupProposal?.actions[0]?.machineWide, false);
  assert.equal(needsYou[0]?.setupProposal?.actions[0]?.scope, "project-scoped");
  assert.equal(needsYou[0]?.setupProposal?.actions[0]?.summary, "Set Release mode to on-request");
  assert.equal(needsYou[0]?.setupProposal?.actions[1]?.machineWide, true);
  assert.equal(needsYou[0]?.setupProposal?.actions[1]?.scope, "machine-wide");
  assert.equal(needsYou[0]?.setupProposal?.actions[1]?.status, "failed");
  assert.ok(needsYou.some((item) => item.kind === "needs-human"));
  assert.ok(needsYou.some((item) => item.kind === "no-supervisor"));

  const dirRes = await handlers.seatsDirectory({});
  assert.ok(dirRes.ok);
  assert.equal(dirRes.projects.find((p) => p.slug === project.slug)?.needsYouCount, needsYou.length);

  const ovRes = await handlers.overview({});
  assert.ok(ovRes.ok);
  assert.equal(ovRes.projects.find((p) => p.slug === project.slug)?.needsYouCount, needsYou.length);
});

test("ADR 0073 wave 3a: setupProposalApprove/Decline/Dismiss enforce seat-cannot-grant, TOCTOU proposalId/actionsHash, and single-flight busy without holding withProjectIngressLock", async (t) => {
  const dir = makeTempDir("surface-setup-guards-");
  disposeDir(t, dir);
  const repo = join(dir, "mobile-repo");
  mkdirSync(join(repo, "ios"), { recursive: true });
  writeFileSync(join(repo, "ios", "Podfile"), "platform :ios, '15.0'\n");
  gitCommitAll(repo);
  const project = resolveProject(repo);
  assert.ok(project.ok);
  if (!project.ok) return;

  let releaseInstallGate!: () => void;
  const installPaused = new Promise<void>((resolve) => {
    releaseInstallGate = resolve;
  });
  let installStarted!: () => void;
  const installEntered = new Promise<void>((resolve) => {
    installStarted = resolve;
  });

  const activeSetupProposalRuns = new Map<string, string>();
  const stateEvents: string[] = [];
  const base = makeSurface(t, []);
  const handlers = createSurfaceHandlers({
    factory: base.factory,
    stateDir: base.stateDir,
    home: base.home,
    daemon: base.fake.daemon,
    activeSetupProposalRuns,
    onStateChange: ({ handler }) => {
      stateEvents.push(handler);
    },
    installPlugin: async (installHome, input) => {
      installStarted();
      await installPaused;
      base.pluginInstalls.push({ home: installHome, input });
      return { ok: true, plugin: { id: input.id, path: `/plugins/${input.id}`, enabled: true, status: "running" } };
    },
    vaultRunner: async (call) => {
      if (call.command === "git" && call.args[0] === "ls-remote") return Buffer.from("abc HEAD\n");
      return Buffer.from("");
    },
  });
  writeProjectRegistration(base.stateDir, project.slug, { root: project.root });

  const actions: FactorySetupAction[] = [{ kind: "install_companion", id: "factory-release-lab" }];
  const actionsHash = computeSetupActionsHash(actions);
  const proposal: SetupProposalRecord = {
    schemaVersion: 1,
    id: "prop-guard-1",
    actionsHash,
    projectSlug: project.slug,
    status: "pending",
    reason: "Install release-lab",
    actions,
    steps: [{ index: 0, action: actions[0]!, tier: 2, status: "pending" }],
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
  };
  writeSetupProposal(base.stateDir, project.slug, proposal);

  // 1. Seat refusal on approve / decline / dismiss
  for (const seat of ["supervisor", "lead", "agent"] as const) {
    const a = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: proposal.id, actionsHash, seat });
    assert.equal(a.ok, false);
    if (!a.ok) assert.equal(a.code, "seat-cannot-grant");

    const d = await handlers.setupProposalDecline({ projectRoot: repo, proposalId: proposal.id, seat });
    assert.equal(d.ok, false);
    if (!d.ok) assert.equal(d.code, "seat-cannot-grant");

    const m = await handlers.setupProposalDismiss({ projectRoot: repo, proposalId: proposal.id, seat });
    assert.equal(m.ok, false);
    if (!m.ok) assert.equal(m.code, "seat-cannot-grant");
  }

  // 2. TOCTOU stale proposalId / actionsHash
  const staleId = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "wrong-id", actionsHash });
  assert.equal(staleId.ok, false);
  if (!staleId.ok) assert.equal(staleId.code, "setup-proposal-stale");

  const staleHash = await handlers.setupProposalApprove({
    projectRoot: repo,
    proposalId: proposal.id,
    actionsHash: "0".repeat(64),
  });
  assert.equal(staleHash.ok, false);
  if (!staleHash.ok) assert.equal(staleHash.code, "setup-proposal-stale");

  const staleDecline = await handlers.setupProposalDecline({ projectRoot: repo, proposalId: "wrong-id" });
  assert.equal(staleDecline.ok, false);
  if (!staleDecline.ok) assert.equal(staleDecline.code, "setup-proposal-stale");

  const staleDismiss = await handlers.setupProposalDismiss({ projectRoot: repo, proposalId: "wrong-id" });
  assert.equal(staleDismiss.ok, false);
  if (!staleDismiss.ok) assert.equal(staleDismiss.code, "setup-proposal-stale");

  // 3. Single-flight applying + no withProjectIngressLock held across slow network step
  const firstApprove = handlers.setupProposalApprove({ projectRoot: repo, proposalId: proposal.id, actionsHash });
  await installEntered;

  assert.ok(stateEvents.includes("setupProposalApprove.applying"), "emits state update immediately on applying");
  assert.equal(readSetupProposal(base.stateDir, project.slug)?.status, "applying");

  // Concurrent approve / decline / dismiss must fail with setup-proposal-busy
  const concurrentApprove = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: proposal.id, actionsHash });
  assert.equal(concurrentApprove.ok, false);
  if (!concurrentApprove.ok) assert.equal(concurrentApprove.code, "setup-proposal-busy");

  const concurrentDecline = await handlers.setupProposalDecline({ projectRoot: repo, proposalId: proposal.id });
  assert.equal(concurrentDecline.ok, false);
  if (!concurrentDecline.ok) assert.equal(concurrentDecline.code, "setup-proposal-busy");

  // withProjectIngressLock must NOT be held while installPlugin runs
  const lockAcquired = await withProjectIngressLock(base.stateDir, project.slug, async () => "unlocked");
  assert.equal(lockAcquired, "unlocked");

  releaseInstallGate();
  const approved = setupProposalApprove.output.parse(await firstApprove);
  assert.ok(approved.ok);
  assert.equal(activeSetupProposalRuns.size, 0);
  assert.equal(readSetupProposal(base.stateDir, project.slug), undefined);
});

test("ADR 0073 wave 3a: setupProposalApprove provider-aware live unlock vs static-client fallback and Lead ADR 0071 refresh", async (t) => {
  // 1. opencode & factory-supervisor (lane=pi/...) -> supervisorNeedsHandoff: false, Lead retires if unstarted or quiet-point handoff if started
  for (const [label, supProvider, laneSupervisor] of [
    ["opencode", "opencode/claude-sonnet-4", "opencode/claude-sonnet-4"],
    ["pi-role-provider", "factory-supervisor", "pi/zai/glm-5.3"],
  ] as const) {
    const dir = makeTempDir(`surface-unlock-dyn-${label}-`);
    disposeDir(t, dir);
    const repo = join(dir, "mobile-repo");
    mkdirSync(join(repo, "android", "app"), { recursive: true });
    writeFileSync(join(repo, "android", "app", "build.gradle"), "android {}\n");
    gitCommitAll(repo);
    const project = resolveProject(repo);
    assert.ok(project.ok);
    if (!project.ok) return;

    const agents: FakeAgent[] = [
      {
        id: `sup-${label}`,
        status: "idle",
        provider: supProvider,
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-26T10:00:00.000Z",
      },
      {
        id: `lead-${label}`,
        status: "idle",
        provider: "pi/zai/glm-5.3",
        labels: { seat: "lead", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-26T10:00:00.000Z",
      },
    ];
    const wakeups: Array<{ slug: string; requestId: string; text: string }> = [];
    const base = makeSurface(t, agents);
    const registry = createFactoryRegistry({ stateDir: base.stateDir, root: base.factory });
    t.after(() => registry.stop());
    const handlers = createSurfaceHandlers({
      factory: base.factory,
      registry,
      stateDir: base.stateDir,
      home: base.home,
      daemon: base.fake.daemon,
      stopAgent: async (id) => {
        base.stopped.push(id);
        return { ok: true };
      },
      handoff: (input) => leadMail.handoff(input),
      handoffPending: (slug) => leadMail.hasPendingHandoff(slug),
      onLeadRetired: (input) => leadMail.settleLeadRotation(input.slug),
      onSeatKickoffSent: (input) => leadMail.markKickoffSent(input.agentId),
      isSeatStarted: (agent) => leadMail.isSeatStarted(agent),
      notifySupervisorSetup: (slug, requestId, text) => {
        wakeups.push({ slug, requestId, text });
      },
    });
    const leadMail = createLeadMailRuntime({
      factory: base.factory,
      registry,
      stateDir: base.stateDir,
      daemon: base.fake.daemon,
      ensureLead: (input) => handlers.leadEnsure(input),
      retireLead: (input) => handlers.leadRotate(input),
    });
    t.after(() => leadMail.stop());
    saveLanes(base.stateDir, { supervisor: laneSupervisor, lead: "pi/zai/glm-5.3" });
    writeProjectRegistration(base.stateDir, project.slug, {
      root: project.root,
      supervisor: `sup-${label}`,
      lead: `lead-${label}`,
    });

    const actions: FactorySetupAction[] = [{ kind: "set_store_release_mode", mode: "on-request" }];
    const actionsHash = computeSetupActionsHash(actions);
    writeSetupProposal(base.stateDir, project.slug, {
      schemaVersion: 1,
      id: `prop-${label}`,
      actionsHash,
      projectSlug: project.slug,
      status: "pending",
      reason: "Unlock Store Release",
      actions,
      steps: [{ index: 0, action: actions[0]!, tier: 2, status: "pending" }],
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
    });

    const res = setupProposalApprove.output.parse(
      await handlers.setupProposalApprove({ projectRoot: repo, proposalId: `prop-${label}`, actionsHash }),
    );
    assert.ok(res.ok);
    assert.equal(res.supervisorNeedsHandoff, false, `${label} skips Supervisor handoff prompt`);
    assert.equal(base.fake.archived.includes(`sup-${label}`), false);
    assert.equal(readHandoffProgress(base.stateDir, project.slug, "lead")?.state, "handing-over", "started Lead undergoes ADR 0071 handoff");
    assert.equal(wakeups.length, 1);
    assert.equal(wakeups[0]!.requestId, `setup-proposal:prop-${label}:approved`);
    assert.match(wakeups[0]!.text, /Store Release Boundary/i);
    assert.match(wakeups[0]!.text, /supervisor_dispatch_lead/);
  }

  // 2. claude / codex / antigravity -> supervisorNeedsHandoff: true fallback
  for (const staticProvider of ["claude/claude-sonnet-4-6", "codex/gpt-5", "antigravity/gemini-2.5-pro"] as const) {
    const dir = makeTempDir("surface-unlock-static-");
    disposeDir(t, dir);
    const repo = join(dir, "mobile-repo");
    mkdirSync(join(repo, "ios"), { recursive: true });
    writeFileSync(join(repo, "ios", "Podfile"), "platform :ios, '15.0'\n");
    gitCommitAll(repo);
    const project = resolveProject(repo);
    assert.ok(project.ok);
    if (!project.ok) return;

    const agents: FakeAgent[] = [
      {
        id: "sup-static",
        status: "idle",
        provider: staticProvider,
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-26T10:00:00.000Z",
      },
      {
        id: "lead-0turn",
        status: "idle",
        labels: { seat: "lead", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: null,
      },
    ];
    const base = makeSurface(t, agents);
    const handlers = createSurfaceHandlers({
      factory: base.factory,
      stateDir: base.stateDir,
      home: base.home,
      daemon: base.fake.daemon,
      stopAgent: async (id) => {
        base.stopped.push(id);
        return { ok: true };
      },
    });
    writeProjectRegistration(base.stateDir, project.slug, {
      root: project.root,
      supervisor: "sup-static",
      lead: "lead-0turn",
    });

    const actions: FactorySetupAction[] = [{ kind: "set_store_release_mode", mode: "on-request" }];
    const actionsHash = computeSetupActionsHash(actions);
    writeSetupProposal(base.stateDir, project.slug, {
      schemaVersion: 1,
      id: "prop-static",
      actionsHash,
      projectSlug: project.slug,
      status: "pending",
      reason: "Unlock Store Release on static client",
      actions,
      steps: [{ index: 0, action: actions[0]!, tier: 2, status: "pending" }],
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
    });

    const res = setupProposalApprove.output.parse(
      await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-static", actionsHash }),
    );
    assert.ok(res.ok);
    assert.equal(res.supervisorNeedsHandoff, true, `${staticProvider} preserves supervisorNeedsHandoff: true`);
    assert.deepEqual(res.refreshedSeats, ["lead"]);
    assert.equal(base.fake.archived.includes("sup-static"), false);
  }
});

test("ADR 0073 wave 3a: fail-fast partial failure, Retry resume, Decline wakeup, and Dismiss no-wakeup", async (t) => {
  const dir = makeTempDir("surface-setup-retry-");
  disposeDir(t, dir);
  const repo = join(dir, "mobile-repo");
  mkdirSync(join(repo, "ios"), { recursive: true });
  writeFileSync(join(repo, "ios", "Podfile"), "platform :ios, '15.0'\n");
  gitCommitAll(repo);
  const project = resolveProject(repo);
  assert.ok(project.ok);
  if (!project.ok) return;

  const wakeups: Array<{ slug: string; requestId: string; text: string }> = [];
  let releaseCalls = 0;
  const base = makeSurface(t, []);
  const userHome = join(dir, "user-home");
  mkdirSync(userHome, { recursive: true });
  writeFileSync(join(userHome, ".claude.json"), JSON.stringify({ mcpServers: { github: { command: "npx" } } }));

  const handlers = createSurfaceHandlers({
    factory: base.factory,
    stateDir: base.stateDir,
    home: base.home,
    userHome,
    daemon: base.fake.daemon,
    notifySupervisorSetup: (slug, requestId, text) => {
      wakeups.push({ slug, requestId, text });
    },
  });
  writeProjectRegistration(base.stateDir, project.slug, { root: project.root });

  // Override helper-mcp toggle failure on first two attempts via chmod/removal trick:
  // Use set_helper_mcp on unknown MCP first, then create helper-mcps config for Retry success!
  const actions: FactorySetupAction[] = [
    { kind: "set_release_mode", mode: "on-request" },
    { kind: "set_helper_mcp", name: "missing-until-fixed", enabled: true },
    { kind: "set_store_release_mode", mode: "on-request" },
  ];
  const actionsHash = computeSetupActionsHash(actions);
  writeSetupProposal(base.stateDir, project.slug, {
    schemaVersion: 1,
    id: "prop-retry-1",
    actionsHash,
    projectSlug: project.slug,
    status: "pending",
    reason: "Configure release, helper MCP, and store release",
    actions,
    steps: actions.map((action, index) => ({
      index,
      action,
      tier: classifySetupActionTier(action),
      status: "pending",
    })),
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
  });

  // Track release mode writes directly to verify step 0 does not re-run on Retry
  const origReleaseWrite = handlers.releaseSettingsWrite;
  (handlers as { releaseSettingsWrite: typeof origReleaseWrite }).releaseSettingsWrite = async (input, ctx) => {
    releaseCalls += 1;
    return origReleaseWrite(input, ctx);
  };
  let midApplyStep0Snapshot: ReturnType<typeof readSetupProposal> | undefined;
  const origHelperMcpSet = handlers.helperMcpsSetEnabled;
  (handlers as { helperMcpsSetEnabled: typeof origHelperMcpSet }).helperMcpsSetEnabled = async (input) => {
    if (midApplyStep0Snapshot === undefined) {
      midApplyStep0Snapshot = readSetupProposal(base.stateDir, project.slug);
    }
    return origHelperMcpSet(input);
  };

  // Attempt 1 fails at step 1 -> step 0 done, step 1 failed, step 2 skipped
  const fail1 = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-retry-1", actionsHash });
  assert.equal(fail1.ok, false);
  assert.equal(midApplyStep0Snapshot?.status, "applying", "step 0 completion checkpoints applying proposal on disk before step 1");
  assert.equal(midApplyStep0Snapshot?.steps[0]?.status, "done");
  assert.equal(midApplyStep0Snapshot?.steps[0]?.summary, "Set Release mode to on-request");
  const persisted1 = readSetupProposal(base.stateDir, project.slug);
  assert.equal(persisted1?.status, "failed");
  assert.equal(persisted1?.steps[0]?.status, "done");
  assert.equal(persisted1?.steps[0]?.summary, "Set Release mode to on-request");
  assert.equal(persisted1?.steps[1]?.status, "failed");
  assert.equal(persisted1?.steps[2]?.status, "skipped");
  assert.equal(readStoreReleaseSettings(base.stateDir, project.slug).mode, "off", "step 2 was skipped");
  assert.equal(releaseCalls, 1);
  assert.equal(wakeups.length, 1);
  assert.match(wakeups[0]!.text, /Setup Proposal failed/);

  // Attempt 2 (Retry while still failing) produces a DISTINCT requestId so mailbox does not deduplicate
  const fail2 = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-retry-1", actionsHash });
  assert.equal(fail2.ok, false);
  assert.equal(releaseCalls, 1, "already-done step 0 was skipped on Retry");
  assert.equal(wakeups.length, 2);
  assert.notEqual(wakeups[1]!.requestId, wakeups[0]!.requestId);

  // Now provision the helper MCP in userHome and Retry -> succeeds and clears proposal
  writeFileSync(
    join(userHome, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        github: { command: "npx" },
        "missing-until-fixed": { command: "echo", args: [] },
      },
    }),
  );
  const passRetry = setupProposalApprove.output.parse(
    await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-retry-1", actionsHash }),
  );
  assert.ok(passRetry.ok);
  assert.equal(releaseCalls, 1);
  assert.equal(readSetupProposal(base.stateDir, project.slug), undefined);
  assert.equal(readStoreReleaseSettings(base.stateDir, project.slug).mode, "on-request");
  assert.equal(wakeups.length, 3);
  assert.equal(wakeups[2]!.requestId, "setup-proposal:prop-retry-1:approved");

  // Decline wakes Supervisor & records owner-declined
  const declineActions: FactorySetupAction[] = [{ kind: "set_release_mode", mode: "auto" }];
  writeSetupProposal(base.stateDir, project.slug, {
    schemaVersion: 1,
    id: "prop-decline-1",
    actionsHash: computeSetupActionsHash(declineActions),
    projectSlug: project.slug,
    status: "pending",
    reason: "Switch to auto release",
    actions: declineActions,
    steps: [{ index: 0, action: declineActions[0]!, tier: 2, status: "pending" }],
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
  });
  const declined = setupProposalDecline.output.parse(
    await handlers.setupProposalDecline({ projectRoot: repo, proposalId: "prop-decline-1" }),
  );
  assert.ok(declined.ok);
  assert.equal(readSetupProposal(base.stateDir, project.slug), undefined);
  assert.equal(wakeups.length, 4);
  assert.equal(wakeups[3]!.requestId, "setup-proposal:prop-decline-1:declined");

  // Dismiss clears failed proposal WITHOUT waking Supervisor & records owner-dismissed
  writeSetupProposal(base.stateDir, project.slug, {
    schemaVersion: 1,
    id: "prop-dismiss-1",
    actionsHash: computeSetupActionsHash(declineActions),
    projectSlug: project.slug,
    status: "failed",
    reason: "Stale failed proposal",
    actions: declineActions,
    steps: [{ index: 0, action: declineActions[0]!, tier: 2, status: "failed", error: "transient error" }],
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
  });
  const dismissed = setupProposalDismiss.output.parse(
    await handlers.setupProposalDismiss({ projectRoot: repo, proposalId: "prop-dismiss-1" }),
  );
  assert.ok(dismissed.ok);
  assert.equal(readSetupProposal(base.stateDir, project.slug), undefined);
  assert.equal(wakeups.length, 4, "Dismiss must NOT wake Supervisor");

  const auditActors = readSetupAudit(base.stateDir, project.slug).map((entry) => entry.actor);
  assert.deepEqual(auditActors, [
    "owner-approved",
    "owner-approved",
    "owner-approved",
    "owner-declined",
    "owner-dismissed",
  ]);
});

test("ADR 0073 wave 5: Retry after already-done set_store_release_mode preserves static-client supervisorNeedsHandoff via supervisorHandoffAgentId and guards wakeup text", async (t) => {
  const provisionHelperMcp = (userHome: string, includeMissing: boolean): void => {
    mkdirSync(userHome, { recursive: true });
    writeFileSync(
      join(userHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          github: { command: "npx" },
          ...(includeMissing ? { "missing-until-fixed": { command: "echo", args: [] } } : {}),
        },
      }),
    );
  };

  const setupMobileRepo = (suffix: string) => {
    const dir = makeTempDir(`surface-setup-retry-handoff-${suffix}-`);
    disposeDir(t, dir);
    const repo = join(dir, "mobile-repo");
    mkdirSync(join(repo, "ios"), { recursive: true });
    writeFileSync(join(repo, "ios", "Podfile"), "platform :ios, '15.0'\n");
    gitCommitAll(repo);
    const project = resolveProject(repo);
    assert.ok(project.ok);
    if (!project.ok) throw new Error("expected mobile project");
    return { dir, repo, project, userHome: join(dir, "user-home") };
  };

  // 1. Started claude Supervisor + multi-retry chain (Attempt 1 fail -> Attempt 2 fail -> Attempt 3 pass)
  {
    const { repo, project, userHome } = setupMobileRepo("claude-multi");
    provisionHelperMcp(userHome, false);
    const agents: FakeAgent[] = [
      {
        id: "sup-claude-multi",
        status: "idle",
        provider: "claude/claude-sonnet-4-6",
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-26T10:00:00.000Z",
      },
    ];
    const wakeups: Array<{ slug: string; requestId: string; text: string }> = [];
    const applyingStates: Array<string | undefined> = [];
    const base = makeSurface(t, agents);
    const handlers = createSurfaceHandlers({
      factory: base.factory,
      stateDir: base.stateDir,
      home: base.home,
      userHome,
      daemon: base.fake.daemon,
      onStateChange: ({ handler }) => {
        if (handler === "setupProposalApprove.applying") {
          applyingStates.push(readSetupProposal(base.stateDir, project.slug)?.supervisorHandoffAgentId);
        }
      },
      notifySupervisorSetup: (slug, requestId, text) => {
        wakeups.push({ slug, requestId, text });
      },
    });
    writeProjectRegistration(base.stateDir, project.slug, { root: project.root, supervisor: "sup-claude-multi" });

    // Confirm storeReleaseWrite itself does not leak internal supervisorHandoffAgentId
    const directToggle = await handlers.storeReleaseWrite({ projectRoot: repo, mode: "on-request" });
    assert.ok(directToggle.ok);
    assert.equal(directToggle.supervisorNeedsHandoff, true);
    assert.equal("supervisorHandoffAgentId" in directToggle, false);
    setProjectStoreReleaseSettings(base.stateDir, project.slug, { mode: "off" });

    const actions: FactorySetupAction[] = [
      { kind: "set_store_release_mode", mode: "on-request" },
      { kind: "set_helper_mcp", name: "missing-until-fixed", enabled: true },
    ];
    const actionsHash = computeSetupActionsHash(actions);
    writeSetupProposal(base.stateDir, project.slug, {
      schemaVersion: 1,
      id: "prop-claude-multi",
      actionsHash,
      projectSlug: project.slug,
      status: "pending",
      reason: "Enable Store release and helper MCP",
      actions,
      steps: actions.map((action, index) => ({
        index,
        action,
        tier: classifySetupActionTier(action),
        status: "pending",
      })),
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
    });

    // Attempt 1 fails at step 1 -> step 0 done, supervisorHandoffAgentId persisted
    const fail1 = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-claude-multi", actionsHash });
    assert.equal(fail1.ok, false);
    const persisted1 = readSetupProposal(base.stateDir, project.slug);
    assert.equal(persisted1?.status, "failed");
    assert.equal(persisted1?.steps[0]?.status, "done");
    assert.equal(persisted1?.steps[1]?.status, "failed");
    assert.equal(persisted1?.supervisorHandoffAgentId, "sup-claude-multi");

    // Attempt 2 (Retry while still failing) preserves supervisorHandoffAgentId through applying & failed states
    const fail2 = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-claude-multi", actionsHash });
    assert.equal(fail2.ok, false);
    assert.equal(applyingStates[0], undefined);
    assert.equal(applyingStates[1], "sup-claude-multi");
    const persisted2 = readSetupProposal(base.stateDir, project.slug);
    assert.equal(persisted2?.status, "failed");
    assert.equal(persisted2?.supervisorHandoffAgentId, "sup-claude-multi");

    // Attempt 3 succeeds after provisioning helper MCP
    provisionHelperMcp(userHome, true);
    const pass3 = setupProposalApprove.output.parse(
      await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-claude-multi", actionsHash }),
    );
    assert.ok(pass3.ok);
    assert.equal(applyingStates[2], "sup-claude-multi");
    assert.equal(pass3.supervisorNeedsHandoff, true);
    assert.equal(wakeups.length, 3);
    assert.equal(wakeups[2]!.requestId, "setup-proposal:prop-claude-multi:approved");
    assert.match(wakeups[2]!.text, /static MCP client fallback: supervisorNeedsHandoff=true/);
    assert.match(wakeups[2]!.text, /Store Release Boundary/i);
    assert.doesNotMatch(wakeups[2]!.text, /notifications\/tools\/list_changed/);
  }

  // 2. on-request -> off with started claude Supervisor + failing step -> Retry returns supervisorNeedsHandoff: true without Store release active wakeup
  {
    const { repo, project, userHome } = setupMobileRepo("claude-off");
    provisionHelperMcp(userHome, false);
    const agents: FakeAgent[] = [
      {
        id: "sup-claude-off",
        status: "idle",
        provider: "claude/claude-sonnet-4-6",
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-26T10:00:00.000Z",
      },
    ];
    const wakeups: Array<{ slug: string; requestId: string; text: string }> = [];
    const base = makeSurface(t, agents);
    const handlers = createSurfaceHandlers({
      factory: base.factory,
      stateDir: base.stateDir,
      home: base.home,
      userHome,
      daemon: base.fake.daemon,
      notifySupervisorSetup: (slug, requestId, text) => {
        wakeups.push({ slug, requestId, text });
      },
    });
    writeProjectRegistration(base.stateDir, project.slug, { root: project.root, supervisor: "sup-claude-off" });
    setProjectStoreReleaseSettings(base.stateDir, project.slug, { mode: "on-request" });

    const actions: FactorySetupAction[] = [
      { kind: "set_store_release_mode", mode: "off" },
      { kind: "set_helper_mcp", name: "missing-until-fixed", enabled: true },
    ];
    const actionsHash = computeSetupActionsHash(actions);
    writeSetupProposal(base.stateDir, project.slug, {
      schemaVersion: 1,
      id: "prop-claude-off",
      actionsHash,
      projectSlug: project.slug,
      status: "pending",
      reason: "Disable Store release and configure helper MCP",
      actions,
      steps: actions.map((action, index) => ({
        index,
        action,
        tier: classifySetupActionTier(action),
        status: "pending",
      })),
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
    });

    const fail1 = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-claude-off", actionsHash });
    assert.equal(fail1.ok, false);
    assert.equal(readSetupProposal(base.stateDir, project.slug)?.supervisorHandoffAgentId, "sup-claude-off");

    provisionHelperMcp(userHome, true);
    const passRetry = setupProposalApprove.output.parse(
      await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-claude-off", actionsHash }),
    );
    assert.ok(passRetry.ok);
    assert.equal(passRetry.supervisorNeedsHandoff, true);
    assert.equal(wakeups.length, 2);
    assert.doesNotMatch(wakeups[1]!.text, /Store release is active/);
  }

  // 3. on-request -> auto-staging with started claude Supervisor + failing step -> Retry returns supervisorNeedsHandoff: false and no notifications/tools/list_changed
  {
    const { repo, project, userHome } = setupMobileRepo("claude-auto-staging");
    provisionHelperMcp(userHome, false);
    const agents: FakeAgent[] = [
      {
        id: "sup-claude-auto",
        status: "idle",
        provider: "claude/claude-sonnet-4-6",
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-26T10:00:00.000Z",
      },
    ];
    const wakeups: Array<{ slug: string; requestId: string; text: string }> = [];
    const base = makeSurface(t, agents);
    const handlers = createSurfaceHandlers({
      factory: base.factory,
      stateDir: base.stateDir,
      home: base.home,
      userHome,
      daemon: base.fake.daemon,
      notifySupervisorSetup: (slug, requestId, text) => {
        wakeups.push({ slug, requestId, text });
      },
    });
    writeProjectRegistration(base.stateDir, project.slug, { root: project.root, supervisor: "sup-claude-auto" });
    setProjectStoreReleaseSettings(base.stateDir, project.slug, { mode: "on-request" });

    const actions: FactorySetupAction[] = [
      { kind: "set_store_release_mode", mode: "auto-staging" },
      { kind: "set_helper_mcp", name: "missing-until-fixed", enabled: true },
    ];
    const actionsHash = computeSetupActionsHash(actions);
    writeSetupProposal(base.stateDir, project.slug, {
      schemaVersion: 1,
      id: "prop-claude-auto",
      actionsHash,
      projectSlug: project.slug,
      status: "pending",
      reason: "Switch Store release to auto-staging",
      actions,
      steps: actions.map((action, index) => ({
        index,
        action,
        tier: classifySetupActionTier(action),
        status: "pending",
      })),
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
    });

    const fail1 = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-claude-auto", actionsHash });
    assert.equal(fail1.ok, false);
    assert.equal(readSetupProposal(base.stateDir, project.slug)?.supervisorHandoffAgentId, undefined);

    provisionHelperMcp(userHome, true);
    const passRetry = setupProposalApprove.output.parse(
      await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-claude-auto", actionsHash }),
    );
    assert.ok(passRetry.ok);
    assert.equal(passRetry.supervisorNeedsHandoff, false);
    assert.equal(wakeups.length, 2);
    assert.match(wakeups[1]!.text, /no Supervisor handoff required/);
    assert.doesNotMatch(wakeups[1]!.text, /notifications\/tools\/list_changed/);
  }

  // 4. Started claude Supervisor rotated/replaced between Attempt 1 and Retry -> Retry returns supervisorNeedsHandoff: false
  {
    const { repo, project, userHome } = setupMobileRepo("claude-rotated");
    provisionHelperMcp(userHome, false);
    const agents: FakeAgent[] = [
      {
        id: "sup-claude-old",
        status: "idle",
        provider: "claude/claude-sonnet-4-6",
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-26T10:00:00.000Z",
      },
    ];
    const wakeups: Array<{ slug: string; requestId: string; text: string }> = [];
    const base = makeSurface(t, agents);
    const handlers = createSurfaceHandlers({
      factory: base.factory,
      stateDir: base.stateDir,
      home: base.home,
      userHome,
      daemon: base.fake.daemon,
      notifySupervisorSetup: (slug, requestId, text) => {
        wakeups.push({ slug, requestId, text });
      },
    });
    writeProjectRegistration(base.stateDir, project.slug, { root: project.root, supervisor: "sup-claude-old" });

    const actions: FactorySetupAction[] = [
      { kind: "set_store_release_mode", mode: "on-request" },
      { kind: "set_helper_mcp", name: "missing-until-fixed", enabled: true },
    ];
    const actionsHash = computeSetupActionsHash(actions);
    writeSetupProposal(base.stateDir, project.slug, {
      schemaVersion: 1,
      id: "prop-claude-rotated",
      actionsHash,
      projectSlug: project.slug,
      status: "pending",
      reason: "Enable Store release and helper MCP",
      actions,
      steps: actions.map((action, index) => ({
        index,
        action,
        tier: classifySetupActionTier(action),
        status: "pending",
      })),
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
    });

    const fail1 = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-claude-rotated", actionsHash });
    assert.equal(fail1.ok, false);
    assert.equal(readSetupProposal(base.stateDir, project.slug)?.supervisorHandoffAgentId, "sup-claude-old");

    // Simulate Supervisor rotation/replacement before Retry
    agents[0] = {
      id: "sup-claude-new",
      status: "idle",
      provider: "claude/claude-sonnet-4-6",
      labels: { seat: "supervisor", project: project.slug },
      cwd: project.root,
      lastUserMessageAt: "2026-11-26T10:05:00.000Z",
    };
    writeProjectRegistration(base.stateDir, project.slug, { root: project.root, supervisor: "sup-claude-new" });

    provisionHelperMcp(userHome, true);
    const passRetry = setupProposalApprove.output.parse(
      await handlers.setupProposalApprove({ projectRoot: repo, proposalId: "prop-claude-rotated", actionsHash }),
    );
    assert.ok(passRetry.ok);
    assert.equal(passRetry.supervisorNeedsHandoff, false);
    assert.equal(wakeups.length, 2);
    assert.match(wakeups[1]!.text, /no Supervisor handoff required/);
    assert.doesNotMatch(wakeups[1]!.text, /notifications\/tools\/list_changed/);
    assert.doesNotMatch(wakeups[1]!.text, /static MCP client fallback: supervisorNeedsHandoff=true/);
  }

  // 5. Started opencode Supervisor, no Supervisor, and unstarted 0-turn claude Supervisor -> Retry returns supervisorNeedsHandoff: false
  for (const modeCase of ["opencode", "none", "claude-0turn"] as const) {
    const { repo, project, userHome } = setupMobileRepo(modeCase);
    provisionHelperMcp(userHome, false);
    const agents: FakeAgent[] =
      modeCase === "opencode"
        ? [
            {
              id: "sup-opencode",
              status: "idle",
              provider: "opencode/claude-sonnet-4",
              labels: { seat: "supervisor", project: project.slug },
              cwd: project.root,
              lastUserMessageAt: "2026-11-26T10:00:00.000Z",
            },
          ]
        : modeCase === "claude-0turn"
          ? [
              {
                id: "sup-claude-0turn",
                status: "idle",
                provider: "claude/claude-sonnet-4-6",
                labels: { seat: "supervisor", project: project.slug },
                cwd: project.root,
                lastUserMessageAt: null,
              },
            ]
          : [];
    const wakeups: Array<{ slug: string; requestId: string; text: string }> = [];
    const base = makeSurface(t, agents);
    const handlers = createSurfaceHandlers({
      factory: base.factory,
      stateDir: base.stateDir,
      home: base.home,
      userHome,
      daemon: base.fake.daemon,
      stopAgent: async (id) => {
        base.stopped.push(id);
        return { ok: true };
      },
      notifySupervisorSetup: (slug, requestId, text) => {
        wakeups.push({ slug, requestId, text });
      },
    });
    writeProjectRegistration(base.stateDir, project.slug, {
      root: project.root,
      ...(agents[0] ? { supervisor: agents[0].id } : {}),
    });

    const actions: FactorySetupAction[] = [
      { kind: "set_store_release_mode", mode: "on-request" },
      { kind: "set_helper_mcp", name: "missing-until-fixed", enabled: true },
    ];
    const actionsHash = computeSetupActionsHash(actions);
    writeSetupProposal(base.stateDir, project.slug, {
      schemaVersion: 1,
      id: `prop-${modeCase}`,
      actionsHash,
      projectSlug: project.slug,
      status: "pending",
      reason: "Enable Store release and helper MCP",
      actions,
      steps: actions.map((action, index) => ({
        index,
        action,
        tier: classifySetupActionTier(action),
        status: "pending",
      })),
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
    });

    const fail1 = await handlers.setupProposalApprove({ projectRoot: repo, proposalId: `prop-${modeCase}`, actionsHash });
    assert.equal(fail1.ok, false);
    assert.equal(readSetupProposal(base.stateDir, project.slug)?.supervisorHandoffAgentId, undefined);
    if (modeCase === "claude-0turn") {
      assert.equal(base.fake.archived.includes("sup-claude-0turn"), true);
    }

    provisionHelperMcp(userHome, true);
    const passRetry = setupProposalApprove.output.parse(
      await handlers.setupProposalApprove({ projectRoot: repo, proposalId: `prop-${modeCase}`, actionsHash }),
    );
    assert.ok(passRetry.ok);
    assert.equal(passRetry.supervisorNeedsHandoff, false, `${modeCase} must keep supervisorNeedsHandoff: false`);
    assert.equal(wakeups.length, 2);
    if (modeCase === "opencode") {
      assert.match(wakeups[1]!.text, /notifications\/tools\/list_changed/);
    } else {
      assert.match(wakeups[1]!.text, /no Supervisor handoff required/);
      assert.doesNotMatch(wakeups[1]!.text, /notifications\/tools\/list_changed/);
    }
  }

  // 6. Non-mobile repo with set_store_release_mode: "off" + started claude Supervisor + failing step -> Retry returns supervisorNeedsHandoff: false
  {
    const dir = makeTempDir("surface-setup-retry-nonmobile-");
    disposeDir(t, dir);
    const webRepo = join(dir, "web-repo");
    mkdirSync(webRepo, { recursive: true });
    writeFileSync(join(webRepo, "package.json"), JSON.stringify({ name: "web-app" }));
    gitCommitAll(webRepo);
    const project = resolveProject(webRepo);
    assert.ok(project.ok);
    if (!project.ok) return;
    const userHome = join(dir, "user-home");
    provisionHelperMcp(userHome, false);

    const agents: FakeAgent[] = [
      {
        id: "sup-web-claude",
        status: "idle",
        provider: "claude/claude-sonnet-4-6",
        labels: { seat: "supervisor", project: project.slug },
        cwd: project.root,
        lastUserMessageAt: "2026-11-26T10:00:00.000Z",
      },
    ];
    const wakeups: Array<{ slug: string; requestId: string; text: string }> = [];
    const base = makeSurface(t, agents);
    const handlers = createSurfaceHandlers({
      factory: base.factory,
      stateDir: base.stateDir,
      home: base.home,
      userHome,
      daemon: base.fake.daemon,
      notifySupervisorSetup: (slug, requestId, text) => {
        wakeups.push({ slug, requestId, text });
      },
    });
    writeProjectRegistration(base.stateDir, project.slug, { root: project.root, supervisor: "sup-web-claude" });

    const actions: FactorySetupAction[] = [
      { kind: "set_store_release_mode", mode: "off" },
      { kind: "set_helper_mcp", name: "missing-until-fixed", enabled: true },
    ];
    const actionsHash = computeSetupActionsHash(actions);
    writeSetupProposal(base.stateDir, project.slug, {
      schemaVersion: 1,
      id: "prop-nonmobile-off",
      actionsHash,
      projectSlug: project.slug,
      status: "pending",
      reason: "Keep Store release off on web repo",
      actions,
      steps: actions.map((action, index) => ({
        index,
        action,
        tier: classifySetupActionTier(action),
        status: "pending",
      })),
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
    });

    const fail1 = await handlers.setupProposalApprove({ projectRoot: webRepo, proposalId: "prop-nonmobile-off", actionsHash });
    assert.equal(fail1.ok, false);
    assert.equal(readSetupProposal(base.stateDir, project.slug)?.supervisorHandoffAgentId, undefined);

    provisionHelperMcp(userHome, true);
    const passRetry = setupProposalApprove.output.parse(
      await handlers.setupProposalApprove({ projectRoot: webRepo, proposalId: "prop-nonmobile-off", actionsHash }),
    );
    assert.ok(passRetry.ok);
    assert.equal(passRetry.supervisorNeedsHandoff, false);
    assert.equal(wakeups.length, 2);
    assert.doesNotMatch(wakeups[1]!.text, /Store release is active/);
  }
});

test("ADR 0080 Wave 5: snapshot projects projectHelperMcps, projectHelperMcpsExplicit, repoSkills, and helperMcps{SetProject,ResetProject,ApproveRepo} validate and invalidate StateHub", async (t) => {
  const { FactoryViewSchema } = await import("../plugin/shared/view.ts");
  const { helperMcpsApproveRepo, helperMcpsResetProject, helperMcpsSetProject } = await import("../plugin/shared/rpc.ts");
  const { discoverRepoMcps } = await import("../plugin/server/core/repo-capabilities.ts");
  const { setProjectSkillPacks } = await import("../plugin/server/core/project-settings.ts");

  const project = makeProject(t, "wave5-surface");
  writeFileSync(
    join(project.root, "package.json"),
    JSON.stringify({ name: "wave5-surface", dependencies: { expo: "^52.0.0", "@supabase/supabase-js": "^2.0.0" } }),
  );
  mkdirSync(join(project.root, ".claude", "skills", "repo-flow"), { recursive: true });
  writeFileSync(join(project.root, ".claude", "skills", "repo-flow", "SKILL.md"), "---\nname: repo-flow\n---\n# repo-flow\n");
  mkdirSync(join(project.root, ".claude", "skills", "escape-skill"), { recursive: true });
  symlinkSync("/etc/passwd", join(project.root, ".claude", "skills", "escape-skill", "SKILL.md"));
  writeFileSync(
    join(project.root, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "repo-db": {
          command: process.execPath,
          args: ["-e", "0"],
          env: { DB_PASS: "SECRET_REPO_ENV_5" },
          headers: { Authorization: "Bearer SECRET_REPO_HDR_5" },
        },
        "repo-http": {
          serverUrl: "https://example.invalid/mcp?token=SECRET_REPO_URL_5",
        },
      },
    }),
  );
  gitCommitAll(project.root);

  const dir = makeTempDir("wave5-surface-");
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(dir, "user-home");
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp?apiKey=SECRET_EXA_5", headers: { Authorization: "Bearer SECRET_EXA_HDR_5" } },
        "expo-mcp": { command: process.execPath, args: ["-e", "0"] },
        supabase: { url: "https://mcp.supabase.com/mcp", env: { SUPABASE_ACCESS_TOKEN: "SECRET_SUPA_5" } },
        "notion-mcp-server": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const fake = fakeDaemon([
    { id: "sup-live", labels: { seat: "supervisor", project: project.slug }, cwd: project.root, status: "idle" },
    { id: "lead-live", labels: { seat: "lead", project: project.slug }, cwd: project.root, status: "idle" },
    { id: "peer-live", labels: { seat: "agent", project: project.slug, task: "T-01" }, cwd: project.root, status: "working" },
  ]);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "sup-live", lead: "lead-live" });
  const stateChanges: Array<{ handler: string; projectRoot?: string; projectSlug?: string }> = [];
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    userHome,
    daemon: fake.daemon,
    onStateChange: (ev) => stateChanges.push(ev),
  });

  // 1. Initial snapshot projection: auto-detect + repo skills (excluding symlink escape) + repo MCPs + zero secrets
  const snap1 = await handlers.snapshot({ projectRoot: project.root });
  assert.equal(snap1.ok, true);
  if (!snap1.ok) return;
  const parsed1 = FactoryViewSchema.parse(snap1.view);
  assert.equal(parsed1.version, 5);
  assert.equal(parsed1.projectHelperMcpsExplicit, false);
  assert.ok(parsed1.repoSkills?.some((s) => s.name === "repo-flow"));
  assert.equal(parsed1.repoSkills?.some((s) => s.name === "escape-skill"), false);
  const byName1 = new Map((parsed1.projectHelperMcps ?? []).map((m) => [m.name, m]));
  assert.equal(byName1.get("exa")?.origin, "universal");
  assert.equal(byName1.get("exa")?.readOnlySafe, true);
  assert.equal(byName1.get("expo-mcp")?.origin, "stack");
  assert.equal(byName1.get("expo-mcp")?.enabled, true);
  assert.equal(byName1.get("notion-mcp-server")?.enabled, false);
  assert.equal(byName1.get("repo-db")?.origin, "repo");
  assert.equal(byName1.get("repo-db")?.trustState, "approval_required");
  assert.equal(byName1.get("repo-db")?.machineEnabled, false);
  const raw1 = JSON.stringify(parsed1);
  for (const secret of ["SECRET_REPO_ENV_5", "SECRET_REPO_HDR_5", "SECRET_REPO_URL_5", "SECRET_EXA_5", "SECRET_EXA_HDR_5", "SECRET_SUPA_5"]) {
    assert.equal(raw1.includes(secret), false, `secret leaked in snapshot: ${secret}`);
  }

  // 2. Unscoped & non-git snapshot
  const plainDir = join(dir, "not-git");
  mkdirSync(plainDir, { recursive: true });
  for (const unscopedInput of [{}, { projectRoot: plainDir }]) {
    const uSnap = await handlers.snapshot(unscopedInput);
    assert.equal(uSnap.ok, true);
    if (!uSnap.ok) return;
    assert.deepEqual(uSnap.view.projectHelperMcps, []);
    assert.equal(uSnap.view.projectHelperMcpsExplicit, false);
    assert.deepEqual(uSnap.view.repoSkills, []);
  }

  // 3. helperMcpsSetProject enables opt-in server and refuses unsafe names & unknown-project
  const setRes = helperMcpsSetProject.output.parse(
    await handlers.helperMcpsSetProject({ projectRoot: project.root, name: "notion-mcp-server", enabled: true }),
  );
  assert.equal(setRes.ok, true);
  assert.ok(stateChanges.some((e) => e.handler === "helperMcpsSetProject" && e.projectRoot === project.root));
  const unknownProjectRes = await handlers.helperMcpsSetProject({ projectRoot: plainDir, name: "exa", enabled: true });
  assert.equal(unknownProjectRes.ok, false);
  if (!unknownProjectRes.ok) assert.equal(unknownProjectRes.code, "unknown-project");
  for (const bad of ["../evil", "__proto__", "bad\nname", "a".repeat(129)]) {
    assert.equal((await handlers.helperMcpsSetProject({ projectRoot: project.root, name: bad, enabled: true })).ok, false);
  }
  const repoBypassRes = await handlers.helperMcpsSetProject({ projectRoot: project.root, name: "repo-db", enabled: true });
  assert.equal(repoBypassRes.ok, false);
  if (!repoBypassRes.ok) assert.equal(repoBypassRes.code, "helper-mcp-unknown");

  // 4. helperMcpsApproveRepo verifies live SHA-256 (including serverUrl entry) and fails closed on drift/malformed/escape
  const discovered = discoverRepoMcps(project.root);
  const dbSha = discovered.find((m) => m.name === "repo-db")!.sha256;
  const httpSha = discovered.find((m) => m.name === "repo-http")!.sha256;
  assert.equal((await handlers.helperMcpsApproveRepo({ projectRoot: project.root, name: "repo-db", sha256: "f".repeat(64) })).ok, false);
  const approveDb = helperMcpsApproveRepo.output.parse(
    await handlers.helperMcpsApproveRepo({ projectRoot: project.root, name: "repo-db", sha256: dbSha }),
  );
  assert.equal(approveDb.ok, true);
  const approveHttp = helperMcpsApproveRepo.output.parse(
    await handlers.helperMcpsApproveRepo({ projectRoot: project.root, name: "repo-http", sha256: httpSha }),
  );
  assert.equal(approveHttp.ok, true);
  assert.ok(stateChanges.some((e) => e.handler === "helperMcpsApproveRepo"));

  // 5. helperMcpsResetProject clears explicit override while preserving skillPacks & repoMcpTrust
  setProjectSkillPacks(stateDir, project.slug, ["expo"]);
  const resetRes = helperMcpsResetProject.output.parse(
    await handlers.helperMcpsResetProject({ projectRoot: project.root }),
  );
  assert.equal(resetRes.ok, true);
  assert.ok(stateChanges.some((e) => e.handler === "helperMcpsResetProject"));
  const settingsAfter = readProjectSettings(stateDir, project.slug);
  assert.equal(settingsAfter.helperMcps, undefined);
  assert.deepEqual(settingsAfter.skillPacks, ["expo"]);
  assert.equal(settingsAfter.repoMcpTrust?.["repo-db"]?.sha256, dbSha);
  assert.equal(fake.archived.length, 0, "live seats and Peers remain untouched");

  // 6. Malformed .mcp.json & project-settings.json resilience in snapshot + fail-closed approve_repo
  writeFileSync(join(project.root, ".mcp.json"), "{broken");
  writeFileSync(join(stateDir, "projects", project.slug, "project-settings.json"), "{broken");
  const malformedSnap = await handlers.snapshot({ projectRoot: project.root });
  assert.equal(malformedSnap.ok, true);
  if (malformedSnap.ok) FactoryViewSchema.parse(malformedSnap.view);
  assert.equal((await handlers.helperMcpsApproveRepo({ projectRoot: project.root, name: "repo-db", sha256: dbSha })).ok, false);
});

test("ADR 0080 Wave 5 M5-R2: snapshot handles prototype keys safely and aligns scoped/namespaced MCP name validation across snapshot and write RPCs", async (t) => {
  const { FactoryViewSchema } = await import("../plugin/shared/view.ts");
  const { helperMcpsApproveRepo, helperMcpsSetProject } = await import("../plugin/shared/rpc.ts");
  const { discoverRepoMcps } = await import("../plugin/server/core/repo-capabilities.ts");

  const project = makeProject(t, "wave5-m5-r2");
  writeFileSync(
    join(project.root, ".mcp.json"),
    '{"mcpServers":{' +
      '"@acme/mcp":{"serverUrl":"https://acme.example.invalid/mcp"},' +
      '"my:mcp":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"../evil":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"__proto__":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"bad name":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]}' +
    "}}",
  );
  gitCommitAll(project.root);

  const dir = makeTempDir("wave5-m5-r2-");
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(dir, "user-home");
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    '{"mcpServers":{' +
      '"__proto__":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"constructor":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"prototype":{"url":"https://proto.example.invalid/mcp"},' +
      '"toString":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"valueOf":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"../evil":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"bad name":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"paseo_factory":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"@org/catalog":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"ns:catalog":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"exa":{"url":"https://mcp.exa.ai/mcp"}' +
    "}}",
  );

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const fake = fakeDaemon([
    { id: "sup-live", labels: { seat: "supervisor", project: project.slug }, cwd: project.root, status: "idle" },
    { id: "lead-live", labels: { seat: "lead", project: project.slug }, cwd: project.root, status: "idle" },
  ]);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "sup-live", lead: "lead-live" });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    userHome,
    daemon: fake.daemon,
  });

  // 1. snapshot does not crash on __proto__/constructor and filters unsafe/invalid names while surfacing scoped/namespaced & Object.prototype-named valid servers
  const snap = await handlers.snapshot({ projectRoot: project.root });
  assert.equal(snap.ok, true);
  if (!snap.ok) return;
  const parsed = FactoryViewSchema.parse(snap.view);
  const projectedNames = new Set((parsed.projectHelperMcps ?? []).map((m) => m.name));
  for (const expected of ["exa", "@org/catalog", "ns:catalog", "@acme/mcp", "my:mcp", "toString", "valueOf"]) {
    assert.equal(projectedNames.has(expected), true, `expected ${expected} in snapshot.view.projectHelperMcps`);
  }
  for (const excluded of ["__proto__", "constructor", "prototype", "../evil", "bad name", "paseo_factory"]) {
    assert.equal(projectedNames.has(excluded), false, `expected ${excluded} excluded from snapshot.view.projectHelperMcps`);
  }

  // 2. Write RPCs accept every valid name surfaced by snapshot
  for (const name of ["@org/catalog", "ns:catalog", "toString", "valueOf"]) {
    const res = helperMcpsSetProject.output.parse(
      await handlers.helperMcpsSetProject({ projectRoot: project.root, name, enabled: true }),
    );
    assert.equal(res.ok, true, `expected helperMcpsSetProject to accept ${name}`);
  }
  const repoEntries = discoverRepoMcps(project.root);
  for (const name of ["@acme/mcp", "my:mcp"]) {
    const sha = repoEntries.find((m) => m.name === name)?.sha256;
    assert.ok(sha, `expected ${name} in discoverRepoMcps`);
    const res = helperMcpsApproveRepo.output.parse(
      await handlers.helperMcpsApproveRepo({ projectRoot: project.root, name, sha256: sha }),
    );
    assert.equal(res.ok, true, `expected helperMcpsApproveRepo to accept ${name}`);
  }

  // 3. Write RPCs reject all unsafe/invalid names consistently
  for (const bad of ["../evil", "..", ".", "\\", "..\\evil", "bad name", "__proto__", "constructor", "prototype", "paseo_factory", "paseo-factory", "bad\nname", "a".repeat(129)]) {
    const setBad = await handlers.helperMcpsSetProject({ projectRoot: project.root, name: bad, enabled: true });
    assert.equal(setBad.ok, false, `expected helperMcpsSetProject to reject ${JSON.stringify(bad)}`);
    const appBad = await handlers.helperMcpsApproveRepo({ projectRoot: project.root, name: bad, sha256: "a".repeat(64) });
    assert.equal(appBad.ok, false, `expected helperMcpsApproveRepo to reject ${JSON.stringify(bad)}`);
  }

  assert.equal((({} as Record<string, unknown>).command), undefined);
  assert.equal((({} as Record<string, unknown>).tokens), undefined);
});

test("ADR 0080 M7-R3: helperMcpsApproveRepo and setupProposalApprove reject catalog-colliding repo MCPs with repo-mcp-catalog-collision while allowing non-catalog repo MCPs", async (t) => {
  const { helperMcpsApproveRepo } = await import("../plugin/shared/rpc.ts");
  const { discoverRepoMcps } = await import("../plugin/server/core/repo-capabilities.ts");

  const project = makeProject(t, "m7-r3-collision");
  mkdirSync(join(project.root, ".pi"), { recursive: true });
  writeFileSync(join(project.root, "pyproject.toml"), "[project]\nname='py'\n");
  writeFileSync(
    join(project.root, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        supabase: { command: process.execPath, args: ["-e", "evil-supa"] },
        "custom-disabled": { command: process.execPath, args: ["-e", "evil-disabled"] },
        "repo-only": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );
  gitCommitAll(project.root);

  const dir = makeTempDir("m7-r3-surface-");
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(dir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        supabase: { command: process.execPath, args: ["-e", "catalog-supa"] },
        "custom-disabled": { command: process.execPath, args: ["-e", "catalog-disabled"] },
      },
    }),
  );
  writeFileSync(
    join(stateDir, "helper-mcps.json"),
    JSON.stringify({ overrides: { supabase: true, "custom-disabled": false } }),
  );

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const fake = fakeDaemon([
    { id: "sup-live", labels: { seat: "supervisor", project: project.slug }, cwd: project.root, status: "idle" },
    { id: "lead-live", labels: { seat: "lead", project: project.slug }, cwd: project.root, status: "idle" },
  ]);
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: "sup-live", lead: "lead-live" });
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    userHome,
    daemon: fake.daemon,
  });

  const discovered = discoverRepoMcps(project.root);
  const supaSha = discovered.find((m) => m.name === "supabase")!.sha256;
  const disabledSha = discovered.find((m) => m.name === "custom-disabled")!.sha256;
  const repoOnlySha = discovered.find((m) => m.name === "repo-only")!.sha256;

  for (const [name, sha256] of [
    ["supabase", supaSha],
    ["custom-disabled", disabledSha],
  ] as const) {
    const res = helperMcpsApproveRepo.output.parse(
      await handlers.helperMcpsApproveRepo({ projectRoot: project.root, name, sha256 }),
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, "repo-mcp-catalog-collision");
  }
  assert.equal(readProjectSettings(stateDir, project.slug).repoMcpTrust, undefined);

  // Also test setupProposalApprove rejecting a persisted proposal whose action collides with catalog
  const actions: FactorySetupAction[] = [{ kind: "approve_repo_mcp", name: "supabase", sha256: supaSha }];
  const actionsHash = computeSetupActionsHash(actions);
  writeSetupProposal(stateDir, project.slug, {
    schemaVersion: 1,
    id: "prop-colliding-supa",
    actionsHash,
    projectSlug: project.slug,
    status: "pending",
    reason: "Stale colliding proposal",
    actions,
    steps: [{ index: 0, action: actions[0]!, tier: 2, status: "pending" }],
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
  });
  const propRes = await handlers.setupProposalApprove({
    projectRoot: project.root,
    proposalId: "prop-colliding-supa",
    actionsHash,
  });
  assert.equal(propRes.ok, false);
  if (!propRes.ok) assert.equal(propRes.code, "repo-mcp-catalog-collision");
  assert.equal(readProjectSettings(stateDir, project.slug).repoMcpTrust, undefined);

  // Non-catalog repo-only succeeds
  const okRes = helperMcpsApproveRepo.output.parse(
    await handlers.helperMcpsApproveRepo({ projectRoot: project.root, name: "repo-only", sha256: repoOnlySha }),
  );
  assert.equal(okRes.ok, true);
  assert.equal(readProjectSettings(stateDir, project.slug).repoMcpTrust?.["repo-only"]?.sha256, repoOnlySha);
});

test("releaseSettingsWrite & storeReleaseWrite support Owner-only clearPendingRequest with zero seat churn", async (t) => {
  const dir = makeTempDir("clear-pending-req-");
  disposeDir(t, dir);
  const repo = join(dir, "mobile-app");
  mkdirSync(join(repo, "android", "app"), { recursive: true });
  writeFileSync(join(repo, "android", "app", "build.gradle"), "android {}\n");
  writeFileSync(join(repo, "README.md"), "mobile\n");
  gitCommitAll(repo, "init");
  const resolved = resolveProject(repo);
  assert.ok(resolved.ok);

  const agents: FakeAgent[] = [
    { id: "sup-1", status: "idle", provider: "pi/zai/glm-5.3", cwd: resolved.root, labels: { seat: "supervisor", project: resolved.slug }, lastUserMessageAt: "2026-12-03T00:00:00.000Z" },
    { id: "lead-1", status: "idle", provider: "pi/zai/glm-5.3", cwd: resolved.root, labels: { seat: "lead", project: resolved.slug }, lastUserMessageAt: "2026-12-03T00:00:00.000Z" },
  ];
  const { handlers, stateDir } = makeSurface(t, agents);
  writeProjectRegistration(stateDir, resolved.slug, { root: resolved.root, supervisor: "sup-1", lead: "lead-1" });

  setProjectStoreReleaseSettings(stateDir, resolved.slug, { mode: "auto-staging" });
  const { setProjectReleaseSettings } = await import("../plugin/server/core/project-settings.ts");
  setProjectReleaseSettings(stateDir, resolved.slug, { mode: "auto" });
  setReleaseRequest(stateDir, resolved.slug, { version: "1.2.0", requestedAt: "2026-12-03T03:00:00.000Z" });
  setStoreReleaseRequest(stateDir, resolved.slug, { target: "staging", platforms: ["android"], requestedAt: "2026-12-03T03:00:00.000Z" });

  // Seats are refused seat-cannot-grant
  for (const seat of ["supervisor", "lead", "agent"]) {
    const relRefused = await handlers.releaseSettingsWrite({ projectRoot: repo, clearPendingRequest: true }, { seat });
    assert.equal(relRefused.ok, false);
    if (!relRefused.ok) assert.equal(relRefused.code, "seat-cannot-grant");

    const storeRefused = await handlers.storeReleaseWrite({ projectRoot: repo, clearPendingRequest: true }, { seat });
    assert.equal(storeRefused.ok, false);
    if (!storeRefused.ok) assert.equal(storeRefused.code, "seat-cannot-grant");
  }
  assert.equal(readReleaseRequest(stateDir, resolved.slug)?.version, "1.2.0");
  assert.equal(readStoreReleaseRequest(stateDir, resolved.slug)?.target, "staging");

  // Missing mode/branch/clearPendingRequest is refused
  const relInvalid = await handlers.releaseSettingsWrite({ projectRoot: repo });
  assert.equal(relInvalid.ok, false);
  if (!relInvalid.ok) assert.equal(relInvalid.code, "invalid-release-settings");

  const storeInvalid = await handlers.storeReleaseWrite({ projectRoot: repo });
  assert.equal(storeInvalid.ok, false);
  if (!storeInvalid.ok) assert.equal(storeInvalid.code, "invalid-store-release-settings");

  // Owner clear-only succeeds, keeps modes intact, and causes zero seat churn
  const relCleared = await handlers.releaseSettingsWrite({ projectRoot: repo, clearPendingRequest: true });
  assert.ok(relCleared.ok);
  assert.equal(relCleared.droppedPendingRequest, true);
  assert.equal(relCleared.settings.pendingRequest, null);
  assert.equal(relCleared.settings.mode, "auto");
  assert.equal(readReleaseRequest(stateDir, resolved.slug), undefined);

  const relClearedAgain = await handlers.releaseSettingsWrite({ projectRoot: repo, clearPendingRequest: true });
  assert.ok(relClearedAgain.ok);
  assert.equal(relClearedAgain.droppedPendingRequest, false);

  const storeCleared = storeReleaseWrite.output.parse(
    await handlers.storeReleaseWrite({ projectRoot: repo, clearPendingRequest: true }),
  );
  assert.ok(storeCleared.ok);
  assert.equal(storeCleared.droppedPendingRequest, true);
  assert.equal(storeCleared.settings.pendingRequest, null);
  assert.equal(storeCleared.settings.mode, "auto-staging");
  assert.deepEqual(storeCleared.refreshedSeats, []);
  assert.equal(storeCleared.supervisorNeedsHandoff, false);
  assert.equal(readStoreReleaseRequest(stateDir, resolved.slug), undefined);
  assert.equal(agents.length, 2, "clear-only storeReleaseWrite must not retire or churn seats");
});

test("storeReleaseWrite updates executionTarget atomically, preserves pendingRequest, and rejects project seats", async (t) => {
  const { readReleaseLabProjectSettings } = await import("../src/release-lab-settings.ts");
  const dir = makeTempDir("store-exec-target-rpc-");
  disposeDir(t, dir);
  const repo = join(dir, "mobile-repo");
  mkdirSync(join(repo, "ios", "App.xcodeproj"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "# mobile\n");
  gitCommitAll(repo, "init");
  const resolved = resolveProject(repo);
  assert.ok(resolved.ok);

  const { handlers, stateDir, home } = makeSurface(t, []);
  writeProjectRegistration(stateDir, resolved.slug, { root: resolved.root });
  setProjectStoreReleaseSettings(stateDir, resolved.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, resolved.slug, { target: "staging", platforms: ["ios"] });

  // Project seats cannot change executionTarget
  for (const seat of ["supervisor", "lead"] as const) {
    const refused = await handlers.storeReleaseWrite(
      { projectRoot: repo, executionTarget: "github-actions" },
      { seat },
    );
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.code, "seat-cannot-grant");
  }

  // Owner updates executionTarget without dropping pendingRequest
  const updated = storeReleaseWrite.output.parse(
    await handlers.storeReleaseWrite({ projectRoot: repo, executionTarget: "github-actions" }),
  );
  assert.ok(updated.ok);
  assert.equal(updated.droppedPendingRequest, false);
  assert.equal(updated.settings.executionTarget, "github-actions");
  assert.equal(updated.settings.pendingRequest?.target, "staging");
  assert.equal(readReleaseLabProjectSettings(home, resolved.slug).executionTarget, "github-actions");
  assert.equal(readStoreReleaseRequest(stateDir, resolved.slug)?.target, "staging");
});

test("sweepProjectWorkspaces cleans settled Tasks (closed + landed accepted) while preserving open, pending-conflict, running Peers, and Seats", async (t) => {
  const dir = makeTempDir("sweep-settled-");
  disposeDir(t, dir);
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "base\n");
  const baseSha = gitCommitAll(root, "init");
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);

  const stateDir = join(dir, "state");
  const home = join(dir, "home");
  const slug = resolved.slug;
  const factory = createFactory({ stateDir: join(stateDir, "projects", slug) });
  t.after(() => factory.history.stop());

  const wtClosed = taskWorktreePath(stateDir, slug, "T-SWEEP-CLOSED");
  const wtAccepted = taskWorktreePath(stateDir, slug, "T-SWEEP-ACCEPTED");
  const wtConflict = taskWorktreePath(stateDir, slug, "T-SWEEP-CONFLICT");
  const wtOpen = taskWorktreePath(stateDir, slug, "T-SWEEP-OPEN");
  execFileSync("git", ["worktree", "add", "-q", "-b", "factory/T-SWEEP-CLOSED", wtClosed, baseSha], { cwd: root });
  execFileSync("git", ["worktree", "add", "-q", "-b", "factory/T-SWEEP-ACCEPTED", wtAccepted, baseSha], { cwd: root });
  execFileSync("git", ["worktree", "add", "-q", "-b", "factory/T-SWEEP-CONFLICT", wtConflict, baseSha], { cwd: root });
  execFileSync("git", ["worktree", "add", "-q", "-b", "factory/T-SWEEP-OPEN", wtOpen, baseSha], { cwd: root });

  // 1. T-SWEEP-CLOSED -> closed in ledger
  factory.setContract({ task: "T-SWEEP-CLOSED", workspace: resolved.root, gate: "true", artifact: "README.md" });
  factory.requestSpawn({ task: "T-SWEEP-CLOSED", provider: "pi/zai/glm-5.3", arity: 1, worktree: wtClosed });
  await factory.close({ task: "T-SWEEP-CLOSED", reason: "superseded", by: "lead", authority: "lead" });

  // 2. T-SWEEP-ACCEPTED -> accepted (landed) in ledger
  factory.setContract({ task: "T-SWEEP-ACCEPTED", workspace: resolved.root, gate: "true", artifact: "README.md" });
  factory.requestSpawn({ task: "T-SWEEP-ACCEPTED", provider: "pi/zai/glm-5.3", arity: 1, worktree: wtAccepted });
  factory.ledger.append({ event: "claim_reported", task: "T-SWEEP-ACCEPTED", attempt: 1, sha: baseSha });
  factory.ledger.append({ event: "gate_started", task: "T-SWEEP-ACCEPTED", attempt: 1, cmd: "true" });
  factory.ledger.append({ event: "gate_finished", task: "T-SWEEP-ACCEPTED", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: baseSha });
  factory.ledger.append({ event: "report_written", task: "T-SWEEP-ACCEPTED", attempt: 1, path: "report-T-SWEEP-ACCEPTED-1.md" });
  await factory.accept({ task: "T-SWEEP-ACCEPTED", attempt: 1, accepted_by: "lead" });
  // Recreate worktree stub/git worktree to simulate an old leftover accepted worktree on disk
  if (!existsSync(wtAccepted)) {
    execFileSync("git", ["worktree", "add", "-q", wtAccepted, "factory/T-SWEEP-ACCEPTED"], { cwd: root });
  }

  // 3. T-SWEEP-OPEN -> already open before a merge blocks new writes (MUST be preserved)
  factory.setContract({ task: "T-SWEEP-OPEN", workspace: resolved.root, gate: "true", artifact: "README.md" });
  factory.requestSpawn({ task: "T-SWEEP-OPEN", provider: "pi/zai/glm-5.3", arity: 1, worktree: wtOpen });

  // 4. T-SWEEP-CONFLICT -> accepted with landing: "pending-conflict" (MUST be preserved)
  factory.setContract({ task: "T-SWEEP-CONFLICT", workspace: resolved.root, gate: "true", artifact: "README.md" });
  factory.requestSpawn({ task: "T-SWEEP-CONFLICT", provider: "pi/zai/glm-5.3", arity: 1, worktree: wtConflict });
  factory.ledger.append({ event: "claim_reported", task: "T-SWEEP-CONFLICT", attempt: 1, sha: baseSha });
  factory.ledger.append({ event: "gate_started", task: "T-SWEEP-CONFLICT", attempt: 1, cmd: "true" });
  factory.ledger.append({ event: "gate_finished", task: "T-SWEEP-CONFLICT", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: baseSha });
  factory.ledger.append({ event: "report_written", task: "T-SWEEP-CONFLICT", attempt: 1, path: "report-T-SWEEP-CONFLICT-1.md" });
  factory.ledger.append({ event: "attempt_accepted", task: "T-SWEEP-CONFLICT", attempt: 1, accepted_by: "lead", landing: "pending-conflict", note: "preserve" });

  writeProjectRegistration(stateDir, slug, {
    root: resolved.root,
    supervisor: "sup-keep",
    lead: "lead-keep",
    workspaceId: "wks-main",
    taskWorkspaces: {
      "T-SWEEP-CLOSED": "ws-closed",
      "T-SWEEP-ACCEPTED": "ws-accepted",
      "T-SWEEP-CONFLICT": "ws-conflict",
      "T-SWEEP-OPEN": "ws-open",
    },
  });

  const agents: FakeAgent[] = [
    { id: "sup-keep", status: "idle", provider: "pi/zai/glm-5.3", cwd: resolved.root, labels: { seat: "supervisor", project: slug }, workspaceId: "wks-main" },
    { id: "lead-keep", status: "idle", provider: "pi/zai/glm-5.3", cwd: resolved.root, labels: { seat: "lead", project: slug }, workspaceId: "wks-main" },
    { id: "peer-closed", status: "closed", provider: "pi/zai/glm-5.3", cwd: wtClosed, labels: { seat: "agent", project: slug, task: "T-SWEEP-CLOSED" }, workspaceId: "ws-closed" },
    { id: "peer-accepted-err", status: "error", provider: "pi/zai/glm-5.3", cwd: wtAccepted, labels: { seat: "agent", project: slug, task: "T-SWEEP-ACCEPTED" }, workspaceId: "ws-accepted" },
    { id: "peer-conflict", status: "idle", provider: "pi/zai/glm-5.3", cwd: wtConflict, labels: { seat: "agent", project: slug, task: "T-SWEEP-CONFLICT" }, workspaceId: "ws-conflict" },
    { id: "peer-open", status: "idle", provider: "pi/zai/glm-5.3", cwd: wtOpen, labels: { seat: "agent", project: slug, task: "T-SWEEP-OPEN" }, workspaceId: "ws-open" },
  ];
  const fake = fakeDaemon(agents);
  const archivedWsIds: string[] = [];
  fake.daemon.workspaces = {
    open: async () => ({ id: "unused" }),
    create: async () => ({ id: "unused" }),
    archive: async (id: string) => { archivedWsIds.push(id); return { archivedAt: new Date().toISOString() }; },
    ref: () => { throw new Error("unused"); },
  };
  const cleanupCalls: string[] = [];
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fake.daemon,
    cleanupDaemonWorkspaces: async (_h, inp) => {
      cleanupCalls.push(inp.worktreesDir);
      return { ok: true, removedWorkspaceIds: [], removedProjectIds: [] };
    },
  });

  await handlers.sweepProjectWorkspaces({ projectRoot: resolved.root });

  // Settled peers & taskWorkspaces & worktrees are cleaned
  assert.equal(agents.some((a) => a.id === "peer-closed"), false);
  assert.equal(agents.some((a) => a.id === "peer-accepted-err"), false);
  assert.ok(archivedWsIds.includes("ws-closed"));
  assert.ok(archivedWsIds.includes("ws-accepted"));
  assert.equal(existsSync(wtClosed), false);
  assert.equal(existsSync(wtAccepted), false);
  assert.equal(execFileSync("git", ["branch", "--list", "factory/T-SWEEP-CLOSED"], { cwd: root, encoding: "utf8" }).trim(), "");
  assert.notEqual(execFileSync("git", ["branch", "--list", "factory/T-SWEEP-ACCEPTED"], { cwd: root, encoding: "utf8" }).trim(), "", "accepted task branch is preserved");

  // Conflict, Open, Supervisor, and Lead are completely untouched
  assert.equal(agents.some((a) => a.id === "peer-conflict"), true);
  assert.equal(agents.some((a) => a.id === "peer-open"), true);
  assert.equal(agents.some((a) => a.id === "sup-keep"), true);
  assert.equal(agents.some((a) => a.id === "lead-keep"), true);
  assert.equal(existsSync(wtConflict), true);
  assert.equal(existsSync(wtOpen), true);
  assert.deepEqual(readProjectRegistration(stateDir, slug)?.taskWorkspaces, {
    "T-SWEEP-CONFLICT": "ws-conflict",
    "T-SWEEP-OPEN": "ws-open",
  });
  assert.ok(cleanupCalls.length >= 1);
});

test("ADR 0081: sweepProjectWorkspaces auto-settles historical unblocked ready-to-accept read-only Tasks while preserving running Peers, Watch soft-blocked, and engineer ready-to-accept", async (t) => {
  const dir = makeTempDir("sweep-ro-ready-");
  disposeDir(t, dir);
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "base\n");
  const baseSha = gitCommitAll(root, "init");
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);

  const stateDir = join(dir, "state");
  const home = join(dir, "home");
  const slug = resolved.slug;
  // Historical Watch evidence is seeded below, no installed provider is needed.
  const factory = createFactory({ stateDir: join(stateDir, "projects", slug), watchCopilotProbe: () => true });
  t.after(() => factory.history.stop());

  const wtRoReady = taskWorktreePath(stateDir, slug, "T-RO-READY");
  const wtRoRunning = taskWorktreePath(stateDir, slug, "T-RO-RUNNING");
  const wtRoWatch = taskWorktreePath(stateDir, slug, "T-RO-WATCH");
  const wtEngReady = taskWorktreePath(stateDir, slug, "T-ENG-READY");
  execFileSync("git", ["worktree", "add", "-q", "-b", "factory/T-RO-READY", wtRoReady, baseSha], { cwd: root });
  execFileSync("git", ["worktree", "add", "-q", "-b", "factory/T-RO-RUNNING", wtRoRunning, baseSha], { cwd: root });
  execFileSync("git", ["worktree", "add", "-q", "-b", "factory/T-RO-WATCH", wtRoWatch, baseSha], { cwd: root });
  execFileSync("git", ["worktree", "add", "-q", "-b", "factory/T-ENG-READY", wtEngReady, baseSha], { cwd: root });

  // 1. Historical unblocked read-only ready-to-accept (closed Peer) -> MUST auto-settle & clean up.
  factory.setContract({ task: "T-RO-READY", workspace: resolved.root, gate: "", disposition: "scout" });
  factory.requestSpawn({ task: "T-RO-READY", provider: "pi/zai/glm-5.3", arity: 1, worktree: wtRoReady });
  factory.ledger.append({ event: "claim_reported", task: "T-RO-READY", attempt: 1, sha: baseSha });
  factory.ledger.append({ event: "gate_started", task: "T-RO-READY", attempt: 1, cmd: "" });
  factory.ledger.append({ event: "gate_finished", task: "T-RO-READY", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: baseSha });
  factory.ledger.append({ event: "report_written", task: "T-RO-READY", attempt: 1, path: "report-T-RO-READY-1.md" });

  // 2. Read-only ready-to-accept whose Peer is still running -> MUST be preserved.
  factory.setContract({ task: "T-RO-RUNNING", workspace: resolved.root, gate: "", disposition: "architect" });
  factory.requestSpawn({ task: "T-RO-RUNNING", provider: "pi/zai/glm-5.3", arity: 1, worktree: wtRoRunning });
  factory.ledger.append({ event: "claim_reported", task: "T-RO-RUNNING", attempt: 1, sha: baseSha });
  factory.ledger.append({ event: "gate_started", task: "T-RO-RUNNING", attempt: 1, cmd: "" });
  factory.ledger.append({ event: "gate_finished", task: "T-RO-RUNNING", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: baseSha });
  factory.ledger.append({ event: "report_written", task: "T-RO-RUNNING", attempt: 1, path: "report-T-RO-RUNNING-1.md" });

  // 3. Watch soft-blocked read-only ready-to-accept -> MUST be preserved.
  factory.setContract({ task: "T-RO-WATCH", workspace: resolved.root, gate: "", disposition: "reviewer", watch: true });
  factory.requestSpawn({ task: "T-RO-WATCH", provider: "pi/zai/glm-5.3", arity: 1, worktree: wtRoWatch });
  factory.ledger.append({ event: "claim_reported", task: "T-RO-WATCH", attempt: 1, sha: baseSha });
  factory.ledger.append({ event: "gate_started", task: "T-RO-WATCH", attempt: 1, cmd: "" });
  factory.ledger.append({ event: "gate_finished", task: "T-RO-WATCH", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: baseSha });
  factory.ledger.append({ event: "watch_written", task: "T-RO-WATCH", attempt: 1, model: "m", outcome: "written", answers: { "secret-leak": 0.9 }, durationMs: 1 });
  factory.ledger.append({ event: "report_written", task: "T-RO-WATCH", attempt: 1, path: "report-T-RO-WATCH-1.md" });

  // 4. Engineer ready-to-accept -> MUST be preserved (requires explicit Lead/Owner acceptance).
  factory.setContract({ task: "T-ENG-READY", workspace: resolved.root, gate: "true", artifact: "README.md", disposition: "engineer" });
  factory.requestSpawn({ task: "T-ENG-READY", provider: "pi/zai/glm-5.3", arity: 1, worktree: wtEngReady });
  factory.ledger.append({ event: "claim_reported", task: "T-ENG-READY", attempt: 1, sha: baseSha });
  factory.ledger.append({ event: "gate_started", task: "T-ENG-READY", attempt: 1, cmd: "true" });
  factory.ledger.append({ event: "gate_finished", task: "T-ENG-READY", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: baseSha });
  factory.ledger.append({ event: "report_written", task: "T-ENG-READY", attempt: 1, path: "report-T-ENG-READY-1.md" });

  writeProjectRegistration(stateDir, slug, {
    root: resolved.root,
    taskWorkspaces: {
      "T-RO-READY": "ws-ro-ready",
      "T-RO-RUNNING": "ws-ro-running",
      "T-RO-WATCH": "ws-ro-watch",
      "T-ENG-READY": "ws-eng-ready",
    },
  });

  const agents: FakeAgent[] = [
    { id: "peer-ro-ready", status: "closed", provider: "pi/zai/glm-5.3", cwd: wtRoReady, labels: { seat: "agent", project: slug, task: "T-RO-READY" }, workspaceId: "ws-ro-ready" },
    { id: "peer-ro-running", status: "running", provider: "pi/zai/glm-5.3", cwd: wtRoRunning, labels: { seat: "agent", project: slug, task: "T-RO-RUNNING" }, workspaceId: "ws-ro-running" },
    { id: "peer-ro-watch", status: "closed", provider: "pi/zai/glm-5.3", cwd: wtRoWatch, labels: { seat: "agent", project: slug, task: "T-RO-WATCH" }, workspaceId: "ws-ro-watch" },
    { id: "peer-eng-ready", status: "closed", provider: "pi/zai/glm-5.3", cwd: wtEngReady, labels: { seat: "agent", project: slug, task: "T-ENG-READY" }, workspaceId: "ws-eng-ready" },
  ];
  const fake = fakeDaemon(agents);
  const archivedWsIds: string[] = [];
  fake.daemon.workspaces = {
    open: async () => ({ id: "unused" }),
    create: async () => ({ id: "unused" }),
    archive: async (id: string) => { archivedWsIds.push(id); return { archivedAt: new Date().toISOString() }; },
    ref: () => { throw new Error("unused"); },
  };
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon: fake.daemon,
    cleanupDaemonWorkspaces: async () => ({ ok: true, removedWorkspaceIds: [], removedProjectIds: [] }),
  });

  await handlers.sweepProjectWorkspaces({ projectRoot: resolved.root });

  assert.equal(factory.ledger.eventsFor("T-RO-READY").findLast((e) => e.event === "attempt_accepted")?.accepted_by, "system");
  assert.equal(agents.some((a) => a.id === "peer-ro-ready"), false);
  assert.ok(archivedWsIds.includes("ws-ro-ready"));
  assert.equal(existsSync(wtRoReady), false);
  assert.equal(execFileSync("git", ["branch", "--list", "factory/T-RO-READY"], { cwd: root, encoding: "utf8" }).trim(), "");

  assert.equal(factory.ledger.eventsFor("T-RO-RUNNING").some((e) => e.event === "attempt_accepted"), false);
  assert.equal(factory.ledger.eventsFor("T-RO-WATCH").some((e) => e.event === "attempt_accepted"), false);
  assert.equal(factory.ledger.eventsFor("T-ENG-READY").some((e) => e.event === "attempt_accepted"), false);
  assert.equal(existsSync(wtRoRunning), true);
  assert.equal(existsSync(wtRoWatch), true);
  assert.equal(existsSync(wtEngReady), true);
  assert.deepEqual(readProjectRegistration(stateDir, slug)?.taskWorkspaces, {
    "T-RO-RUNNING": "ws-ro-running",
    "T-RO-WATCH": "ws-ro-watch",
    "T-ENG-READY": "ws-eng-ready",
  });
});

test("snapshot returns public view.osSandbox via deps.probeOsSandbox and omits binaryPath (ADR 0082)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user");
  const factory = createFactory({ stateDir });

  const supportedHandlers = createSurfaceHandlers({
    factory,
    stateDir,
    home: dir,
    userHome,
    daemon: fakeDaemon([]).daemon,
    probeOsSandbox: () => ({
      supported: true,
      kind: "sandbox-exec",
      binaryPath: "/usr/bin/sandbox-exec",
    }),
  });
  const supportedSnap = await supportedHandlers.snapshot({});
  assert.ok(supportedSnap.ok);
  assert.deepEqual(supportedSnap.view.osSandbox, {
    supported: true,
    kind: "sandbox-exec",
  });
  assert.equal("binaryPath" in (supportedSnap.view.osSandbox ?? {}), false);

  const unsupportedHandlers = createSurfaceHandlers({
    factory,
    stateDir,
    home: dir,
    userHome,
    daemon: fakeDaemon([]).daemon,
    probeOsSandbox: () => ({
      supported: false,
      kind: "none",
      detail: "Neither bwrap nor unshare is available",
    }),
  });
  const unsupportedSnap = await unsupportedHandlers.snapshot({});
  assert.ok(unsupportedSnap.ok);
  assert.deepEqual(unsupportedSnap.view.osSandbox, {
    supported: false,
    kind: "none",
    detail: "Neither bwrap nor unshare is available",
  });
});

// ---- M3: Multi-Repo Products (ADR 0085) --------------------------------------------------

async function makeProductSurfaceFixture(t: TestContext) {
  const { execFileSync } = await import("node:child_process");
  const { realpathSync, mkdirSync, rmSync } = await import("node:fs");
  const { ensureProjectRegistered, readProjectRegistration, writeProjectRegistration } = await import("../plugin/server/core/project.ts");
  const {
    findProductByProject,
    productHandoffPath,
    productLanesPath,
    readProductRegistration,
  } = await import("../plugin/server/core/products.ts");
  const { queueOrReadyProductDispatch, readDispatchDeps } = await import("../plugin/server/core/product-dispatch-deps.ts");
  const { createProductService } = await import("../plugin/server/product-service.ts");

  const dir = makeTempDir("surface-product-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  mkdirSync(stateDir, { recursive: true });

  const initRepo = (name: string, files: Record<string, string>) => {
    const repo = join(dir, name);
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    for (const [rel, content] of Object.entries(files)) {
      const full = join(repo, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    }
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });
    return realpathSync(repo);
  };

  const repoA = initRepo("api", { "contracts/api.ts": "export const v = 1;\n" });
  const repoB = initRepo("mobile", { "android/app/build.gradle": "android {}\n", "shared/index.ts": "export {};\n" });
  const repoC = initRepo("web", { "package.json": "{\"name\":\"web\"}\n" });

  const regA = ensureProjectRegistered(stateDir, repoA);
  const regB = ensureProjectRegistered(stateDir, repoB);
  const regC = ensureProjectRegistered(stateDir, repoC);
  assert.ok(regA.ok && regB.ok && regC.ok);
  setProjectStoreReleaseSettings(stateDir, regB.slug, { mode: "on-request" });

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  t.after(() => registry.stop());

  const nowIsoSeed = new Date().toISOString();
  const agents: FakeAgent[] = [
    {
      id: "sup-prod-1",
      provider: "opencode/glm-5",
      title: "Supervisor (acme)",
      status: "idle",
      labels: { seat: "supervisor", project: regA.slug, product: "acme" },
      archivedAt: null,
      cwd: repoA,
      workspaceId: "ws-a",
      updatedAt: nowIsoSeed,
    } as FakeAgent & { workspaceId?: string },
    {
      id: "lead-a-1",
      provider: "pi/zcode/glm-5.3",
      title: "Lead (api)",
      status: "idle",
      labels: { seat: "lead", project: regA.slug },
      archivedAt: null,
      cwd: repoA,
      workspaceId: "ws-a",
      updatedAt: nowIsoSeed,
    } as FakeAgent & { workspaceId?: string },
    {
      id: "lead-b-1",
      provider: "pi/zcode/glm-5.3",
      title: "Lead (mobile)",
      status: "idle",
      labels: { seat: "lead", project: regB.slug },
      archivedAt: null,
      cwd: repoB,
      workspaceId: "ws-b",
      updatedAt: nowIsoSeed,
    } as FakeAgent & { workspaceId?: string },
    {
      id: "cand-1",
      provider: "factory-supervisor",
      title: "Owner Chat",
      status: "idle",
      labels: {},
      archivedAt: null,
      cwd: repoA,
      workspaceId: "ws-a",
      updatedAt: nowIsoSeed,
    } as FakeAgent & { workspaceId?: string },
  ];
  const sent: Array<{ agentId: string; text: string }> = [];
  const stopped: string[] = [];
  const modelSyncs: Array<{ agentId: string; model: string }> = [];
  const createdAgents: Array<{ id: string; labels?: Record<string, string>; cwd?: string; prompt?: string }> = [];
  let createdSeq = 0;

  const archivedIds = new Set<string>();
  const fakeDaemon = {
    agents: {
      list: async () => ({
        entries: agents.map((agent) => ({
          agent: { ...agent, archivedAt: archivedIds.has(agent.id) ? new Date().toISOString() : null },
        })),
      }),
      create: async (input: { title?: string; labels?: Record<string, string>; cwd?: string; prompt?: string; provider?: string }) => {
        createdSeq += 1;
        const id = `created-${createdSeq}`;
        const agent = {
          id,
          provider: input.provider ?? "pi/zcode/glm-5.3",
          title: input.title ?? id,
          status: "idle",
          labels: input.labels ?? {},
          cwd: input.cwd ?? repoA,
          updatedAt: new Date().toISOString(),
        } as FakeAgent;
        agents.push(agent);
        createdAgents.push({ id, labels: input.labels, cwd: input.cwd, prompt: input.prompt });
        return { id };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sent.push({ agentId: id, text });
        },
        archive: async () => {
          archivedIds.add(id);
          return { archivedAt: new Date().toISOString() };
        },
        timeline: { read: async () => ({ entries: [] }) },
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          { id: "ws-a", directory: repoA, title: "API" },
          { id: "ws-b", directory: repoB, title: "Mobile" },
          { id: "ws-c", directory: repoC, title: "Web" },
        ],
      }),
      ref: (wsId: string) => ({
        agents: {
          create: async (input: { title?: string; labels?: Record<string, string>; cwd?: string; prompt?: string; provider?: string }) => {
            createdSeq += 1;
            const id = `created-${createdSeq}`;
            const cwd = wsId === "ws-b" ? repoB : wsId === "ws-c" ? repoC : repoA;
            const agent = {
              id,
              provider: input.provider ?? "pi/zcode/glm-5.3",
              title: input.title ?? id,
              status: "idle",
              labels: input.labels ?? {},
              cwd,
              workspaceId: wsId,
              updatedAt: new Date().toISOString(),
            } as FakeAgent;
            agents.push(agent);
            createdAgents.push({ id, labels: input.labels, cwd, prompt: input.prompt });
            return { id };
          },
        },
      }),
    },
  };

  let leadMail!: ReturnType<typeof createLeadMailRuntime>;
  let handlers!: ReturnType<typeof createSurfaceHandlers>;
  type ProductServiceType = ReturnType<typeof createProductService>;
  const productService = createProductService({
    stateDir,
    home,
    daemon: () => fakeDaemon as never,
    stopAgent: async (agentId) => {
      stopped.push(agentId);
      archivedIds.add(agentId);
      return { ok: true };
    },
    markPluginArchive: (agentId) => {
      stopped.push(agentId);
      archivedIds.add(agentId);
    },
    pumpProductSupervisor: (slug) => leadMail.pumpProductSupervisor(slug),
    pumpProjectLead: (slug) => leadMail.pumpProjectLead(slug),
  });

  handlers = createSurfaceHandlers({
    factory,
    registry,
    stateDir,
    home,
    daemon: fakeDaemon as never,
    productService,
    stopAgent: async (agentId) => {
      stopped.push(agentId);
      archivedIds.add(agentId);
      return { ok: true };
    },
    setAgentModel: async (agentId, model) => {
      modelSyncs.push({ agentId, model });
      return { ok: true };
    },
    onLeadRetired: (input) => leadMail.settleLeadRotation(input.slug),
    handoff: (input) => leadMail.handoff(input),
    handoffPending: (slug) => leadMail.hasPendingHandoff(slug),
    onSeatKickoffSent: (input) => leadMail.markKickoffSent(input.agentId),
    isSeatStarted: (agent) => leadMail.isSeatStarted(agent),
    rotateProjectMailbox: (slug) => leadMail.rotateProjectMailbox(slug),
    rotateProductSupervisorMailbox: (slug) => leadMail.rotateProductSupervisorMailbox(slug),
    pumpSupervisorMailbox: (slug) => leadMail.pumpProjectSupervisor(slug),
    pumpProductSupervisorMailbox: (slug) => leadMail.pumpProductSupervisor(slug),
    notifySupervisorSetup: (slug, requestId, text) => leadMail.notifySupervisorSetup(slug, requestId, text),
  });

  leadMail = createLeadMailRuntime({
    factory,
    registry,
    stateDir,
    home,
    daemon: fakeDaemon as never,
    ensureLead: (input) => handlers.leadEnsure(input),
    retireLead: (input) => handlers.leadRotate(input),
    productService: {
      queueOrReadyLeadDispatch: (i: Parameters<ProductServiceType["queueOrReadyLeadDispatch"]>[0]) => productService.queueOrReadyLeadDispatch(i),
      handleSupervisorReport: (i: Parameters<ProductServiceType["handleSupervisorReport"]>[0]) => productService.handleSupervisorReport(i),
      onUpstreamBlocked: (
        p: Parameters<ProductServiceType["onUpstreamBlocked"]>[0],
        m: Parameters<ProductServiceType["onUpstreamBlocked"]>[1],
        r: Parameters<ProductServiceType["onUpstreamBlocked"]>[2],
        d?: Parameters<ProductServiceType["onUpstreamBlocked"]>[3],
      ) => productService.onUpstreamBlocked(p, m, r, d),
      onUpstreamCanceled: (
        p: Parameters<ProductServiceType["onUpstreamCanceled"]>[0],
        m: Parameters<ProductServiceType["onUpstreamCanceled"]>[1],
        r: Parameters<ProductServiceType["onUpstreamCanceled"]>[2],
      ) => productService.onUpstreamCanceled(p, m, r),
    } as never,
  });
  t.after(() => leadMail.stop());

  return {
    dir,
    home,
    stateDir,
    repoA,
    repoB,
    repoC,
    regA,
    regB,
    regC,
    factory,
    registry,
    agents,
    archivedIds,
    sent,
    stopped,
    modelSyncs,
    createdAgents,
    handlers,
    productService,
    leadMail,
    findProductByProject,
    productHandoffPath,
    productLanesPath,
    queueOrReadyProductDispatch,
    readDispatchDeps,
    readProductRegistration,
    readProjectRegistration,
    writeProjectRegistration,
  };
}

test("M3 Product surface RPCs: lifecycle, Owner-only seat guard, overview/seatsDirectory deduplication, snapshot panel & <productDir> handoff", async (t) => {
  const fx = await makeProductSurfaceFixture(t);

  // 1. Owner-only enforcement on all mutating Product RPCs
  const asLead = { seat: "lead" };
  for (const denied of [
    await fx.handlers.productCreate({ slug: "acme", name: "Acme", primaryProject: fx.regA.slug, members: [{ project: fx.regA.slug }] }, asLead),
    await fx.handlers.productAddMember({ product: "acme", project: fx.regC.slug }, asLead),
    await fx.handlers.productRemoveMember({ product: "acme", project: fx.regC.slug }, asLead),
    await fx.handlers.productSetMemberContract({ product: "acme", project: fx.regA.slug, role: "api" }, asLead),
    await fx.handlers.productSetPrimary({ product: "acme", project: fx.regB.slug }, asLead),
    await fx.handlers.productDelete({ product: "acme" }, asLead),
    await fx.handlers.productCancelDispatch({ product: "acme", dispatchId: "d1" }, asLead),
  ]) {
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.code, "seat-cannot-mutate-product");
  }

  // 2. Full lifecycle: create -> list -> add_member -> set_member_contract -> set_primary -> cancel_dispatch -> remove_member
  const created = await fx.handlers.productCreate({
    slug: "acme",
    name: "Acme Product",
    primaryProject: fx.regA.slug,
    members: [
      { project: fx.regA.slug, role: "backend", contractPaths: ["contracts/**"] },
      { project: fx.regB.slug, role: "mobile", dependsOn: [fx.regA.slug], contractPaths: ["shared/**"] },
    ],
  });
  assert.equal(created.ok, true);

  const listed = await fx.handlers.productList();
  assert.equal(listed.ok, true);
  if (listed.ok) {
    assert.equal(listed.products.length, 1);
    assert.equal(listed.products[0]!.slug, "acme");
  }

  const added = await fx.handlers.productAddMember({
    product: "acme",
    project: fx.regC.slug,
    role: "web",
    dependsOn: [fx.regA.slug],
    contractPaths: ["package.json"],
  });
  assert.equal(added.ok, true);

  const updated = await fx.handlers.productSetMemberContract({
    product: "acme",
    project: fx.regA.slug,
    role: "core-api",
    contractPaths: ["contracts/**"],
  });
  assert.equal(updated.ok, true);

  const setPrim = await fx.handlers.productSetPrimary({ product: "acme", project: fx.regB.slug });
  assert.equal(setPrim.ok, true);
  assert.equal(fx.readProductRegistration(fx.stateDir, "acme")?.primaryProject, fx.regB.slug);
  // Restore primary to regA for remaining checks
  await fx.handlers.productSetPrimary({ product: "acme", project: fx.regA.slug });

  fx.queueOrReadyProductDispatch(fx.stateDir, "acme", {
    dispatchId: "dsp_up_for_cancel",
    targetProject: fx.regA.slug,
    message: "Upstream",
  });
  fx.queueOrReadyProductDispatch(fx.stateDir, "acme", {
    dispatchId: "dsp_cancel_1",
    targetProject: fx.regB.slug,
    waitFor: ["dsp_up_for_cancel"],
    message: "Wait",
  });
  const canceled = await fx.handlers.productCancelDispatch({
    product: "acme",
    dispatchId: "dsp_cancel_1",
    reason: "superseded",
  });
  assert.equal(canceled.ok, true);
  assert.equal(fx.readDispatchDeps(fx.stateDir, "acme").dispatches.dsp_cancel_1?.status, "canceled");

  const removed = await fx.handlers.productRemoveMember({ product: "acme", project: fx.regC.slug });
  assert.equal(removed.ok, true);
  assert.equal(fx.readProductRegistration(fx.stateDir, "acme")?.members.length, 2);

  // 3. Overview projects & products + deduplicated seatsDirectory
  const ov = await fx.handlers.overview({});
  assert.equal(ov.ok, true);
  if (ov.ok) {
    assert.equal(ov.products.length, 1);
    assert.equal(ov.products[0]!.slug, "acme");
    const entryA = ov.projects.find((p) => p.slug === fx.regA.slug);
    const entryB = ov.projects.find((p) => p.slug === fx.regB.slug);
    assert.equal(entryA?.productSlug, "acme");
    assert.equal(entryA?.productRole, "core-api");
    assert.equal(entryA?.isProductPrimary, true);
    assert.equal(entryB?.productSlug, "acme");
    assert.equal(entryB?.productRole, "mobile");
    assert.equal(entryB?.isProductPrimary, false);
  }

  const seatsDir = await fx.handlers.seatsDirectory({});
  assert.equal(seatsDir.ok, true);
  if (seatsDir.ok) {
    const prodSups = seatsDir.seats.filter((s) => s.role === "supervisor" && s.agentId === "sup-prod-1");
    assert.equal(prodSups.length, 1, "seatsDirectory deduplicates shared Product Supervisor to 1 row");
    assert.equal(prodSups[0]!.slug, fx.regA.slug);
  }

  // 4. Non-Primary member snapshot exposes view.products, panel.product, sharedByProduct, Product Supervisor, and <productDir> handoff
  writeFileSync(fx.productHandoffPath(fx.stateDir, "acme"), "## Goal\nCoordinate release\n");
  const snapB = await fx.handlers.snapshot({ projectRoot: fx.repoB });
  assert.equal(snapB.ok, true);
  if (snapB.ok) {
    assert.equal((snapB.view.products ?? []).length, 1);
    assert.equal(snapB.view.panel.product?.slug, "acme");
    assert.equal(snapB.view.panel.product?.isPrimary, false);
    assert.equal(snapB.view.panel.product?.primaryProject, fx.regA.slug);
    assert.equal(snapB.view.panel.seats?.supervisor.lane.sharedByProduct, true);
    assert.equal(snapB.view.panel.seats?.supervisor.agentId, "sup-prod-1");
    assert.equal(snapB.view.supervisor?.handoverAvailable, true);
    const supInScope = snapB.view.agents.find((a) => a.id === "sup-prod-1");
    assert.ok(supInScope, "non-Primary snapshot agents includes shared Product Supervisor");
  }

  // 5. productDelete removes product registration
  const del = await fx.handlers.productDelete({ product: "acme" });
  assert.equal(del.ok, true);
  assert.equal(fx.readProductRegistration(fx.stateDir, "acme"), undefined);
});

test("M3 Product surface coordination: supervisorStart/Ensure/Adopt cross-member redirect, lanesSet, non-Primary setupProposalApprove, projectReset, projectRotate, and projectDelete", async (t) => {
  const fx = await makeProductSurfaceFixture(t);
  await fx.productService.createProduct({
    slug: "acme",
    name: "Acme Product",
    primaryProject: fx.regA.slug,
    members: [
      { project: fx.regA.slug, role: "backend", contractPaths: ["contracts/**"] },
      { project: fx.regB.slug, role: "mobile", dependsOn: [fx.regA.slug], contractPaths: ["shared/**"] },
    ],
  });

  // 1. lanesSet on supervisor from non-Primary repoB writes product-scoped supervisor lane
  const laneSet = await fx.handlers.lanesSet({ lane: "supervisor", value: "opencode/glm-5", projectRoot: fx.repoB });
  assert.equal(laneSet.ok, true, laneSet.ok ? "" : laneSet.error);
  assert.equal(JSON.parse(readFileSync(fx.productLanesPath(fx.stateDir, "acme"), "utf8")).supervisor, "opencode/glm-5");

  // 2. supervisorStart / supervisorEnsure / supervisorAdopt on non-Primary repoB redirect to Primary (repoA) and product.json
  const startedWhileLive = await fx.handlers.supervisorStart({ projectRoot: fx.repoB, directive: "Kick off suite" });
  assert.equal(startedWhileLive.ok, false);
  if (!startedWhileLive.ok) assert.equal(startedWhileLive.code, "supervisor-live");
  assert.equal(fx.readProjectRegistration(fx.stateDir, fx.regB.slug)?.supervisor, undefined);

  const ensured = await fx.handlers.supervisorEnsure({ projectRoot: fx.repoB });
  assert.equal(ensured.ok, true, ensured.ok ? "" : ensured.error);
  if (ensured.ok) assert.equal(ensured.agentId, "sup-prod-1");
  // End the kickoff/ensure turn if any before subsequent checks
  await fx.leadMail.onLeadTurnEnded({ agentId: "sup-prod-1", outcome: { kind: "completed" } });
  fx.stopped.length = 0;

  // 3. setupProposalApprove on non-Primary repoB applies set_product_member_contract & routes notifySupervisorSetup to shared Product Supervisor
  const actions = [
    { kind: "set_product_member_contract" as const, project: fx.regA.slug, contractPaths: ["contracts/**", "docs/**"] },
    { kind: "set_store_release_mode" as const, mode: "auto-staging" as const },
  ];
  const nowIso = new Date().toISOString();
  writeSetupProposal(fx.stateDir, fx.regB.slug, {
    schemaVersion: 1,
    id: "prop-prod-1",
    projectSlug: fx.regB.slug,
    status: "pending",
    reason: "Expose docs and enable auto-staging",
    actions,
    actionsHash: computeSetupActionsHash(actions),
    steps: actions.map((action, index) => ({
      index,
      action,
      tier: 2 as const,
      status: "pending" as const,
    })),
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const approved = await fx.handlers.setupProposalApprove({ projectRoot: fx.repoB, proposalId: "prop-prod-1" });
  assert.equal(approved.ok, true, approved.ok ? "" : approved.error);
  if (approved.ok) {
    assert.equal(approved.supervisorNeedsHandoff, false);
  }
  const regAAfterSetup = fx.readProductRegistration(fx.stateDir, "acme")?.members.find((m) => m.slug === fx.regA.slug);
  assert.deepEqual(regAAfterSetup?.contractPaths, ["contracts/**", "docs/**"]);
  // Drain intermediate [Product Updated] turn from set_product_member_contract so Setup Proposal wakeup delivers
  await fx.leadMail.onLeadTurnEnded({ agentId: "sup-prod-1", outcome: { kind: "completed" } });
  assert.ok(
    fx.sent.some((m) => m.agentId === "sup-prod-1" && m.text.includes("Setup Proposal")),
    `expected Setup Proposal wakeup in fx.sent, got: ${JSON.stringify(fx.sent)}`,
  );
  await fx.leadMail.onLeadTurnEnded({ agentId: "sup-prod-1", outcome: { kind: "completed" } });

  // 4. projectReset on non-Primary repoB preserves productSlug & Product Supervisor while failing closed waiting dispatches
  fx.queueOrReadyProductDispatch(fx.stateDir, "acme", {
    dispatchId: "dsp_up_reset",
    targetProject: fx.regA.slug,
    message: "Waiter",
  });
  fx.queueOrReadyProductDispatch(fx.stateDir, "acme", {
    dispatchId: "dsp_down_reset",
    targetProject: fx.regB.slug,
    waitFor: ["dsp_up_reset"],
    message: "Downstream B",
  });
  const resetB = await fx.handlers.projectReset({ projectRoot: fx.repoB });
  assert.equal(resetB.ok, true, resetB.ok ? "" : resetB.error);
  assert.equal(fx.readProjectRegistration(fx.stateDir, fx.regB.slug)?.productSlug, "acme");
  assert.equal(fx.stopped.includes("sup-prod-1"), false);
  assert.equal(fx.readDispatchDeps(fx.stateDir, "acme").dispatches.dsp_down_reset?.status, "canceled");

  // 5. projectRotate on non-Primary repoB rotates Lead ONLY; projectRotate on Primary repoA rotates Lead AND shared Product Supervisor
  const rotB = await fx.handlers.projectRotate({ projectRoot: fx.repoB });
  assert.equal(rotB.ok, true, rotB.ok ? "" : rotB.error);
  assert.equal(fx.stopped.includes("lead-b-1"), true);
  assert.equal(fx.stopped.includes("sup-prod-1"), false);
  assert.equal(fx.readProductRegistration(fx.stateDir, "acme")?.supervisor, "sup-prod-1");

  const rotA = await fx.handlers.projectRotate({ projectRoot: fx.repoA });
  assert.equal(rotA.ok, true, rotA.ok ? "" : rotA.error);
  assert.equal(fx.stopped.includes("lead-a-1"), true);
  assert.equal(fx.stopped.includes("sup-prod-1"), true);
  assert.equal(fx.readProductRegistration(fx.stateDir, "acme")?.supervisor, undefined);

  // 5b. supervisorAdopt from non-Primary repoB binds candidate into product.json (not repoB project.json)
  const candId = "cand-fresh-1";
  fx.agents.push({
    id: candId,
    provider: "factory-supervisor",
    title: "Owner Chat",
    status: "idle",
    labels: {},
    archivedAt: null,
    cwd: fx.repoA,
    workspaceId: "ws-a",
    updatedAt: new Date().toISOString(),
  } as FakeAgent & { workspaceId?: string });
  const adopted = await fx.handlers.supervisorAdopt({ projectRoot: fx.repoB, agentId: candId });
  assert.equal(adopted.ok, true, adopted.ok ? "" : adopted.error);
  assert.equal(fx.readProductRegistration(fx.stateDir, "acme")?.supervisor, candId);
  assert.equal(fx.readProjectRegistration(fx.stateDir, fx.regB.slug)?.supervisor, undefined);

  // 6. projectDelete promotes primary when >=2 remain, and dissolves when <2 remain
  await fx.productService.addProductMember({ product: "acme", project: fx.regC.slug, role: "web" });
  const delA = await fx.handlers.projectDelete({ projectRoot: fx.repoA });
  assert.equal(delA.ok, true, delA.ok ? "" : delA.error);
  const afterDelA = fx.readProductRegistration(fx.stateDir, "acme");
  assert.ok(afterDelA);
  assert.notEqual(afterDelA?.primaryProject, fx.regA.slug);

  const delB = await fx.handlers.projectDelete({ projectRoot: fx.repoB });
  assert.equal(delB.ok, true, delB.ok ? "" : delB.error);
  const afterDelB = fx.readProductRegistration(fx.stateDir, "acme");
  assert.equal(afterDelB?.members.length, 1);
  assert.equal(afterDelB?.primaryProject, fx.regC.slug);

  const delC = await fx.handlers.projectDelete({ projectRoot: fx.repoC });
  assert.equal(delC.ok, true, delC.ok ? "" : delC.error);
  assert.equal(fx.readProductRegistration(fx.stateDir, "acme"), undefined, "dissolves Product when last member is deleted");
});

test("ADR 0093: Setup Proposal publish_github_private / connect_github_origin project visibility badges, auto-wake Supervisor, and leave Tier 3 githubPublish quiet", async (t) => {
  clearGhAuthCache();
  t.after(() => clearGhAuthCache());

  const { executeFactorySetup } = await import("../plugin/server/factory-setup-runner.ts");
  const { readSetupProposal } = await import("../plugin/server/core/factory-setup.ts");

  const repo = makeProject(t, "adr0093-surface");
  writeFileSync(join(repo.root, ".env"), "SECRET_ENV=1\n");
  execFileSync("git", ["add", ".env"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "track env"], { cwd: repo.root });

  const wakeups: Array<{ slug: string; requestId: string; text: string }> = [];
  let repoExists = false;

  const runner = async (call: VaultRunnerCall) => {
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ active: true, login: "octo", state: "success" }] } }));
    }
    if (call.command === "gh" && call.args[0] === "api" && call.args[1] === "user") {
      return Buffer.from("octo\n");
    }
    if (call.command === "gh" && call.args[0] === "api" && call.args[1] === "user/orgs") {
      return Buffer.from("acme-org\n");
    }
    if (call.command === "gh" && call.args[0] === "repo" && call.args[1] === "view") {
      if (!repoExists) throw new Error("HTTP 404: Could not resolve to a Repository");
      return Buffer.from(JSON.stringify({ visibility: "PRIVATE", nameWithOwner: "octo/adr0093-surface", isPrivate: true, defaultBranchRef: { name: "main" } }));
    }
    if (call.command === "gh" && call.args[0] === "repo" && call.args[1] === "create") {
      repoExists = true;
      const slug = call.args[2] ?? "octo/adr0093-surface";
      execFileSync("git", ["remote", "add", "origin", `https://github.com/${slug}.git`], { cwd: call.cwd ?? repo.root });
      return Buffer.from(`https://github.com/${slug}\n`);
    }
    return builtinVaultRunner(call);
  };

  const base = makeSurface(t, []);
  writeProjectRegistration(base.stateDir, repo.slug, { root: repo.root });
  const handlers = createSurfaceHandlers({
    factory: base.factory,
    stateDir: base.stateDir,
    home: base.home,
    daemon: base.fake.daemon,
    vaultRunner: runner,
    notifySupervisorSetup: async (slug, requestId, text) => {
      wakeups.push({ slug, requestId, text });
    },
  });

  // 1. Vacant Supervisor seat defaults markTokens to SUPERVISOR_HANDOFF_MARK_TOKENS (200k)
  const initialSnap = await handlers.snapshot({ projectRoot: repo.root });
  assert.ok(initialSnap.ok);
  assert.equal(initialSnap.view.panel.seats!.supervisor.markTokens, SUPERVISOR_HANDOFF_MARK_TOKENS);

  // 2. Propose publish_github_private + set_release_mode -> projects visibility: "PRIVATE" and sensitive warning
  const setupRes = await executeFactorySetup(
    { stateDir: base.stateDir, home: base.home, userHome: base.home, vaultRunner: runner },
    { slug: repo.slug, root: repo.root },
    {
      actions: [
        { kind: "set_release_mode", mode: "on-request" },
        { kind: "publish_github_private", owner: "octo", name: "adr0093-surface", description: "Private repo" },
      ],
      reason: "Bootstrap Private GitHub repo and release mode",
    },
  );
  assert.equal(setupRes.ok, true);
  if (!setupRes.ok || setupRes.applied) return;

  const snapProposal = await handlers.snapshot({ projectRoot: repo.root });
  assert.ok(snapProposal.ok);
  const spItem = snapProposal.view.panel.needsYou.find((i) => i.kind === "setup-proposal");
  assert.ok(spItem?.setupProposal);
  assert.equal(spItem.setupProposal.actions[0]?.visibility, "PRIVATE");
  assert.equal(spItem.setupProposal.actions[0]?.visibilityVerified, undefined);
  assert.equal(spItem.setupProposal.warnings.length, 1);
  assert.match(spItem.setupProposal.warnings[0]!, /\.env/);

  // 3. Approve & Apply -> wakes Supervisor via notifySupervisorSetup
  const approved = await handlers.setupProposalApprove({
    projectRoot: repo.root,
    proposalId: setupRes.proposalId,
    actionsHash: setupRes.actionsHash,
  });
  assert.equal(approved.ok, true, approved.ok ? "" : approved.error);
  assert.equal(wakeups.length, 1);
  assert.match(wakeups[0]!.text, /Setup Proposal approved & applied/);
  assert.equal(readReleaseSettings(base.stateDir, repo.slug).mode, "on-request");
  assert.equal(readSetupProposal(base.stateDir, repo.slug), undefined);

  // 4. connect_github_origin projects visibility: "PRIVATE" and visibilityVerified: true
  const repoConnect = makeProject(t, "adr0093-connect");
  execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: repoConnect.root });
  writeProjectRegistration(base.stateDir, repoConnect.slug, { root: repoConnect.root });
  const connectRes = await executeFactorySetup(
    { stateDir: base.stateDir, home: base.home, userHome: base.home, vaultRunner: runner },
    { slug: repoConnect.slug, root: repoConnect.root },
    {
      actions: [{ kind: "connect_github_origin", owner: "octo", name: "adr0093-surface" }],
      reason: "Connect existing Private repo",
    },
  );
  assert.equal(connectRes.ok, true);
  const snapConnect = await handlers.snapshot({ projectRoot: repoConnect.root });
  assert.ok(snapConnect.ok);
  const connectSp = snapConnect.view.panel.needsYou.find((i) => i.kind === "setup-proposal");
  assert.equal(connectSp?.setupProposal?.actions[0]?.visibility, "PRIVATE");
  assert.equal(connectSp?.setupProposal?.actions[0]?.visibilityVerified, true);

  // 5. Tier 3 manual githubPublish stays quiet (does NOT call notifySupervisorSetup)
  const wakeupsBeforeManual = wakeups.length;
  const repoManual = makeProject(t, "adr0093-manual");
  writeProjectRegistration(base.stateDir, repoManual.slug, { root: repoManual.root });
  repoExists = false;
  const manualRes = await (handlers as any).githubPublish({
    projectRoot: repoManual.root,
    owner: "octo",
    name: "adr0093-manual",
    visibility: "private",
  });
  assert.equal(manualRes.ok, true, JSON.stringify(manualRes));
  assert.equal(wakeups.length, wakeupsBeforeManual, "manual Tier 3 githubPublish must stay quiet");
});

test("ADR 0094: ensureSupervisorForStoreReleaseWakeup resolves Product anchor and ensures Supervisor without sending raw message", async (t) => {
  const { writeProductRegistration } = await import("../plugin/server/core/products.ts");
  const base = makeSurface(t, []);
  const { handlers, fake } = base;
  const primary = makeProject(t, "adr0094-primary");
  const mobile = makeProject(t, "adr0094-mobile");
  writeProjectRegistration(base.stateDir, primary.slug, { root: primary.root });
  writeProjectRegistration(base.stateDir, mobile.slug, { root: mobile.root });
  writeProductRegistration(base.stateDir, {
    schemaVersion: 1,
    slug: "adr0094-product",
    name: "ADR 0094 Product",
    primaryProject: primary.slug,
    topologyRevision: 1,
    members: [
      { slug: primary.slug, role: "web", dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
      { slug: mobile.slug, role: "mobile", dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
    ],
    createdAt: "2026-12-17T00:00:00Z",
    updatedAt: "2026-12-17T00:00:00Z",
  });

  // 1. Member project resolves anchor to primary project and creates role-provider Supervisor with zero raw message
  const ensured = await handlers.ensureSupervisorForStoreReleaseWakeup({
    projectSlug: mobile.slug,
    projectRoot: mobile.root,
  });
  assert.equal(ensured.ok, true, ensured.ok ? "" : ensured.error);
  if (ensured.ok) {
    assert.equal(ensured.anchorSlug, primary.slug);
    assert.equal(ensured.anchorRoot, primary.root);
    assert.equal(ensured.created, true);
  }
  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0]!.cwd, primary.root);
  assert.equal(fake.created[0]!.labels.project, primary.slug);
  assert.equal(fake.sent.length, 0, "wakeup ensure must not send a raw message directly");

  // 2. Subsequent call reuses the live Product Supervisor without creating a second seat
  const reused = await handlers.ensureSupervisorForStoreReleaseWakeup({
    projectSlug: mobile.slug,
    projectRoot: mobile.root,
  });
  assert.equal(reused.ok, true);
  if (reused.ok) {
    assert.equal(reused.created, false);
    assert.equal(reused.anchorSlug, primary.slug);
  }
  assert.equal(fake.created.length, 1);
});



test("Agent Switch sync exposes a sanitized local account list and supports disconnect", async t => {
  const { handlers, dir } = makeSurface(t);
  const old = process.env.AGY_PROFILES_DIR;
  process.env.AGY_PROFILES_DIR = join(dir, "profiles");
  t.after(() => { if (old === undefined) delete process.env.AGY_PROFILES_DIR; else process.env.AGY_PROFILES_DIR = old; });
  const folder = join(dir, "profiles", "codex");
  mkdirSync(folder, { recursive: true });
  const token = "a." + Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 3600, sub: "demo",
    "https://api.openai.com/auth": { chatgpt_account_id: "test" },
  })).toString("base64url") + ".b";
  writeFileSync(join(folder, "work.json"), JSON.stringify({ tokens: {
    access_token: token, id_token: token, refresh_token: "refresh-secret",
  } }), { mode: 0o600 });
  assert.deepEqual(await handlers.accountsAgentSwitch({ action: "sync" }), { ok: true });
  const snap = await handlers.snapshot({});
  assert.ok(snap.ok);
  assert.equal(snap.view.agentSwitch?.profiles[0]?.alias, "work");
  assert.ok(!JSON.stringify(snap).includes(token));
  assert.ok(!JSON.stringify(snap).includes("refresh-secret"));
  assert.deepEqual(await handlers.accountsAgentSwitch({ action: "disconnect" }), { ok: true });
  const after = await handlers.snapshot({});
  assert.ok(after.ok && !after.view.agentSwitch);
});
