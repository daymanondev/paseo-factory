import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createElement } from "react";
import {
  assertRepoClean,
  assertZeroButtons,
  createE2ESandbox,
  createFourProviderMockDaemon,
  elementOf,
  hasTestId,
  importRepoModule,
  initGitRepo,
  loadClientModule,
  mountClientDom,
  registerProjectInState,
  renderClientMarkup,
  repoRoot,
  requireExport,
  seedRepoCapabilities,
  seedUserHelperMcps,
  snapshotRepoTree,
  spawnMcpBridge,
  startMockSpoolServer,
  testTheme,
} from "./helpers.mjs";

const execFileAsync = promisify(execFile);

function makeIsolatedVaultRunner(sandbox, options = {}) {
  const bareRemoteDir = options.bareRemoteDir;
  const repoSlug = options.repoSlug ?? "test-owner/factory-vault";
  const ghUser = options.ghUser ?? "e2e-owner";
  const calls = [];

  const runner = async (call) => {
    calls.push({ command: call.command, args: [...call.args], cwd: call.cwd });
    if (call.command === "gh") {
      const a0 = call.args[0];
      const a1 = call.args[1];
      if (a0 === "auth" && a1 === "status") {
        if (options.ghAuthenticated === false) {
          throw new Error("You are not logged into any GitHub hosts.");
        }
        return Buffer.from(
          JSON.stringify({ hosts: { "github.com": [{ login: ghUser, active: true, state: "success" }] } }),
          "utf8",
        );
      }
      if (a0 === "auth" && a1 === "setup-git") {
        return Buffer.from("", "utf8");
      }
      if (a0 === "api" && a1 === "user") {
        if (options.ghAuthenticated === false) {
          throw new Error("no oauth token");
        }
        return Buffer.from(`${ghUser}\n`, "utf8");
      }
      if (a0 === "api" && typeof a1 === "string" && a1.startsWith(`repos/${repoSlug}/tarball/`)) {
        assert.ok(bareRemoteDir, "bareRemoteDir required for tarball download");
        const ref = a1.slice(`repos/${repoSlug}/tarball/`.length) || "main";
        const { stdout } = await execFileAsync(
          "git",
          ["-C", bareRemoteDir, "archive", "--format=tar.gz", `--prefix=${repoSlug.replace("/", "-")}-head/`, ref],
          { encoding: "buffer", env: sandbox.env, maxBuffer: 64 * 1024 * 1024 },
        );
        return stdout;
      }
      return Buffer.from("", "utf8");
    }

    if (call.command === "git") {
      const mappedArgs = call.args.map((arg) =>
        bareRemoteDir &&
        (arg === `https://github.com/${repoSlug}.git` || arg === repoSlug || arg === `git:${repoSlug}`)
          ? bareRemoteDir
          : arg,
      );
      const { stdout } = await execFileAsync("git", mappedArgs, {
        cwd: call.cwd,
        env: { ...sandbox.env, ...(call.env ?? {}) },
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
      });
      return stdout;
    }

    throw new Error(`Unexpected VaultRunner command: ${call.command} ${call.args.join(" ")}`);
  };

  return { runner, calls };
}

async function registerBareRemoteVault(sandbox, t) {
  const vaultMod = await importRepoModule("src/vault.ts");
  const clearGhAuthCache = requireExport(vaultMod, "src/vault.ts", "clearGhAuthCache");
  t.after(() => clearGhAuthCache());

  const bareRemoteDir = join(sandbox.rootDir, "vault-remote.git");
  await mkdir(bareRemoteDir, { recursive: true });
  await execFileAsync("git", ["init", "--bare", "-b", "main", bareRemoteDir], {
    env: sandbox.env,
    encoding: "utf8",
  });
  return { bareRemoteDir, clearGhAuthCache };
}

async function makeSurfaceContext(sandbox, t, options = {}) {
  const factoryMod = await importRepoModule("src/factory.ts");
  const projectsMod = await importRepoModule("plugin/server/projects.ts");
  const surfaceMod = await importRepoModule("plugin/server/surface-rpc.ts");
  const vaultMod = await importRepoModule("src/vault.ts");

  const createFactory = requireExport(factoryMod, "src/factory.ts", "createFactory");
  const createFactoryRegistry = requireExport(projectsMod, "plugin/server/projects.ts", "createFactoryRegistry");
  const createSurfaceHandlers = requireExport(surfaceMod, "plugin/server/surface-rpc.ts", "createSurfaceHandlers");
  const clearGhAuthCache = requireExport(vaultMod, "src/vault.ts", "clearGhAuthCache");
  t.after(() => clearGhAuthCache());

  const rootFactory = createFactory({ stateDir: sandbox.stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir: sandbox.stateDir, root: rootFactory });
  t.after(() => registry.stop());

  const daemon = options.daemon ?? createFourProviderMockDaemon({ includeAliases: true });
  const stateChanges = [];
  const { runner: vaultRunner } = makeIsolatedVaultRunner(sandbox, {
    ghAuthenticated: options.ghAuthenticated ?? false,
  });

  const handlers = createSurfaceHandlers({
    factory: rootFactory,
    registry,
    stateDir: sandbox.stateDir,
    home: sandbox.paseoHome,
    userHome: sandbox.homeDir,
    daemon,
    vaultRunner,
    listPlugins: options.listPlugins ?? (async () => ({ ok: true, plugins: [] })),
    onStateChange: (ev) => stateChanges.push(ev),
  });

  return { factory: rootFactory, registry, daemon, handlers, stateChanges, vaultRunner };
}

async function makeSetupRunnerDeps(sandbox, t, options = {}) {
  const factoryMod = await importRepoModule("src/factory.ts");
  const projectsMod = await importRepoModule("plugin/server/projects.ts");
  const vaultMod = await importRepoModule("src/vault.ts");

  const createFactory = requireExport(factoryMod, "src/factory.ts", "createFactory");
  const createFactoryRegistry = requireExport(projectsMod, "plugin/server/projects.ts", "createFactoryRegistry");
  const clearGhAuthCache = requireExport(vaultMod, "src/vault.ts", "clearGhAuthCache");
  t.after(() => clearGhAuthCache());

  const factory = createFactory({ stateDir: sandbox.stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir: sandbox.stateDir, root: factory });
  t.after(() => registry.stop());

  const daemon = options.daemon ?? createFourProviderMockDaemon({ includeAliases: true });
  const stateChanges = [];
  const { runner: vaultRunner } = makeIsolatedVaultRunner(sandbox, {
    ghAuthenticated: options.ghAuthenticated ?? false,
  });

  return {
    deps: {
      stateDir: sandbox.stateDir,
      home: sandbox.paseoHome,
      userHome: sandbox.homeDir,
      factory,
      registry,
      daemon,
      vaultRunner,
      listPlugins: options.listPlugins ?? (async () => ({ ok: true, plugins: [] })),
      onStateChange: (ev) => stateChanges.push(ev),
    },
    stateChanges,
    daemon,
  };
}

function makePanelFixture(overrides = {}) {
  const seatDefaults = {
    lane: { provider: "pi", model: "glm-5.3", scope: "machine" },
    pendingLane: null,
    markTokens: 128000,
    allowedActions: [],
  };
  return {
    handoffs: [],
    profile: { active: null, list: [], modified: false },
    defaultWorker: null,
    isProject: true,
    name: "my-app",
    summary: "All seats idle",
    needsYou: [],
    seats: {
      supervisor: {
        ...seatDefaults,
        role: "supervisor",
        vacant: false,
        agentId: "sup-1",
        statusLabel: "idle",
        tone: "normal",
        model: "glm-5.3",
        hint: null,
        context: null,
        handoff: null,
      },
      lead: {
        ...seatDefaults,
        role: "lead",
        vacant: false,
        agentId: "lead-1",
        statusLabel: "idle",
        tone: "normal",
        model: "glm-5.3",
        hint: null,
        context: null,
        handoff: null,
      },
      peers: [],
      supervisorCandidates: [],
    },
    openDesign: { state: "unlinked", projectName: null, syncedAt: null, detail: null },
    onboarding: null,
    ...overrides,
  };
}

function makePanelActions(overrides = {}) {
  return {
    openAgent() {},
    installPrerequisites() {},
    handoffStart() {},
    handoffReplaceNow() {},
    handoffCancel() {},
    handoffRetry() {},
    viewHandover() {},
    startSupervisor() {},
    syncOpenDesign() {},
    adoptSupervisor() {},
    busy: false,
    ...overrides,
  };
}

function makeBaseHub(overrides = {}) {
  return {
    totalInstalled: 2,
    upToDateCount: 2,
    updateAvailableCount: 0,
    localCustomCount: 0,
    symlinkDriftCount: 0,
    installedSkills: [
      {
        name: "tdd",
        origin: "global",
        pack: "core",
        packs: ["core"],
        source: "core",
        revision: null,
        freshness: "up_to_date",
        harnesses: [{ name: "Pi", healthy: true, available: true }],
        roles: ["lead", "peer"],
      },
      {
        name: "deploy",
        origin: "global",
        pack: "workflow",
        packs: ["workflow"],
        source: "acme/tools",
        revision: null,
        freshness: "up_to_date",
        harnesses: [{ name: "Pi", healthy: true, available: true }],
        roles: ["peer"],
      },
    ],
    projectPacks: [
      {
        id: "expo",
        label: "Expo",
        kind: "builtin",
        installedCount: 1,
        skills: ["expo-overview"],
        enabled: true,
        autoDetected: true,
      },
    ],
    skillPacksExplicit: false,
    hostCatalog: [],
    roleMatrix: [
      { role: "supervisor", skills: ["grilling", "domain-modeling"] },
      { role: "lead", skills: ["codebase-design", "domain-modeling", "tdd"] },
      { role: "peer", skills: ["tdd", "deploy"] },
    ],
    ...overrides,
  };
}

function makeBaseSnapshotView(overrides = {}) {
  return {
    version: 5,
    stateDir: "/state",
    generatedAt: new Date().toISOString(),
    lanes: {
      supervisor: "pi/zcode/glm-5.3",
      lead: "pi/zcode/glm-5.3",
      worker: "pi/zcode/glm-5.3",
      watch: "pi/zcode/glm-5.3",
      freshEyes: "eye.json",
    },
    machineLanes: {
      supervisor: "pi/zcode/glm-5.3",
      lead: "pi/zcode/glm-5.3",
      worker: "pi/zcode/glm-5.3",
      watch: "pi/zcode/glm-5.3",
      freshEyes: "eye.json",
    },
    kpis: { needsHuman: 0, running: 0, readyToAccept: 0, accepted: 0, totalCostUsd: 0, totalTokens: 0 },
    agents: [],
    providers: [],
    supervisor: null,
    lead: null,
    daemonError: null,
    project: { root: "/project", slug: "my-app", name: "my-app", missingRoot: true },
    corePlugin: {
      id: "paseo-factory",
      title: "Factory Core",
      tagline: "Core",
      description: "Core",
      canonicalSource: "local",
      sidebarLabel: "Factory",
      sidebarIcon: "Cpu",
      capabilities: [],
      access: "public",
      status: "running",
      enabled: true,
      installKind: "directory",
      installedSource: "/plugin",
      currentRevision: "abc1234",
      version: "0.17.0",
      latestRevision: null,
      commitsBehind: null,
      updateAvailable: null,
      error: null,
    },
    companions: [],
    companionTools: [],
    pluginsCheckedAt: null,
    vault: {
      configured: false,
      repo: null,
      branch: "main",
      nodeId: "node-1",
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
    },
    profiles: [],
    activeProfileId: null,
    activeProfileModified: false,
    hasProjectLaneOverride: false,
    skillHub: makeBaseHub(),
    panel: makePanelFixture(),
    ...overrides,
  };
}

function extractGlossaryBlock(markdown, headingPrefix) {
  const lines = markdown.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line.startsWith(headingPrefix));
  assert.ok(startIdx !== -1, `Expected glossary heading starting with ${headingPrefix} in CONTEXT.md`);
  const block = [];
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    if (i > startIdx && (line.trim() === "" || line.startsWith("## ") || line.startsWith("### "))) {
      break;
    }
    block.push(line);
  }
  return block.join("\n");
}

// ===========================================================================
// Feature #13: supervisor_setup_factory Actions & Schemas
// ===========================================================================

test("T1-13.1: valid set_project_helper_mcp & approve_repo_mcp action validation, scope & tier", async () => {
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const validateFactorySetupInput = requireExport(setupMod, "src/factory-setup.ts", "validateFactorySetupInput");
  const classifySetupActionScope = requireExport(setupMod, "src/factory-setup.ts", "classifySetupActionScope");
  const classifySetupActionTier = requireExport(setupMod, "src/factory-setup.ts", "classifySetupActionTier");
  const isSetupActionMachineWide = requireExport(setupMod, "src/factory-setup.ts", "isSetupActionMachineWide");

  const sha = "A".repeat(64);
  const resProject = validateFactorySetupInput(
    [{ kind: "set_project_helper_mcp", name: "  supabase ", enabled: true }],
    "Enable Supabase helper MCP for this project.",
  );
  assert.equal(resProject.actions[0].name, "supabase");
  assert.equal(resProject.actions[0].enabled, true);
  assert.equal(resProject.tier, 1);
  assert.equal(classifySetupActionScope(resProject.actions[0]), "project-scoped");
  assert.equal(isSetupActionMachineWide(resProject.actions[0]), false);
  assert.equal(classifySetupActionTier(resProject.actions[0]), 1);

  const resApprove = validateFactorySetupInput(
    [{ kind: "approve_repo_mcp", name: "  repo-db ", sha256: sha }],
    "Approve repo MCP server for engineering peers.",
  );
  assert.equal(resApprove.actions[0].name, "repo-db");
  assert.equal(resApprove.actions[0].sha256, sha.toLowerCase());
  assert.equal(resApprove.tier, 2);
  assert.equal(classifySetupActionScope(resApprove.actions[0]), "project-scoped");
  assert.equal(isSetupActionMachineWide(resApprove.actions[0]), false);
  assert.equal(classifySetupActionTier(resApprove.actions[0]), 2);

  const mixed = validateFactorySetupInput(
    [
      { kind: "set_project_helper_mcp", name: "exa", enabled: true },
      { kind: "approve_repo_mcp", name: "repo-db", sha256: sha.toLowerCase() },
    ],
    "Enable exa and approve repo-db.",
  );
  assert.equal(mixed.tier, 2);
});

test("T1-13.2: canonical ordering & actionsHash invariance across mixed actions", async () => {
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const validateFactorySetupInput = requireExport(setupMod, "src/factory-setup.ts", "validateFactorySetupInput");

  const shaA = "a".repeat(64);
  const shaZ = "b".repeat(64);

  const forward = [
    { kind: "vault_hydrate" },
    { kind: "set_helper_mcp", name: "supabase", enabled: true },
    { kind: "set_project_helper_mcp", name: "supabase", enabled: true },
    { kind: "approve_repo_mcp", name: "a-srv", sha256: shaA },
    { kind: "approve_repo_mcp", name: "z-srv", sha256: shaZ },
  ];
  const reversed = [...forward].reverse();

  const v1 = validateFactorySetupInput(forward, "Configure project helper MCPs and approve repo MCPs.");
  const v2 = validateFactorySetupInput(reversed, "Configure project helper MCPs and approve repo MCPs.");

  assert.equal(v1.actionsHash, v2.actionsHash);
  assert.match(v1.actionsHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(v1.canonicalActions, v2.canonicalActions);

  const aIdx = v1.canonicalActions.findIndex((a) => a.kind === "approve_repo_mcp" && a.name === "a-srv");
  const zIdx = v1.canonicalActions.findIndex((a) => a.kind === "approve_repo_mcp" && a.name === "z-srv");
  assert.ok(aIdx !== -1 && zIdx !== -1 && aIdx < zIdx, "approve_repo_mcp actions must sort deterministically by name");
});

test("T1-13.3: src/mcp/shared.ts and live spawnMcpBridge (tools/list) schema parity", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const sharedMod = await importRepoModule("src/mcp/shared.ts");
  const sharedTools = requireExport(sharedMod, "src/mcp/shared.ts", "sharedTools");

  const setupDef = sharedTools.supervisor_setup_factory;
  assert.ok(setupDef, "sharedTools.supervisor_setup_factory must exist");
  const itemProps = setupDef.inputSchema?.properties?.actions?.items?.properties;
  assert.ok(itemProps?.kind?.enum?.includes("set_project_helper_mcp"), "shared.ts enum missing set_project_helper_mcp");
  assert.ok(itemProps?.kind?.enum?.includes("approve_repo_mcp"), "shared.ts enum missing approve_repo_mcp");
  assert.equal(itemProps?.sha256?.type, "string", "shared.ts missing sha256 string property");

  const bridge = await spawnMcpBridge([], {
    env: sandbox.env,
    stateDir: sandbox.stateDir,
    role: "supervisor",
    cwd: sandbox.workspaceDir,
  });
  t.after(() => bridge.close());

  const tools = await bridge.listTools();
  const bridgeSetup = tools.find((tool) => tool.name === "supervisor_setup_factory");
  assert.ok(bridgeSetup, "supervisor bridge must expose supervisor_setup_factory");
  const bridgeProps = bridgeSetup.inputSchema?.properties?.actions?.items?.properties;
  assert.ok(
    bridgeProps?.kind?.enum?.includes("set_project_helper_mcp"),
    "live bridge enum missing set_project_helper_mcp",
  );
  assert.ok(
    bridgeProps?.kind?.enum?.includes("approve_repo_mcp"),
    "live bridge enum missing approve_repo_mcp",
  );
  assert.equal(bridgeProps?.sha256?.type, "string", "live bridge missing sha256 property");
});

test("T1-13.4: SetupProposalActionSchema & on-disk writeSetupProposal/readSetupProposal round-trip", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const rpcMod = await importRepoModule("plugin/shared/rpc.ts");
  const setupMod = await importRepoModule("src/factory-setup.ts");

  const SetupProposalActionSchema = requireExport(rpcMod, "plugin/shared/rpc.ts", "SetupProposalActionSchema");
  const validateFactorySetupInput = requireExport(setupMod, "src/factory-setup.ts", "validateFactorySetupInput");
  const writeSetupProposal = requireExport(setupMod, "src/factory-setup.ts", "writeSetupProposal");
  const readSetupProposal = requireExport(setupMod, "src/factory-setup.ts", "readSetupProposal");

  const sha = "c".repeat(64);
  const act1 = { kind: "set_project_helper_mcp", name: "supabase", enabled: true };
  const act2 = { kind: "approve_repo_mcp", name: "repo-db", sha256: sha };

  assert.equal(SetupProposalActionSchema.safeParse(act1).success, true, "SetupProposalActionSchema must accept set_project_helper_mcp");
  assert.equal(SetupProposalActionSchema.safeParse(act2).success, true, "SetupProposalActionSchema must accept approve_repo_mcp");

  const validated = validateFactorySetupInput([act1, act2], "Round-trip proposal test.");
  const slug = "demo-proj-123456";
  const now = new Date().toISOString();
  const record = {
    schemaVersion: 1,
    id: "prop-t1-13-4",
    actionsHash: validated.actionsHash,
    projectSlug: slug,
    status: "pending",
    reason: validated.reason,
    actions: validated.canonicalActions,
    steps: validated.canonicalActions.map((action, index) => ({
      index,
      action,
      tier: action.kind === "approve_repo_mcp" ? 2 : 1,
      status: "pending",
    })),
    createdAt: now,
    updatedAt: now,
  };

  writeSetupProposal(sandbox.stateDir, slug, record);
  const loaded = readSetupProposal(sandbox.stateDir, slug);
  assert.deepEqual(loaded, record);
});

test("T1-13.5: Supervisor contract byte-budget & tool guidance compliance", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "sup-contract"), { "README.md": "# hi\n" }, "init", {
    env: sandbox.env,
  });
  const rolesMod = await importRepoModule("src/roles-contract.ts");
  const renderRoleContract = requireExport(rolesMod, "src/roles-contract.ts", "renderRoleContract");
  const renderSeatBootstrapPrompt = requireExport(rolesMod, "src/roles-contract.ts", "renderSeatBootstrapPrompt");
  const ROLE_PROMPT_BYTE_BUDGETS = requireExport(rolesMod, "src/roles-contract.ts", "ROLE_PROMPT_BYTE_BUDGETS");

  const contract = renderRoleContract("supervisor", { project: { slug: repo.slug, root: repo.root } });
  const contractBytes = Buffer.byteLength(contract, "utf8");
  assert.ok(
    contractBytes <= ROLE_PROMPT_BYTE_BUDGETS.supervisor,
    `Supervisor contract exceeded byte budget: ${contractBytes} > ${ROLE_PROMPT_BYTE_BUDGETS.supervisor}`,
  );
  assert.match(
    contract,
    /set_project_helper_mcp|approve_repo_mcp/,
    "Supervisor role contract must document set_project_helper_mcp or approve_repo_mcp",
  );

  const bootstrap = renderSeatBootstrapPrompt({
    seat: "supervisor",
    home: sandbox.paseoHome,
    stateDir: sandbox.stateDir,
    nodePath: process.execPath,
    path: sandbox.env.PATH ?? "",
    lane: "pi/zcode/glm-5.3",
    project: { slug: repo.slug, root: repo.root },
  });
  assert.match(
    `${contract}\n${bootstrap}`,
    /set_project_helper_mcp/,
    "Supervisor contract/bootstrap must guide set_project_helper_mcp",
  );
  assert.match(
    `${contract}\n${bootstrap}`,
    /approve_repo_mcp/,
    "Supervisor contract/bootstrap must guide approve_repo_mcp",
  );
});

// ===========================================================================
// Feature #14: Tiered Setup Execution & Inspection
// ===========================================================================

test("T1-14.1: Tier 1 set_project_helper_mcp(enabled: true) mutates only target Project settings & writes audit", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repoA = await initGitRepo(join(sandbox.workspaceDir, "proj-a"), { "README.md": "# A\n" }, "init", {
    env: sandbox.env,
  });
  const repoB = await initGitRepo(join(sandbox.workspaceDir, "proj-b"), { "README.md": "# B\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repoA.root });
  await registerProjectInState(sandbox.stateDir, { workspace: repoB.root });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      "notion-mcp-server": { transport: "stdio", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const readSetupAudit = requireExport(setupMod, "src/factory-setup.ts", "readSetupAudit");

  const { deps, stateChanges } = await makeSetupRunnerDeps(sandbox, t);
  const res = await executeFactorySetup(
    deps,
    { slug: repoA.slug, root: repoA.root },
    {
      actions: [{ kind: "set_project_helper_mcp", name: "notion-mcp-server", enabled: true }],
      reason: "Enable Notion MCP for Project A docs.",
    },
  );

  assert.equal(res.ok, true, res.error);
  assert.equal(res.applied, true);
  assert.equal(res.tier, 1);

  const settingsA = readProjectSettings(sandbox.stateDir, repoA.slug);
  assert.ok(settingsA.helperMcps?.includes("notion-mcp-server"), "Project A must include notion-mcp-server");
  assert.ok(settingsA.helperMcps?.includes("exa"), "Project A must preserve auto-detected Universal exa");

  const settingsB = readProjectSettings(sandbox.stateDir, repoB.slug);
  assert.equal(settingsB.helperMcps, undefined, "Sibling Project B must remain unaffected");

  const audit = readSetupAudit(sandbox.stateDir, repoA.slug);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].tier, 1);
  assert.equal(audit[0].actor, "supervisor");
  assert.ok(stateChanges.length >= 1, "onStateChange must fire");
});

test("T1-14.2: Tier 1 set_project_helper_mcp(enabled: false) disables stack server for one Project only", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const expoPkg = JSON.stringify({ dependencies: { expo: "^52.0.0", "@supabase/supabase-js": "^2.0.0" } });
  const repoA = await initGitRepo(join(sandbox.workspaceDir, "expo-a"), { "package.json": expoPkg }, "init", {
    env: sandbox.env,
  });
  const repoB = await initGitRepo(join(sandbox.workspaceDir, "expo-b"), { "package.json": expoPkg }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repoA.root });
  await registerProjectInState(sandbox.stateDir, { workspace: repoB.root });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      "expo-mcp": { transport: "stdio", overrideEnabled: true },
      supabase: { transport: "stdio", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const resolveProjectHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");
  const discoverHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "discoverHelperMcps");

  const { deps } = await makeSetupRunnerDeps(sandbox, t);
  const res = await executeFactorySetup(
    deps,
    { slug: repoA.slug, root: repoA.root },
    {
      actions: [{ kind: "set_project_helper_mcp", name: "supabase", enabled: false }],
      reason: "Disable Supabase for Project A only.",
    },
  );
  assert.equal(res.ok, true, res.error);
  assert.equal(res.applied, true);
  assert.equal(res.tier, 1);

  const settingsA = readProjectSettings(sandbox.stateDir, repoA.slug);
  assert.equal(settingsA.helperMcps?.includes("supabase"), false);
  assert.ok(settingsA.helperMcps?.includes("expo-mcp"));
  assert.ok(settingsA.helperMcps?.includes("exa"));

  // Machine helper-mcps.json remains enabled and Project B still resolves supabase.
  const machineCatalog = discoverHelperMcps({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir });
  assert.equal(machineCatalog.servers.find((s) => s.name === "supabase")?.enabled, true);

  const resolvedB = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repoB.slug,
    projectRoot: repoB.root,
  });
  assert.ok(
    resolvedB.some((s) => s.name === "supabase" && s.enabled),
    "Project B must still resolve supabase as enabled",
  );
});

test("T1-14.3: Tier 2 approve_repo_mcp proposal creation & live-SHA Owner approval", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "repo-trust"), { "README.md": "# t\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedRepoCapabilities(repo.root, {
    mcpJson: {
      "repo-db": { command: process.execPath, args: ["-e", "0"] },
    },
  });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");

  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const readSetupProposal = requireExport(setupMod, "src/factory-setup.ts", "readSetupProposal");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  const discovered = discoverRepoMcps(repo.root);
  const entry = discovered.find((m) => m.name === "repo-db");
  assert.ok(entry, "discoverRepoMcps must find repo-db");

  const { deps, handlers } = await (async () => {
    const setupCtx = await makeSetupRunnerDeps(sandbox, t);
    const surfCtx = await makeSurfaceContext(sandbox, t);
    return { deps: setupCtx.deps, handlers: surfCtx.handlers };
  })();

  const proposalRes = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    {
      actions: [{ kind: "approve_repo_mcp", name: "repo-db", sha256: entry.sha256 }],
      reason: "Approve repo-db MCP server for peer tasks.",
    },
  );
  assert.equal(proposalRes.ok, true, proposalRes.error);
  assert.equal(proposalRes.applied, false);
  assert.equal(proposalRes.proposalPending, true);
  assert.equal(proposalRes.tier, 2);

  const persisted = readSetupProposal(sandbox.stateDir, repo.slug);
  assert.ok(persisted, "setup-proposal.json must be persisted");
  assert.equal(persisted.id, proposalRes.proposalId);

  const approveRes = await handlers.setupProposalApprove({
    projectRoot: repo.root,
    proposalId: proposalRes.proposalId,
    actionsHash: proposalRes.actionsHash,
  });
  assert.equal(approveRes.ok, true, approveRes.error);
  assert.equal(approveRes.applied, true);

  const settings = readProjectSettings(sandbox.stateDir, repo.slug);
  assert.equal(settings.repoMcpTrust?.["repo-db"]?.sha256, entry.sha256);
  assert.equal(settings.repoMcpTrust?.["repo-db"]?.sourceFile, ".mcp.json");
});

test("T1-14.4: Tier 0 inspectFactoryForProject Project-scoped helperMcps projection & zero secrets", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "inspect-proj"), { "README.md": "# ins\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: {
        url: "https://mcp.exa.ai/mcp?ApiKey=SECRET_EXA_QUERY_VALUE",
        staticBearerToken: "SECRET_EXA_BEARER_VALUE",
        overrideEnabled: true,
      },
      "custom-stdio": {
        command: process.execPath,
        args: ["-e", "0", "--token=SECRET_STDIO_ARG_VALUE"],
        env: { API_TOKEN: "SECRET_STDIO_ENV_VALUE" },
        overrideEnabled: true,
      },
    },
    { stateDir: sandbox.stateDir },
  );

  await seedRepoCapabilities(repo.root, {
    mcpJson: {
      "repo-db": {
        command: process.execPath,
        args: ["-e", "0"],
        env: { DB_PASS: "SECRET_REPO_DB_PASS" },
      },
    },
    piMcpJson: {
      "pi-db": {
        url: "https://example.invalid/mcp",
        headers: { Authorization: "Bearer SECRET_REPO_PI_TOKEN" },
      },
    },
  });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");

  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const inspectFactoryForProject = requireExport(
    runnerMod,
    "plugin/server/factory-setup-runner.ts",
    "inspectFactoryForProject",
  );

  const piEntry = discoverRepoMcps(repo.root).find((m) => m.name === "pi-db");
  assert.ok(piEntry);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "pi-db", {
    sha256: piEntry.sha256,
    sourceFile: ".pi/mcp.json",
  });

  const { deps } = await makeSetupRunnerDeps(sandbox, t);
  const snapshot = await inspectFactoryForProject(deps, { slug: repo.slug, root: repo.root });

  const serialized = JSON.stringify(snapshot);
  for (const secret of [
    "SECRET_EXA_QUERY_VALUE",
    "SECRET_EXA_BEARER_VALUE",
    "SECRET_STDIO_ARG_VALUE",
    "SECRET_STDIO_ENV_VALUE",
    "SECRET_REPO_DB_PASS",
    "SECRET_REPO_PI_TOKEN",
  ]) {
    assert.equal(serialized.includes(secret), false, `inspectFactoryForProject leaked secret: ${secret}`);
  }

  const byName = new Map(snapshot.helperMcps.map((m) => [m.name, m]));
  const exa = byName.get("exa");
  const repoDb = byName.get("repo-db");
  const piDb = byName.get("pi-db");

  assert.equal(exa?.origin, "universal");
  assert.equal(repoDb?.origin, "repo");
  assert.equal(repoDb?.approvalRequired, true);
  assert.equal(piDb?.origin, "repo");
  assert.equal(piDb?.approvalRequired, false);
  assert.ok(
    repoDb?.scope === "project-scoped" || repoDb?.machineWide === false,
    "repo-db must be projected as project-scoped",
  );
});

test("T1-14.5: live MCP Bridge (spawnMcpBridge) -> Spool -> inspectFactoryForProject & executeFactorySetup", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "bridge-setup"), { "README.md": "# br\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      "notion-mcp-server": { transport: "stdio", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const inspectFactoryForProject = requireExport(
    runnerMod,
    "plugin/server/factory-setup-runner.ts",
    "inspectFactoryForProject",
  );
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  const { deps } = await makeSetupRunnerDeps(sandbox, t);

  await startMockSpoolServer(
    sandbox.stateDir,
    async (req) => {
      if (req.kind === "factory_inspect") {
        const snapshot = await inspectFactoryForProject(deps, { slug: repo.slug, root: repo.root });
        return { ok: true, data: snapshot, summary: "Inspected factory" };
      }
      if (req.kind === "factory_setup") {
        const res = await executeFactorySetup(deps, { slug: repo.slug, root: repo.root }, {
          actions: req.actions,
          reason: req.reason,
        });
        return res;
      }
      return { ok: false, code: "unexpected-spool-kind", error: `Unexpected ${req.kind}` };
    },
    { t },
  );

  const bridge = await spawnMcpBridge([], {
    env: sandbox.env,
    stateDir: sandbox.stateDir,
    role: "supervisor",
    cwd: repo.root,
  });
  t.after(() => bridge.close());

  const inspectReply = await bridge.callTool("supervisor_inspect_factory", { workspace: repo.root });
  assert.notEqual(inspectReply.isError, true, inspectReply.text());
  const inspectJson = JSON.parse(inspectReply.text());
  const inspectData = inspectJson.data ?? inspectJson.snapshot ?? inspectJson;
  const notionInSnapshot = inspectData.helperMcps?.find((m) => m.name === "notion-mcp-server");
  assert.ok(notionInSnapshot, "supervisor_inspect_factory must return Project-scoped helperMcps");
  assert.ok(
    notionInSnapshot.origin !== undefined || notionInSnapshot.machineWide === false || notionInSnapshot.scope === "project-scoped",
    "inspect snapshot helperMcps must carry Project-scoped metadata",
  );

  const setupReply = await bridge.callTool("supervisor_setup_factory", {
    workspace: repo.root,
    actions: [{ kind: "set_project_helper_mcp", name: "notion-mcp-server", enabled: true }],
    reason: "Enable notion-mcp-server via live MCP bridge.",
  });
  assert.notEqual(setupReply.isError, true, setupReply.text());

  const settings = readProjectSettings(sandbox.stateDir, repo.slug);
  assert.ok(settings.helperMcps?.includes("notion-mcp-server"));
});

// ===========================================================================
// Feature #15: Private Vault project-settings Sync
// ===========================================================================

test("T1-15.1: collectLocalStateIntoRuntime stages project-settings.json for plain non-mobile Project", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "plain-cli"), { "README.md": "# cli\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");
  const setProjectSkillPacks = requireExport(settingsMod, "src/project-settings.ts", "setProjectSkillPacks");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const collectLocalStateIntoRuntime = requireExport(
    vaultMatMod,
    "src/vault-materialization.ts",
    "collectLocalStateIntoRuntime",
  );
  const readVaultManifestAt = requireExport(vaultMatMod, "src/vault-materialization.ts", "readVaultManifestAt");

  setProjectSkillPacks(sandbox.stateDir, repo.slug, ["science"]);
  setProjectHelperMcps(sandbox.stateDir, repo.slug, ["exa", "supabase"]);

  collectLocalStateIntoRuntime(sandbox.paseoHome, { userHome: sandbox.homeDir });

  const runtimeRoot = join(sandbox.paseoHome, "vault-runtime");
  const manifest = readVaultManifestAt(runtimeRoot);
  const appKeys = Object.keys(manifest);
  assert.ok(appKeys.length >= 1, "vault.manifest.json must include the plain non-mobile Project");
  const key = appKeys.find((k) => manifest[k]?.repoBasename === "plain-cli");
  assert.ok(key, "vault.manifest.json must contain plain-cli canonicalAppKey");

  const stagedPath = join(runtimeRoot, "config", "apps", key, "project-settings.json");
  assert.equal(existsSync(stagedPath), true, `Expected ${stagedPath} to be staged`);
  const staged = JSON.parse(await readFile(stagedPath, "utf8"));
  assert.deepEqual(staged.skillPacks, ["science"]);
  assert.deepEqual(staged.helperMcps, ["exa", "supabase"]);
});

test("T1-15.2: strict exclusion of repoMcpTrust and host-local fields during collection", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "exclude-fields"), { "README.md": "# ex\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const writeProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "writeProjectSettings");
  const collectLocalStateIntoRuntime = requireExport(
    vaultMatMod,
    "src/vault-materialization.ts",
    "collectLocalStateIntoRuntime",
  );
  const readVaultManifestAt = requireExport(vaultMatMod, "src/vault-materialization.ts", "readVaultManifestAt");

  const base = readProjectSettings(sandbox.stateDir, repo.slug);
  writeProjectSettings(sandbox.stateDir, repo.slug, {
    ...base,
    revision: 1,
    skillPacks: ["expo"],
    helperMcps: ["exa"],
    repoMcpTrust: {
      "local-db": {
        sha256: "a".repeat(64),
        approvedAt: "2026-12-02T00:00:00.000Z",
        sourceFile: ".mcp.json",
      },
    },
    openDesignCheckpointPaths: ["design/screen.png"],
    openDesignSource: { kind: "host", requestId: "req-1" },
    openDesignLink: {
      projectId: "od-1",
      projectName: "OD",
      digest: "d".repeat(64),
      syncedAt: "2026-12-02T00:00:00.000Z",
      sourceUpdatedAt: "2026-12-02T00:00:00.000Z",
      files: ["design-manifest.json"],
    },
    release: { mode: "on-request", branch: "main", updatedAt: "2026-12-02T00:00:00.000Z" },
    storeRelease: { mode: "on-request", updatedAt: "2026-12-02T00:00:00.000Z" },
  });

  collectLocalStateIntoRuntime(sandbox.paseoHome, { userHome: sandbox.homeDir });
  const runtimeRoot = join(sandbox.paseoHome, "vault-runtime");
  const manifest = readVaultManifestAt(runtimeRoot);
  const key = Object.keys(manifest).find((k) => manifest[k]?.repoBasename === "exclude-fields");
  assert.ok(key);

  const staged = JSON.parse(await readFile(join(runtimeRoot, "config", "apps", key, "project-settings.json"), "utf8"));
  assert.deepEqual(staged.skillPacks, ["expo"]);
  assert.deepEqual(staged.helperMcps, ["exa"]);
  for (const forbidden of [
    "repoMcpTrust",
    "openDesignLink",
    "openDesignSource",
    "openDesignCheckpointPaths",
    "release",
    "storeRelease",
  ]) {
    assert.equal(Object.hasOwn(staged, forbidden), false, `Staged project-settings.json must exclude ${forbidden}`);
  }
});

test("T1-15.3: cross-machine hydration across distinct local paths & slugs", async (t) => {
  const m1 = await createE2ESandbox(t);
  const m2 = await createE2ESandbox(t);

  const repo1 = await initGitRepo(join(m1.workspaceDir, "shared-app"), { "README.md": "# 1\n" }, "init", {
    env: m1.env,
  });
  const repo2 = await initGitRepo(join(m2.workspaceDir, "nested", "shared-app"), { "README.md": "# 2\n" }, "init", {
    env: m2.env,
  });
  assert.notEqual(repo1.slug, repo2.slug, "Distinct checkout paths must have distinct local slugs");

  await registerProjectInState(m1.stateDir, { workspace: repo1.root });
  await registerProjectInState(m2.stateDir, { workspace: repo2.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");
  const setProjectSkillPacks = requireExport(settingsMod, "src/project-settings.ts", "setProjectSkillPacks");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const collectLocalStateIntoRuntime = requireExport(
    vaultMatMod,
    "src/vault-materialization.ts",
    "collectLocalStateIntoRuntime",
  );
  const materializeConfigsFromRuntime = requireExport(
    vaultMatMod,
    "src/vault-materialization.ts",
    "materializeConfigsFromRuntime",
  );

  setProjectSkillPacks(m1.stateDir, repo1.slug, ["firebase", "science"]);
  setProjectHelperMcps(m1.stateDir, repo1.slug, ["exa", "firebase"]);

  collectLocalStateIntoRuntime(m1.paseoHome, { userHome: m1.homeDir });
  await cp(join(m1.paseoHome, "vault-runtime"), join(m2.paseoHome, "vault-runtime"), { recursive: true });

  materializeConfigsFromRuntime(m2.paseoHome, false, { userHome: m2.homeDir });
  const m2Settings = readProjectSettings(m2.stateDir, repo2.slug);
  assert.deepEqual(m2Settings.skillPacks, ["firebase", "science"]);
  assert.deepEqual(m2Settings.helperMcps, ["exa", "firebase"]);
  assert.ok(m2Settings.revision >= 1);
});

test("T1-15.4: full pushVault -> hydrateVaultDirect round-trip via bare git remote", async (t) => {
  const m1 = await createE2ESandbox(t);
  const m2 = await createE2ESandbox(t);
  const { bareRemoteDir } = await registerBareRemoteVault(m1, t);

  const repo1 = await initGitRepo(join(m1.workspaceDir, "vault-rt-app"), { "README.md": "# rt\n" }, "init", {
    env: m1.env,
  });
  const repo2 = await initGitRepo(join(m2.workspaceDir, "other", "vault-rt-app"), { "README.md": "# rt\n" }, "init", {
    env: m2.env,
  });
  await registerProjectInState(m1.stateDir, { workspace: repo1.root });
  await registerProjectInState(m2.stateDir, { workspace: repo2.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const vaultMod = await importRepoModule("src/vault.ts");
  const setProjectSkillPacks = requireExport(settingsMod, "src/project-settings.ts", "setProjectSkillPacks");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const saveVaultConfig = requireExport(vaultMod, "src/vault.ts", "saveVaultConfig");
  const pushVault = requireExport(vaultMod, "src/vault.ts", "pushVault");
  const hydrateVaultDirect = requireExport(vaultMod, "src/vault.ts", "hydrateVaultDirect");

  setProjectSkillPacks(m1.stateDir, repo1.slug, ["expo"]);
  setProjectHelperMcps(m1.stateDir, repo1.slug, ["exa", "expo-mcp"]);
  setRepoMcpTrust(m1.stateDir, repo1.slug, "local-db", {
    sha256: "d".repeat(64),
    sourceFile: ".mcp.json",
  });

  saveVaultConfig(m1.paseoHome, { repo: "test-owner/factory-vault", branch: "main", nodeId: "node-1" });
  saveVaultConfig(m2.paseoHome, { repo: "test-owner/factory-vault", branch: "main", nodeId: "node-2" });

  const r1 = makeIsolatedVaultRunner(m1, { bareRemoteDir, ghAuthenticated: true });
  const pushRes = await pushVault(m1.paseoHome, { runner: r1.runner });
  assert.equal(pushRes.pushed, true);

  const r2 = makeIsolatedVaultRunner(m2, { bareRemoteDir, ghAuthenticated: true });
  const hydRes = await hydrateVaultDirect(m2.paseoHome, { runner: r2.runner, overwriteConfigs: true });
  assert.ok(hydRes.hydratedFiles.some((f) => f.endsWith("/project-settings.json")));

  const m2Settings = readProjectSettings(m2.stateDir, repo2.slug);
  assert.deepEqual(m2Settings.skillPacks, ["expo"]);
  assert.deepEqual(m2Settings.helperMcps, ["exa", "expo-mcp"]);
  assert.equal(m2Settings.repoMcpTrust, undefined, "repoMcpTrust must never propagate across hosts via Vault");
});

test("T1-15.5: overwriteConfigs: false vs true merge semantics", async (t) => {
  const m1 = await createE2ESandbox(t);
  const m2 = await createE2ESandbox(t);

  const repo1 = await initGitRepo(join(m1.workspaceDir, "merge-app"), { "README.md": "# m\n" }, "init", {
    env: m1.env,
  });
  const repo2 = await initGitRepo(join(m2.workspaceDir, "merge-app"), { "README.md": "# m\n" }, "init", {
    env: m2.env,
  });
  await registerProjectInState(m1.stateDir, { workspace: repo1.root });
  await registerProjectInState(m2.stateDir, { workspace: repo2.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");
  const setProjectSkillPacks = requireExport(settingsMod, "src/project-settings.ts", "setProjectSkillPacks");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const collectLocalStateIntoRuntime = requireExport(
    vaultMatMod,
    "src/vault-materialization.ts",
    "collectLocalStateIntoRuntime",
  );
  const materializeConfigsFromRuntime = requireExport(
    vaultMatMod,
    "src/vault-materialization.ts",
    "materializeConfigsFromRuntime",
  );

  setProjectSkillPacks(m1.stateDir, repo1.slug, ["firebase"]);
  setProjectHelperMcps(m1.stateDir, repo1.slug, ["exa", "firebase"]);
  collectLocalStateIntoRuntime(m1.paseoHome, { userHome: m1.homeDir });

  setProjectSkillPacks(m2.stateDir, repo2.slug, ["expo"]);
  setProjectHelperMcps(m2.stateDir, repo2.slug, ["exa"]);
  const revBefore = readProjectSettings(m2.stateDir, repo2.slug).revision;

  await cp(join(m1.paseoHome, "vault-runtime"), join(m2.paseoHome, "vault-runtime"), { recursive: true });

  materializeConfigsFromRuntime(m2.paseoHome, false, { userHome: m2.homeDir });
  const kept = readProjectSettings(m2.stateDir, repo2.slug);
  assert.deepEqual(kept.skillPacks, ["expo"]);
  assert.deepEqual(kept.helperMcps, ["exa"]);

  materializeConfigsFromRuntime(m2.paseoHome, true, { userHome: m2.homeDir });
  const overwritten = readProjectSettings(m2.stateDir, repo2.slug);
  assert.deepEqual(overwritten.skillPacks, ["firebase"]);
  assert.deepEqual(overwritten.helperMcps, ["exa", "firebase"]);
  assert.ok(overwritten.revision > revBefore);
});

// ===========================================================================
// Feature #16: Additive FactoryView Projections
// ===========================================================================

test("T1-16.1: FACTORY_VIEW_VERSION === 5 & backward compatibility of FactoryViewSchema", async () => {
  const viewMod = await importRepoModule("plugin/shared/view.ts");
  const FACTORY_VIEW_VERSION = requireExport(viewMod, "plugin/shared/view.ts", "FACTORY_VIEW_VERSION");
  const FactoryViewSchema = requireExport(viewMod, "plugin/shared/view.ts", "FactoryViewSchema");
  const ProjectHelperMcpViewSchema = requireExport(viewMod, "plugin/shared/view.ts", "ProjectHelperMcpViewSchema");
  const RepoSkillViewSchema = requireExport(viewMod, "plugin/shared/view.ts", "RepoSkillViewSchema");

  assert.equal(FACTORY_VIEW_VERSION, 5);

  const legacy = makeBaseSnapshotView();
  assert.equal(FactoryViewSchema.safeParse(legacy).success, true, "Legacy FactoryView without Wave 5 fields must parse");

  const helperEntry = {
    name: "exa",
    transport: "http",
    origin: "universal",
    enabled: true,
    machineEnabled: true,
    status: "connected",
    trustState: "n/a",
    readOnlySafe: true,
  };
  assert.equal(ProjectHelperMcpViewSchema.safeParse(helperEntry).success, true);

  const repoSkillEntry = {
    name: "repo-flow",
    source: "claude",
    relativePath: ".claude/skills/repo-flow",
  };
  assert.equal(RepoSkillViewSchema.safeParse(repoSkillEntry).success, true);

  const enriched = makeBaseSnapshotView({
    projectHelperMcps: [helperEntry],
    projectHelperMcpsExplicit: false,
    repoSkills: [repoSkillEntry],
  });
  assert.equal(FactoryViewSchema.safeParse(enriched).success, true);
});

test("T1-16.2: snapshot({ projectRoot }) auto-detect projection (origin, readOnlySafe, explicit: false)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "expo-supa-view"),
    { "package.json": JSON.stringify({ dependencies: { expo: "^52.0.0", "@supabase/supabase-js": "^2.0.0" } }) },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      context7: { url: "https://mcp.context7.com/mcp", overrideEnabled: true },
      "expo-mcp": { transport: "stdio", overrideEnabled: true },
      supabase: { transport: "stdio", overrideEnabled: true },
      "notion-mcp-server": { transport: "stdio", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const viewMod = await importRepoModule("plugin/shared/view.ts");
  const FactoryViewSchema = requireExport(viewMod, "plugin/shared/view.ts", "FactoryViewSchema");
  const { handlers } = await makeSurfaceContext(sandbox, t);

  const res = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.view.version, 5);
  assert.equal(res.view.projectHelperMcpsExplicit, false);
  assert.equal(FactoryViewSchema.safeParse(res.view).success, true);

  const byName = new Map((res.view.projectHelperMcps ?? []).map((m) => [m.name, m]));
  assert.equal(byName.get("exa")?.origin, "universal");
  assert.equal(byName.get("exa")?.enabled, true);
  assert.equal(byName.get("exa")?.readOnlySafe, true);
  assert.equal(byName.get("context7")?.origin, "universal");
  assert.equal(byName.get("context7")?.enabled, true);
  assert.equal(byName.get("expo-mcp")?.origin, "stack");
  assert.equal(byName.get("expo-mcp")?.enabled, true);
  assert.equal(byName.get("expo-mcp")?.readOnlySafe, false);
  assert.equal(byName.get("supabase")?.origin, "stack");
  assert.equal(byName.get("supabase")?.enabled, true);
  assert.equal(byName.get("notion-mcp-server")?.enabled, false);
});

test("T1-16.3: snapshot({ projectRoot }) repo MCP trust projection (approval_required vs trusted)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "repo-mcp-view"), { "README.md": "# v\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "pending-srv": { command: process.execPath, args: ["-e", "0"] } },
    piMcpJson: { "trusted-srv": { url: "https://example.invalid/mcp" } },
  });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");

  const trustedEntry = discoverRepoMcps(repo.root).find((m) => m.name === "trusted-srv");
  assert.ok(trustedEntry);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "trusted-srv", {
    sha256: trustedEntry.sha256,
    sourceFile: ".pi/mcp.json",
  });

  const { handlers } = await makeSurfaceContext(sandbox, t);
  const res = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(res.ok, true, res.error);

  const byName = new Map((res.view.projectHelperMcps ?? []).map((m) => [m.name, m]));
  const pending = byName.get("pending-srv");
  const trusted = byName.get("trusted-srv");

  assert.equal(pending?.origin, "repo");
  assert.equal(pending?.trustState, "approval_required");
  assert.equal(pending?.status, "approval_required");
  assert.equal(pending?.sourceFile, ".mcp.json");
  assert.match(pending?.repoSha256 ?? "", /^[a-f0-9]{64}$/);
  assert.equal(pending?.enabled, false);
  assert.equal(pending?.readOnlySafe, false);

  assert.equal(trusted?.origin, "repo");
  assert.equal(trusted?.trustState, "trusted");
  assert.equal(trusted?.sourceFile, ".pi/mcp.json");
  assert.equal(trusted?.enabled, true);
});

test("T1-16.4: snapshot({ projectRoot }) repoSkills & skillHub repo provenance with clean repo", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "repo-skills-view"), { "README.md": "# rs\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  // Global tdd skill
  const globalTddDir = join(sandbox.homeDir, ".agents", "skills", "tdd");
  await mkdir(globalTddDir, { recursive: true });
  await writeFile(join(globalTddDir, "SKILL.md"), "---\nname: tdd\n---\n# global tdd\n", "utf8");

  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "tdd", source: "claude", content: "---\nname: tdd\n---\n# repo tdd\n" },
      { name: "repo-guide", source: "codex" },
    ],
  });
  const snapBefore = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const { handlers } = await makeSurfaceContext(sandbox, t);
  const res = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(res.ok, true, res.error);

  const repoSkillNames = (res.view.repoSkills ?? []).map((s) => s.name);
  assert.ok(repoSkillNames.includes("tdd"));
  assert.ok(repoSkillNames.includes("repo-guide"));

  const hubTdd = res.view.skillHub?.installedSkills?.find((s) => s.name === "tdd");
  const hubGuide = res.view.skillHub?.installedSkills?.find((s) => s.name === "repo-guide");
  assert.equal(hubTdd?.origin, "repo");
  assert.equal(hubTdd?.overridesGlobal, true);
  assert.equal(hubGuide?.origin, "repo");

  await assertRepoClean(repo.root, snapBefore, { env: sandbox.env });
});

test("T1-16.5: multi-project snapshot isolation", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repoA = await initGitRepo(
    join(sandbox.workspaceDir, "iso-a"),
    { "package.json": JSON.stringify({ dependencies: { expo: "^52.0.0", "@supabase/supabase-js": "^2.0.0" } }) },
    "init",
    { env: sandbox.env },
  );
  const repoB = await initGitRepo(join(sandbox.workspaceDir, "iso-b"), { "README.md": "# cli\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repoA.root });
  await registerProjectInState(sandbox.stateDir, { workspace: repoB.root });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      "expo-mcp": { transport: "stdio", overrideEnabled: true },
      supabase: { transport: "stdio", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );
  await seedRepoCapabilities(repoA.root, { skills: [{ name: "skill-a", source: "claude" }] });
  await seedRepoCapabilities(repoB.root, { mcpJson: { "srv-b": { command: process.execPath, args: ["-e", "0"] } } });

  const { handlers } = await makeSurfaceContext(sandbox, t);
  const viewA = (await handlers.snapshot({ projectRoot: repoA.root })).view;
  const viewB = (await handlers.snapshot({ projectRoot: repoB.root })).view;

  const mapA = new Map((viewA.projectHelperMcps ?? []).map((m) => [m.name, m]));
  const mapB = new Map((viewB.projectHelperMcps ?? []).map((m) => [m.name, m]));

  assert.equal(mapA.get("expo-mcp")?.enabled, true);
  assert.equal(mapA.get("supabase")?.enabled, true);
  assert.equal(mapA.has("srv-b"), false);
  assert.ok((viewA.repoSkills ?? []).some((s) => s.name === "skill-a"));

  assert.equal(mapB.get("exa")?.enabled, true);
  assert.equal(mapB.get("expo-mcp")?.enabled, false);
  assert.equal(mapB.get("supabase")?.enabled, false);
  assert.equal(mapB.has("srv-b"), true);
  assert.equal((viewB.repoSkills ?? []).some((s) => s.name === "skill-a"), false);
});

// ===========================================================================
// Feature #17: Surface RPC Contracts & Handlers
// ===========================================================================

test("T1-17.1: registerSurfaceRpc registers all 3 factory.helper_mcps.* RPCs & preserves retired doors", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const surfaceMod = await importRepoModule("plugin/server/surface-rpc.ts");
  const registerSurfaceRpc = requireExport(surfaceMod, "plugin/server/surface-rpc.ts", "registerSurfaceRpc");

  const { handlers } = await makeSurfaceContext(sandbox, t);
  const names = [];
  registerSurfaceRpc({ handle: (rpc) => names.push(rpc.name) }, handlers);

  for (const required of [
    "factory.helper_mcps.set_project",
    "factory.helper_mcps.reset_project",
    "factory.helper_mcps.approve_repo",
  ]) {
    assert.ok(names.includes(required), `Missing registered RPC ${required}`);
  }
  for (const retired of [
    "factory.retro",
    "factory.accept",
    "factory.lead.start",
    "factory.task.detail",
    "factory.project.add",
  ]) {
    assert.equal(names.includes(retired), false, `Retired door ${retired} must remain unregistered`);
  }
});

test("T1-17.2: helperMcpsSetProject enables opt-in server on one Project, validates Zod schema & emits onStateChange", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repoA = await initGitRepo(join(sandbox.workspaceDir, "rpc-a"), { "README.md": "# a\n" }, "init", {
    env: sandbox.env,
  });
  const repoB = await initGitRepo(join(sandbox.workspaceDir, "rpc-b"), { "README.md": "# b\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repoA.root });
  await registerProjectInState(sandbox.stateDir, { workspace: repoB.root });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      "notion-mcp-server": { transport: "stdio", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const rpcMod = await importRepoModule("plugin/shared/rpc.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const helperMcpsSetProject = requireExport(rpcMod, "plugin/shared/rpc.ts", "helperMcpsSetProject");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  const { handlers, stateChanges } = await makeSurfaceContext(sandbox, t);
  const res = await handlers.helperMcpsSetProject({
    projectRoot: repoB.root,
    name: "notion-mcp-server",
    enabled: true,
  });
  assert.equal(res.ok, true, res.error);
  const parsed = helperMcpsSetProject.output.parse(res);
  assert.equal(parsed.ok, true);
  if (res.projectHelperMcpsExplicit !== undefined) {
    assert.equal(res.projectHelperMcpsExplicit, true);
  }

  const snapAfter = await handlers.snapshot({ projectRoot: repoB.root });
  assert.equal(snapAfter.ok, true, snapAfter.error);
  assert.equal(snapAfter.view.projectHelperMcpsExplicit, true);

  assert.ok(readProjectSettings(sandbox.stateDir, repoB.slug).helperMcps?.includes("notion-mcp-server"));
  assert.equal(readProjectSettings(sandbox.stateDir, repoA.slug).helperMcps, undefined);
  assert.ok(
    stateChanges.some((ev) => ev.handler === "helperMcpsSetProject" && ev.projectRoot === repoB.root),
    "onStateChange must fire for helperMcpsSetProject",
  );
});

test("T1-17.3: helperMcpsResetProject clears explicit override & preserves repoMcpTrust and skillPacks", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "rpc-reset"), { "README.md": "# r\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const rpcMod = await importRepoModule("plugin/shared/rpc.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const helperMcpsResetProject = requireExport(rpcMod, "plugin/shared/rpc.ts", "helperMcpsResetProject");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const setProjectSkillPacks = requireExport(settingsMod, "src/project-settings.ts", "setProjectSkillPacks");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  setProjectHelperMcps(sandbox.stateDir, repo.slug, ["exa"]);
  setProjectSkillPacks(sandbox.stateDir, repo.slug, ["expo"]);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "db", {
    sha256: "e".repeat(64),
    sourceFile: ".mcp.json",
  });

  const { handlers, stateChanges } = await makeSurfaceContext(sandbox, t);
  const res = await handlers.helperMcpsResetProject({ projectRoot: repo.root });
  assert.equal(res.ok, true, res.error);
  const parsed = helperMcpsResetProject.output.parse(res);
  assert.equal(parsed.ok, true);
  if (res.projectHelperMcpsExplicit !== undefined) {
    assert.equal(res.projectHelperMcpsExplicit, false);
  }

  const snapAfter = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(snapAfter.ok, true, snapAfter.error);
  assert.equal(snapAfter.view.projectHelperMcpsExplicit, false);

  const after = readProjectSettings(sandbox.stateDir, repo.slug);
  assert.equal(after.helperMcps, undefined);
  assert.deepEqual(after.skillPacks, ["expo"]);
  assert.equal(after.repoMcpTrust?.db?.sha256, "e".repeat(64));
  assert.ok(stateChanges.some((ev) => ev.handler === "helperMcpsResetProject"));
});

test("T1-17.4: helperMcpsApproveRepo verifies live SHA-256, persists repoMcpTrust & emits onStateChange", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "rpc-approve"), { "README.md": "# ap\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "my-db": { command: process.execPath, args: ["-e", "0"] } },
  });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const rpcMod = await importRepoModule("plugin/shared/rpc.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const helperMcpsApproveRepo = requireExport(rpcMod, "plugin/shared/rpc.ts", "helperMcpsApproveRepo");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  const entry = discoverRepoMcps(repo.root).find((m) => m.name === "my-db");
  assert.ok(entry);

  const { handlers, stateChanges } = await makeSurfaceContext(sandbox, t);
  const res = await handlers.helperMcpsApproveRepo({
    projectRoot: repo.root,
    name: "my-db",
    sha256: entry.sha256,
  });
  assert.equal(res.ok, true, res.error);
  helperMcpsApproveRepo.output.parse(res);

  const saved = readProjectSettings(sandbox.stateDir, repo.slug).repoMcpTrust?.["my-db"];
  assert.equal(saved?.sha256, entry.sha256);
  assert.equal(saved?.sourceFile, ".mcp.json");
  assert.ok(typeof saved?.approvedAt === "string" && saved.approvedAt.length > 0);
  assert.ok(stateChanges.some((ev) => ev.handler === "helperMcpsApproveRepo"));

  const snap = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(snap.view.projectHelperMcps?.find((m) => m.name === "my-db")?.trustState, "trusted");
});

test("T1-17.5: end-to-end RPC dispatch through registerSurfaceRpc wrapper + snapshot refresh", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "rpc-e2e"), { "README.md": "# e2e\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      "notion-mcp-server": { transport: "stdio", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "my-db": { command: process.execPath, args: ["-e", "0"] } },
  });

  const surfaceMod = await importRepoModule("plugin/server/surface-rpc.ts");
  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const registerSurfaceRpc = requireExport(surfaceMod, "plugin/server/surface-rpc.ts", "registerSurfaceRpc");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");

  const { handlers, daemon } = await makeSurfaceContext(sandbox, t);
  const registered = new Map();
  registerSurfaceRpc({ handle: (rpc, fn) => registered.set(rpc.name, { rpc, fn }) }, handlers);

  const sha = discoverRepoMcps(repo.root).find((m) => m.name === "my-db").sha256;

  const r1 = await registered.get("factory.helper_mcps.set_project").fn(
    { projectRoot: repo.root, name: "notion-mcp-server", enabled: true },
    { paseo: daemon },
  );
  assert.equal(r1.ok, true, r1.error);

  const r2 = await registered.get("factory.helper_mcps.approve_repo").fn(
    { projectRoot: repo.root, name: "my-db", sha256: sha },
    { paseo: daemon },
  );
  assert.equal(r2.ok, true, r2.error);

  const snap1 = await registered.get("factory.snapshot").fn({ projectRoot: repo.root }, { paseo: daemon });
  assert.equal(snap1.ok, true);
  assert.equal(snap1.view.projectHelperMcpsExplicit, true);
  assert.equal(snap1.view.projectHelperMcps.find((m) => m.name === "my-db")?.trustState, "trusted");

  const r3 = await registered.get("factory.helper_mcps.reset_project").fn(
    { projectRoot: repo.root },
    { paseo: daemon },
  );
  assert.equal(r3.ok, true, r3.error);

  const snap2 = await registered.get("factory.snapshot").fn({ projectRoot: repo.root }, { paseo: daemon });
  assert.equal(snap2.view.projectHelperMcpsExplicit, false);
});

// ===========================================================================
// Feature #18: Read-Only ProjectHelperMcps UI Section
// ===========================================================================

test("F18-T1-1: renders ProjectHelperMcps card beside SkillPacks on Desktop & Mobile", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const mcps = [
    {
      name: "exa",
      transport: "http",
      origin: "universal",
      enabled: true,
      machineEnabled: true,
      status: "connected",
      trustState: "n/a",
      readOnlySafe: true,
    },
    {
      name: "supabase",
      transport: "stdio",
      origin: "stack",
      enabled: true,
      machineEnabled: true,
      status: "connected",
      trustState: "n/a",
      readOnlySafe: false,
    },
  ];

  for (const [mobile, width] of [
    [false, 960],
    [true, 390],
  ]) {
    const html = await renderClientMarkup(
      createElement(ProjectPanel, {
        theme: testTheme,
        panel: makePanelFixture(),
        mobile,
        width,
        now: Date.now(),
        daemonError: null,
        actions: makePanelActions(),
        initialUi: { tab: "project" },
        skillPacks: makeBaseHub().projectPacks,
        projectHelperMcps: mcps,
        projectHelperMcpsExplicit: false,
      }),
    );
    assert.equal(hasTestId(html, "factory-skill-packs"), true);
    assert.equal(hasTestId(html, "project-helper-mcps-card"), true, `missing card for mobile=${mobile}`);
    const card = elementOf(html, "project-helper-mcps-card");
    assert.equal(hasTestId(card, "project-helper-mcp-row-exa"), true);
    assert.equal(hasTestId(card, "project-helper-mcp-row-supabase"), true);
  }
});

test("F18-T1-2: renders exact origin pills for all 5 origin/trust states", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const mcps = [
    {
      name: "exa",
      transport: "http",
      origin: "universal",
      enabled: true,
      machineEnabled: true,
      status: "connected",
      trustState: "n/a",
      readOnlySafe: true,
    },
    {
      name: "supabase",
      transport: "stdio",
      origin: "stack",
      enabled: true,
      machineEnabled: true,
      status: "connected",
      trustState: "n/a",
      readOnlySafe: false,
    },
    {
      name: "notion-mcp-server",
      transport: "http",
      origin: "explicit",
      enabled: true,
      machineEnabled: true,
      status: "connected",
      trustState: "n/a",
      readOnlySafe: false,
    },
    {
      name: "local-pending",
      transport: "stdio",
      origin: "repo",
      enabled: false,
      machineEnabled: false,
      status: "approval_required",
      trustState: "approval_required",
      repoSha256: "a".repeat(64),
      sourceFile: ".mcp.json",
      readOnlySafe: false,
    },
    {
      name: "local-ok",
      transport: "stdio",
      origin: "repo",
      enabled: true,
      machineEnabled: false,
      status: "connected",
      trustState: "trusted",
      repoSha256: "b".repeat(64),
      sourceFile: ".pi/mcp.json",
      readOnlySafe: false,
    },
  ];

  const html = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcps: mcps,
      projectHelperMcpsExplicit: true,
    }),
  );

  assert.match(elementOf(html, "project-helper-mcp-origin-exa"), /Universal/i);
  assert.match(elementOf(html, "project-helper-mcp-origin-supabase"), /Detected/i);
  assert.match(elementOf(html, "project-helper-mcp-origin-notion-mcp-server"), /Explicit/i);
  assert.match(elementOf(html, "project-helper-mcp-origin-local-pending"), /Repo\s*·\s*Approval required/i);
  assert.match(elementOf(html, "project-helper-mcp-origin-local-ok"), /Repo\s*·\s*Trusted/i);
});

test("F18-T1-3: renders explicit vs auto badge (project-helper-mcps-explicit-badge)", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const mcps = [
    {
      name: "exa",
      transport: "http",
      origin: "universal",
      enabled: true,
      machineEnabled: true,
      status: "connected",
      trustState: "n/a",
      readOnlySafe: true,
    },
  ];

  const htmlAuto = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcps: mcps,
      projectHelperMcpsExplicit: false,
    }),
  );
  assert.match(elementOf(htmlAuto, "project-helper-mcps-explicit-badge"), /Auto/i);

  const htmlExp = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcps: mcps,
      projectHelperMcpsExplicit: true,
    }),
  );
  assert.match(elementOf(htmlExp, "project-helper-mcps-explicit-badge"), /Explicit/i);
});

test("F18-T1-4: renders health/trust status badges & read-only indicator (project-helper-mcp-status-<name>)", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const mcps = [
    { name: "s-conn", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
    { name: "s-auth", transport: "http", origin: "stack", enabled: false, machineEnabled: true, status: "auth_expired", trustState: "n/a", readOnlySafe: false },
    { name: "s-env", transport: "stdio", origin: "stack", enabled: false, machineEnabled: true, status: "missing_env", trustState: "n/a", readOnlySafe: false },
    { name: "s-unreach", transport: "http", origin: "stack", enabled: true, machineEnabled: true, status: "unreachable", trustState: "n/a", readOnlySafe: false },
    { name: "s-dis", transport: "stdio", origin: "explicit", enabled: false, machineEnabled: false, status: "disabled", trustState: "n/a", readOnlySafe: false },
    { name: "s-appr", transport: "stdio", origin: "repo", enabled: false, machineEnabled: false, status: "approval_required", trustState: "approval_required", repoSha256: "a".repeat(64), sourceFile: ".mcp.json", readOnlySafe: false },
  ];

  const html = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcps: mcps,
      projectHelperMcpsExplicit: false,
    }),
  );

  assert.match(elementOf(html, "project-helper-mcp-status-s-conn"), /connected/i);
  assert.match(elementOf(html, "project-helper-mcp-status-s-auth"), /auth.?expired/i);
  assert.match(elementOf(html, "project-helper-mcp-status-s-env"), /missing.?(env|key)/i);
  assert.match(elementOf(html, "project-helper-mcp-status-s-unreach"), /unreachable/i);
  assert.match(elementOf(html, "project-helper-mcp-status-s-dis"), /disabled/i);
  assert.match(elementOf(html, "project-helper-mcp-status-s-appr"), /approval.?required/i);
  const connRow = elementOf(html, "project-helper-mcp-row-s-conn");
  const mutRow = elementOf(html, "project-helper-mcp-row-s-unreach");
  assert.match(connRow, /read.?only|safe/i);
  assert.notEqual(
    /read.?only|safe/i.test(connRow),
    /read.?only|safe/i.test(mutRow),
    "readOnlySafe: true row must be distinguishable from readOnlySafe: false row",
  );
});

test("F18-T1-5: Mobile renders zero <button> elements inside project-helper-mcps-card", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const html = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: true,
      width: 390,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({
        setProjectHelperMcp() {},
        resetProjectHelperMcps() {},
        approveRepoHelperMcp() {},
      }),
      initialUi: { tab: "project" },
      projectHelperMcpsExplicit: true,
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
        { name: "local-pending", transport: "stdio", origin: "repo", enabled: false, machineEnabled: false, status: "approval_required", trustState: "approval_required", repoSha256: "a".repeat(64), sourceFile: ".mcp.json", readOnlySafe: false },
      ],
    }),
  );

  const card = elementOf(html, "project-helper-mcps-card");
  assertZeroButtons(card, "Mobile ProjectHelperMcps card must render zero <button> elements");
  assert.equal(hasTestId(html, "project-helper-mcp-toggle-exa"), false);
  assert.equal(hasTestId(html, "project-helper-mcp-approve-local-pending"), false);
  assert.equal(hasTestId(html, "project-helper-mcps-reset-btn"), false);
});

test("F18-T1-6: mounts cleanly under RN-like nativeWindow: true on Mobile without DOM APIs", async (t) => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "ios" });
  const dom = await mountClientDom(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: true,
      width: 390,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
        { name: "supabase", transport: "stdio", origin: "stack", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: false },
      ],
      projectHelperMcpsExplicit: false,
    }),
    { t, nativeWindow: true },
  );

  assert.equal(dom.window.addEventListener, undefined);
  assert.equal(globalThis.document, undefined);
  const card = dom.byId("project-helper-mcps-card");
  assert.ok(card, "expected project-helper-mcps-card under nativeWindow");
  assert.equal(card.querySelectorAll("button").length, 0);
  await dom.unmount();
});

// ===========================================================================
// Feature #19: Shell RPC Actions
// ===========================================================================

test("F19-T1-1: Shell setProjectHelperMcp dispatches factory.helper_mcps.set_project & refreshes snapshot", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  let snapCalls = 0;
  const view = makeBaseSnapshotView({
    projectHelperMcpsExplicit: false,
    projectHelperMcps: [
      { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
      { name: "notion-mcp-server", transport: "stdio", origin: "explicit", enabled: false, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: false },
    ],
  });

  const dom = await mountClientDom(
    createElement(FactoryShell, {
      theme: testTheme,
      layout: { compact: false, platform: "web" },
      dir: "/project",
      surface: "panel",
    }),
    {
      t,
      rpc: async (name) => {
        if (name === "factory.snapshot") {
          snapCalls += 1;
          return { ok: true, view };
        }
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        if (name === "factory.helper_mcps.set_project") {
          return { ok: true, summary: "Enabled notion-mcp-server for my-app." };
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  const beforeSnaps = snapCalls;
  await dom.click("project-helper-mcp-toggle-notion-mcp-server");

  const setCall = dom.calls.find((c) => c.name === "factory.helper_mcps.set_project");
  assert.deepEqual(setCall?.input, {
    projectRoot: "/project",
    name: "notion-mcp-server",
    enabled: true,
  });
  assert.ok(snapCalls > beforeSnaps, "factory.snapshot must refresh after set_project");
  await dom.unmount();
});

test("F19-T1-2: Shell setProjectHelperMcp toggle off passes enabled: false and updates UI from refreshed snapshot", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  let explicit = false;
  let exaEnabled = true;

  const makeView = () =>
    makeBaseSnapshotView({
      projectHelperMcpsExplicit: explicit,
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: explicit ? "explicit" : "universal", enabled: exaEnabled, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
      ],
    });

  const dom = await mountClientDom(
    createElement(FactoryShell, {
      theme: testTheme,
      layout: { compact: false, platform: "web" },
      dir: "/project",
      surface: "panel",
    }),
    {
      t,
      rpc: async (name) => {
        if (name === "factory.snapshot") return { ok: true, view: makeView() };
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        if (name === "factory.helper_mcps.set_project") {
          explicit = true;
          exaEnabled = false;
          return { ok: true, summary: "Disabled exa for my-app." };
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  await dom.click("project-helper-mcp-toggle-exa");

  const setCall = dom.calls.find((c) => c.name === "factory.helper_mcps.set_project");
  assert.deepEqual(setCall?.input, { projectRoot: "/project", name: "exa", enabled: false });
  assert.match(dom.byId("project-helper-mcps-explicit-badge")?.textContent ?? "", /Explicit/i);
  assert.ok(dom.byId("project-helper-mcps-reset-btn"), "Reset button must appear once explicit");
  await dom.unmount();
});

test("F19-T1-3: Shell resetProjectHelperMcps dispatches factory.helper_mcps.reset_project & refreshes snapshot", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  let explicit = true;

  const makeView = () =>
    makeBaseSnapshotView({
      projectHelperMcpsExplicit: explicit,
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
      ],
    });

  const dom = await mountClientDom(
    createElement(FactoryShell, {
      theme: testTheme,
      layout: { compact: false, platform: "web" },
      dir: "/project",
      surface: "panel",
    }),
    {
      t,
      rpc: async (name) => {
        if (name === "factory.snapshot") return { ok: true, view: makeView() };
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        if (name === "factory.helper_mcps.reset_project") {
          explicit = false;
          return { ok: true, summary: "Reset helper MCPs to auto-detected defaults." };
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  await dom.click("project-helper-mcps-reset-btn");

  const resetCall = dom.calls.find((c) => c.name === "factory.helper_mcps.reset_project");
  assert.deepEqual(resetCall?.input, { projectRoot: "/project" });
  assert.equal(dom.byId("project-helper-mcps-reset-btn"), null);
  await dom.unmount();
});

test("F19-T1-4: Shell approveRepoHelperMcp dispatches factory.helper_mcps.approve_repo with sha256", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  const sha = "a".repeat(64);
  let trusted = false;

  const makeView = () =>
    makeBaseSnapshotView({
      projectHelperMcpsExplicit: false,
      projectHelperMcps: [
        {
          name: "local-db",
          transport: "stdio",
          origin: "repo",
          enabled: trusted,
          machineEnabled: false,
          status: trusted ? "connected" : "approval_required",
          trustState: trusted ? "trusted" : "approval_required",
          repoSha256: sha,
          sourceFile: ".mcp.json",
          readOnlySafe: false,
        },
      ],
    });

  const dom = await mountClientDom(
    createElement(FactoryShell, {
      theme: testTheme,
      layout: { compact: false, platform: "web" },
      dir: "/project",
      surface: "panel",
    }),
    {
      t,
      rpc: async (name) => {
        if (name === "factory.snapshot") return { ok: true, view: makeView() };
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        if (name === "factory.helper_mcps.approve_repo") {
          trusted = true;
          return { ok: true, summary: "Approved local-db from .mcp.json." };
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  await dom.click("project-helper-mcp-approve-local-db");

  const approveCall = dom.calls.find((c) => c.name === "factory.helper_mcps.approve_repo");
  assert.deepEqual(approveCall?.input, { projectRoot: "/project", name: "local-db", sha256: sha });
  assert.match(dom.byId("project-helper-mcp-origin-local-db")?.textContent ?? "", /Repo\s*·\s*Trusted/i);
  await dom.unmount();
});

test("F19-T1-5: Shell RPC { ok: false } refusal surfaces toast.error and clears busy cleanly", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  const sha = "a".repeat(64);
  const view = makeBaseSnapshotView({
    projectHelperMcpsExplicit: false,
    projectHelperMcps: [
      {
        name: "local-db",
        transport: "stdio",
        origin: "repo",
        enabled: false,
        machineEnabled: false,
        status: "approval_required",
        trustState: "approval_required",
        repoSha256: sha,
        sourceFile: ".mcp.json",
        readOnlySafe: false,
      },
    ],
  });

  const dom = await mountClientDom(
    createElement(FactoryShell, {
      theme: testTheme,
      layout: { compact: false, platform: "web" },
      dir: "/project",
      surface: "panel",
    }),
    {
      t,
      rpc: async (name) => {
        if (name === "factory.snapshot") return { ok: true, view };
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        if (name === "factory.helper_mcps.approve_repo") {
          return { ok: false, code: "repo-mcp-sha-mismatch", error: "Repo MCP SHA-256 drifted since snapshot" };
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  await dom.click("project-helper-mcp-approve-local-db");

  assert.equal(dom.errors.length, 1);
  assert.match(dom.errors[0], /Repo MCP SHA-256 drifted/);
  assert.equal(dom.toasts.some((item) => item.error === true), true);
  assert.equal(dom.byId("project-helper-mcp-approve-local-db")?.disabled, false);
  assert.match(dom.byId("project-helper-mcp-origin-local-db")?.textContent ?? "", /Approval required/i);
  await dom.unmount();
});

test("F19-T1-6: Shell success summary toast & snapshot refresh parity", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  const view = makeBaseSnapshotView({
    projectHelperMcpsExplicit: false,
    projectHelperMcps: [
      { name: "notion-mcp-server", transport: "stdio", origin: "explicit", enabled: false, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: false },
    ],
  });

  const dom = await mountClientDom(
    createElement(FactoryShell, {
      theme: testTheme,
      layout: { compact: false, platform: "web" },
      dir: "/project",
      surface: "panel",
    }),
    {
      t,
      rpc: async (name) => {
        if (name === "factory.snapshot") return { ok: true, view };
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        if (name === "factory.helper_mcps.set_project") {
          return { ok: true, summary: "Enabled notion-mcp-server for my-app." };
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  await dom.click("project-helper-mcp-toggle-notion-mcp-server");

  assert.equal(dom.errors.length, 0);
  assert.equal(dom.toasts.some((item) => !item.error && /Enabled notion-mcp-server/.test(item.msg)), true);
  await dom.unmount();
});

// ===========================================================================
// Feature #20: Desktop-Only Interactive Write Controls
// ===========================================================================

test("F20-T1-1: Desktop mounts project-helper-mcp-toggle-<name> & invokes callback", async (t) => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const calls = [];
  const dom = await mountClientDom(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({
        setProjectHelperMcp: (name, enabled) => calls.push([name, enabled]),
      }),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
        { name: "supabase", transport: "stdio", origin: "stack", enabled: false, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: false },
      ],
      projectHelperMcpsExplicit: false,
    }),
    { t },
  );

  assert.equal(dom.byId("project-helper-mcp-toggle-exa")?.tagName, "BUTTON");
  assert.equal(dom.byId("project-helper-mcp-toggle-supabase")?.tagName, "BUTTON");
  await dom.click("project-helper-mcp-toggle-supabase");
  assert.deepEqual(calls, [["supabase", true]]);
  await dom.unmount();
});

test("F20-T1-2: Toggle disabled with Settings hint when !machineEnabled, auth_expired, or missing_env", async (t) => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const calls = [];
  const dom = await mountClientDom(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({
        setProjectHelperMcp: (name, enabled) => calls.push([name, enabled]),
      }),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        { name: "s1", transport: "stdio", origin: "explicit", enabled: false, machineEnabled: false, status: "disabled", trustState: "n/a", readOnlySafe: false },
        { name: "s2", transport: "http", origin: "stack", enabled: false, machineEnabled: true, status: "auth_expired", trustState: "n/a", readOnlySafe: false },
        { name: "s3", transport: "stdio", origin: "stack", enabled: false, machineEnabled: true, status: "missing_env", trustState: "n/a", readOnlySafe: false },
      ],
      projectHelperMcpsExplicit: false,
    }),
    { t },
  );

  for (const name of ["s1", "s2", "s3"]) {
    const btn = dom.byId(`project-helper-mcp-toggle-${name}`);
    assert.ok(btn, `expected toggle for ${name}`);
    assert.equal(btn.disabled, true, `toggle for ${name} must be disabled`);
    await dom.click(btn);
  }
  assert.equal(calls.length, 0);
  assert.match(dom.byId("project-helper-mcps-card")?.textContent ?? "", /Settings|Plugins|machine|configure/i);
  await dom.unmount();
});

test("F20-T1-3: Approve Repo MCP renders sourceFile + short SHA-256 digest and invokes approveRepoHelperMcp", async (t) => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const fullSha = "0123456789abcdef".repeat(4);
  const calls = [];
  const dom = await mountClientDom(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({
        approveRepoHelperMcp: (name, sha256) => calls.push([name, sha256]),
      }),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        {
          name: "local-api",
          transport: "stdio",
          origin: "repo",
          enabled: false,
          machineEnabled: false,
          status: "approval_required",
          trustState: "approval_required",
          repoSha256: fullSha,
          sourceFile: ".pi/mcp.json",
          readOnlySafe: false,
        },
      ],
      projectHelperMcpsExplicit: false,
    }),
    { t },
  );

  const rowText = dom.byId("project-helper-mcp-row-local-api")?.textContent ?? "";
  assert.match(rowText, /\.pi\/mcp\.json/);
  assert.match(rowText, /01234567/);

  const approveBtn = dom.byId("project-helper-mcp-approve-local-api");
  assert.equal(approveBtn?.tagName, "BUTTON");
  await dom.click(approveBtn);
  assert.deepEqual(calls, [["local-api", fullSha]]);
  await dom.unmount();
});

test("F20-T1-4: Reset to auto button shown iff !mobile && projectHelperMcpsExplicit === true", async (t) => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  let resets = 0;
  const mcps = [
    { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
  ];

  const dom = await mountClientDom(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({ resetProjectHelperMcps: () => { resets += 1; } }),
      initialUi: { tab: "project" },
      projectHelperMcps: mcps,
      projectHelperMcpsExplicit: false,
    }),
    { t },
  );
  assert.equal(dom.byId("project-helper-mcps-reset-btn"), null);

  await dom.render(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({ resetProjectHelperMcps: () => { resets += 1; } }),
      initialUi: { tab: "project" },
      projectHelperMcps: mcps,
      projectHelperMcpsExplicit: true,
    }),
  );
  const resetBtn = dom.byId("project-helper-mcps-reset-btn");
  assert.equal(resetBtn?.tagName, "BUTTON");
  await dom.click(resetBtn);
  assert.equal(resets, 1);
  await dom.unmount();
});

test("F20-T1-5: Trusted repo MCP hides Approve Repo MCP button and shows Repo · Trusted", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const html = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({ approveRepoHelperMcp() {} }),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        {
          name: "local-api",
          transport: "stdio",
          origin: "repo",
          enabled: true,
          machineEnabled: false,
          status: "connected",
          trustState: "trusted",
          repoSha256: "a".repeat(64),
          sourceFile: ".mcp.json",
          readOnlySafe: false,
        },
      ],
      projectHelperMcpsExplicit: false,
    }),
  );

  assert.equal(hasTestId(html, "project-helper-mcp-approve-local-api"), false);
  assert.match(elementOf(html, "project-helper-mcp-origin-local-api"), /Repo\s*·\s*Trusted/i);
});

test("F20-T1-6: Mobile (mobile: true) omits all 3 Desktop write controls even when actions are passed", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "ios" });
  const html = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: true,
      width: 390,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({
        setProjectHelperMcp() { assert.fail("Mobile must never wire setProjectHelperMcp"); },
        resetProjectHelperMcps() { assert.fail("Mobile must never wire resetProjectHelperMcps"); },
        approveRepoHelperMcp() { assert.fail("Mobile must never wire approveRepoHelperMcp"); },
      }),
      initialUi: { tab: "project" },
      projectHelperMcpsExplicit: true,
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
        { name: "local-api", transport: "stdio", origin: "repo", enabled: false, machineEnabled: false, status: "approval_required", trustState: "approval_required", repoSha256: "a".repeat(64), sourceFile: ".mcp.json", readOnlySafe: false },
      ],
    }),
  );

  assert.equal(hasTestId(html, "project-helper-mcp-toggle-exa"), false);
  assert.equal(hasTestId(html, "project-helper-mcp-approve-local-api"), false);
  assert.equal(hasTestId(html, "project-helper-mcps-reset-btn"), false);
  assertZeroButtons(elementOf(html, "project-helper-mcps-card"));
});

// ===========================================================================
// Feature #21: Skill Hub Repo Provenance Badge
// ===========================================================================

test("F21-T1-1: SkillHubCard renders skill-hub-repo-badge-<name> for repo-discovered skills", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-badge"), { "README.md": "# hb\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, { skills: [{ name: "repo-flow", source: "claude" }] });

  const skillHubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(skillHubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir, projectRoot: repo.root });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx");
  const html = await renderClientMarkup(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, projectRoot: repo.root, defaultOpen: true }),
  );

  assert.equal(hasTestId(html, "skill-hub-skill-repo-flow"), true);
  assert.equal(hasTestId(html, "skill-hub-repo-badge-repo-flow"), true);
  assert.match(elementOf(html, "skill-hub-repo-badge-repo-flow"), /Repo/i);
});

test("F21-T1-2: non-repo global skills do NOT render skill-hub-repo-badge-<name>", async () => {
  const hub = makeBaseHub({
    totalInstalled: 2,
    installedSkills: [
      {
        name: "tdd",
        origin: "global",
        pack: "core",
        packs: ["core"],
        source: "core",
        revision: null,
        freshness: "up_to_date",
        harnesses: [{ name: "Pi", healthy: true, available: true }],
        roles: ["lead", "peer"],
      },
      {
        name: "repo-flow",
        origin: "repo",
        repoSource: "claude",
        repoRelativePath: ".claude/skills/repo-flow",
        pack: "repo",
        packs: ["repo"],
        source: "Repo (.claude/skills/repo-flow)",
        revision: null,
        freshness: "local",
        harnesses: [],
        roles: ["peer"],
      },
    ],
  });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx");
  const html = await renderClientMarkup(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, defaultOpen: true }),
  );

  assert.equal(hasTestId(html, "skill-hub-repo-badge-repo-flow"), true);
  assert.equal(hasTestId(html, "skill-hub-repo-badge-tdd"), false);
});

test("F21-T1-3: repo-wins collision renders Repo provenance badge on the winning skill", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-collision"), { "README.md": "# hc\n" }, "init", {
    env: sandbox.env,
  });
  const globalTddDir = join(sandbox.homeDir, ".agents", "skills", "tdd");
  await mkdir(globalTddDir, { recursive: true });
  await writeFile(join(globalTddDir, "SKILL.md"), "---\nname: tdd\n---\n# global\n", "utf8");
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "tdd", source: "claude", content: "---\nname: tdd\n---\n# repo\n" }],
  });

  const skillHubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(skillHubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir, projectRoot: repo.root });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx");
  const html = await renderClientMarkup(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, projectRoot: repo.root, defaultOpen: true }),
  );

  assert.equal(hasTestId(html, "skill-hub-repo-badge-tdd"), true);
  assert.match(elementOf(html, "skill-hub-skill-tdd"), /Repo/i);
  const matches = html.match(/data-testid="skill-hub-skill-tdd"/g) ?? [];
  assert.equal(matches.length, 1, "Colliding repo skill must render once without duplicate cards");
});

test("F21-T1-4: Role <-> Skill Matrix tab surfaces repo skill on Peer while keeping Lead pinned", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-matrix"), { "README.md": "# hm\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, { skills: [{ name: "repo-audit", source: "codex" }] });

  const skillHubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(skillHubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir, projectRoot: repo.root });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx");
  const dom = await mountClientDom(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, projectRoot: repo.root, defaultOpen: true }),
    { t },
  );

  const matrixChip = [...dom.container.querySelectorAll("button")].find((b) =>
    (b.textContent ?? "").includes("Role ↔ Skill Matrix"),
  );
  assert.ok(matrixChip, "expected Role ↔ Skill Matrix chip");
  await dom.click(matrixChip);

  const leadSkill = hub.roleMatrix.find((r) => r.role === "lead")?.skills ?? [];
  const peerSkill = hub.roleMatrix.find((r) => r.role === "peer")?.skills ?? [];
  assert.deepEqual(leadSkill, ["codebase-design", "domain-modeling", "tdd"]);
  assert.ok(peerSkill.includes("repo-audit"));

  const text = dom.text();
  assert.match(text, /repo-audit/);
  assert.match(text, /codebase-design/);
  await dom.unmount();
});

test("F21-T1-5: SkillHubCard renders cleanly on Mobile (nativeWindow: true) and leaves <project-root> clean", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-clean"), { "README.md": "# clean\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, { skills: [{ name: "repo-flow", source: "claude" }] });
  const snapBefore = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const skillHubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(skillHubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir, projectRoot: repo.root });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx", { platformOs: "ios" });
  const dom = await mountClientDom(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, projectRoot: repo.root, defaultOpen: true }),
    { t, nativeWindow: true },
  );

  const badge = dom.byId("skill-hub-repo-badge-repo-flow");
  assert.ok(badge, "expected skill-hub-repo-badge-repo-flow under nativeWindow");
  assert.equal(badge.querySelectorAll("button").length, 0);
  await dom.unmount();
  await assertRepoClean(repo.root, snapBefore, { env: sandbox.env });
});

test("F21-T1-6: discovers & badges all 4 repo skill sources (.claude, .agents, .codex, .agents/skills.json)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-4src"), { "README.md": "# 4\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "s-claude", source: "claude" },
      { name: "s-agents", source: "agents" },
      { name: "s-codex", source: "codex" },
    ],
    skillsJson: {
      skills: [{ name: "s-json", path: "custom-skills/s-json" }],
    },
    files: {
      "custom-skills/s-json/SKILL.md": "---\nname: s-json\n---\n# s-json\n",
    },
  });

  const skillHubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(skillHubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir, projectRoot: repo.root });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx");
  const html = await renderClientMarkup(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, projectRoot: repo.root, defaultOpen: true }),
  );

  for (const name of ["s-claude", "s-agents", "s-codex", "s-json"]) {
    assert.equal(hasTestId(html, `skill-hub-repo-badge-${name}`), true, `Missing repo badge for ${name}`);
  }
});

// ===========================================================================
// Feature #22: Domain Glossary Update (CONTEXT.md)
// ===========================================================================

test("F22-T1-1: CONTEXT.md Helper MCP catalog reflects two-tier model", async () => {
  const contextMd = await readFile(join(repoRoot, "CONTEXT.md"), "utf8");
  const block = extractGlossaryBlock(contextMd, "**Pi harness home** & **Helper MCP catalog**:");

  assert.match(block, /project-settings\.json/);
  assert.match(block, /helperMcps/);
  assert.match(block, /repoMcpTrust/);
  assert.match(block, /Universal/i);
  assert.match(block, /Stack/i);
  assert.match(block, /opt-in|default(?:ed)?\s*off/i);
});

test("F22-T1-2: CONTEXT.md Helper MCP catalog documents Peer disposition least-privilege, SHA-256 Trust Gate & 4-provider enforcement", async () => {
  const contextMd = await readFile(join(repoRoot, "CONTEXT.md"), "utf8");
  const block = extractGlossaryBlock(contextMd, "**Pi harness home** & **Helper MCP catalog**:");

  assert.match(block, /READ_ONLY_HELPER_MCPS|read-only dispositions?/i);
  assert.match(block, /SHA-256/i);
  assert.match(block, /\.mcp\.json/);
  assert.match(block, /\.pi\/mcp\.json/);
  assert.match(block, /set_project_helper_mcp/);
  assert.match(block, /approve_repo_mcp/);
  assert.match(block, /Private vault/i);
  assert.match(block, /defaultProjectTrust.*never/i);
  assert.match(block, /--setting-sources/);
  assert.match(block, /--plugin-dir/);
  assert.match(block, /--strict-mcp-config/);
  assert.match(block, /config\.mcpServers/);
  assert.match(block, /\[\[skills\.config\]\]/);
  assert.match(block, /agy-pre-tool-hook\.mjs/);
  assert.match(block, /call_mcp_tool/);
});

test("F22-T1-3: CONTEXT.md Project skill pack reflects read-only repo skill discovery, Repo badge & repo-wins precedence", async () => {
  const contextMd = await readFile(join(repoRoot, "CONTEXT.md"), "utf8");
  const block = extractGlossaryBlock(contextMd, "**Companion plugin**, **Companion tool**, **Skill hub**, **Project skill pack**, & **Private vault**:");

  assert.match(block, /\.claude\/skills\//);
  assert.match(block, /\.agents\/skills\//);
  assert.match(block, /\.codex\/skills\//);
  assert.match(block, /\.agents\/skills\.json/);
  assert.match(block, /realpath(?:Sync)?/i);
  assert.match(block, /\bRepo\b/);
  assert.match(block, /repo-wins|overrid\w*.*global|precedence.*global/i);
  assert.match(block, /Lead.*pinned|pinned.*Lead/i);
});

test("F22-T1-4: CONTEXT.md Role-scoped MCP bridge reflects Project-filtered Available Peer Helper MCPs & setup actions", async () => {
  const contextMd = await readFile(join(repoRoot, "CONTEXT.md"), "utf8");
  const bridgeBlock = extractGlossaryBlock(contextMd, "**Role-scoped MCP bridge**,");
  const supBlock = extractGlossaryBlock(contextMd, "**Supervisor**:");

  assert.match(bridgeBlock, /Available Peer Helper MCPs/);
  assert.match(`${bridgeBlock}\n${supBlock}`, /set_project_helper_mcp/);
  assert.match(`${bridgeBlock}\n${supBlock}`, /approve_repo_mcp/);
});

test("F22-T1-5: CONTEXT.md retains valid _Avoid_: blocks and existing ADR 0069 glossary invariants", async () => {
  const contextMd = await readFile(join(repoRoot, "CONTEXT.md"), "utf8");
  const helperBlock = extractGlossaryBlock(contextMd, "**Pi harness home** & **Helper MCP catalog**:");
  const bridgeBlock = extractGlossaryBlock(contextMd, "**Role-scoped MCP bridge**,");
  const packBlock = extractGlossaryBlock(contextMd, "**Companion plugin**, **Companion tool**, **Skill hub**, **Project skill pack**, & **Private vault**:");

  for (const [name, block] of [
    ["Helper MCP catalog", helperBlock],
    ["Role-scoped MCP bridge", bridgeBlock],
    ["Project skill pack", packBlock],
  ]) {
    assert.match(block, /\n_Avoid_:\s*\S+/, `${name} must retain a non-empty _Avoid_: line`);
  }

  assert.match(contextMd, /### Retired terms/);
  for (const coreTerm of ["**Agent**", "**Owner**", "**Supervisor**", "**Lead**", "**Contract**", "**Verdict**", "**Claim**"]) {
    assert.ok(contextMd.includes(coreTerm), `Expected ${coreTerm} in CONTEXT.md`);
  }
});
