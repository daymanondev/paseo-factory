import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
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
  testTheme,
} from "./helpers.mjs";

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
  const vaultRunner = async (call) => {
    if (call.command === "gh") {
      throw new Error("no oauth token");
    }
    return Buffer.from("", "utf8");
  };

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

  return { factory: rootFactory, registry, daemon, handlers, stateChanges };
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
  const vaultRunner = async () => {
    throw new Error("no oauth token");
  };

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

function stripAvoidLine(block) {
  return block
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("_Avoid_:"))
    .join("\n");
}

// ===========================================================================
// Feature #13 Tier 2: supervisor_setup_factory Boundaries & Adversarial Inputs
// ===========================================================================

test("T2-13.1: invalid name & enabled on set_project_helper_mcp", async () => {
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const validateFactorySetupInput = requireExport(setupMod, "src/factory-setup.ts", "validateFactorySetupInput");

  for (const badName of ["", "   ", "bad\nname", "bad\x00", "a".repeat(129), "__proto__", "constructor", "../evil"]) {
    assert.throws(
      () =>
        validateFactorySetupInput(
          [{ kind: "set_project_helper_mcp", name: badName, enabled: true }],
          "Invalid name boundary test.",
        ),
      (err) =>
        err?.code === "invalid-setup-action" &&
        /actions\[0\]:/.test(err?.message ?? "") &&
        !/unknown or missing kind/i.test(err?.message ?? ""),
      `Expected field-level invalid-setup-action for badName=${JSON.stringify(badName)}`,
    );
  }

  for (const badEnabled of ["true", 1, undefined, null]) {
    assert.throws(
      () =>
        validateFactorySetupInput(
          [{ kind: "set_project_helper_mcp", name: "exa", enabled: badEnabled }],
          "Invalid enabled boundary test.",
        ),
      (err) =>
        err?.code === "invalid-setup-action" &&
        /actions\[0\]:/.test(err?.message ?? "") &&
        !/unknown or missing kind/i.test(err?.message ?? ""),
      `Expected field-level invalid-setup-action for badEnabled=${JSON.stringify(badEnabled)}`,
    );
  }
});

test("T2-13.2: invalid sha256 boundaries on approve_repo_mcp", async () => {
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const validateFactorySetupInput = requireExport(setupMod, "src/factory-setup.ts", "validateFactorySetupInput");

  for (const badSha of ["", "a".repeat(63), "a".repeat(65), "g".repeat(64), 12345, undefined]) {
    assert.throws(
      () =>
        validateFactorySetupInput(
          [{ kind: "approve_repo_mcp", name: "repo-db", sha256: badSha }],
          "Invalid sha256 boundary test.",
        ),
      (err) => err?.code === "invalid-setup-action",
      `Expected invalid-setup-action for sha256=${JSON.stringify(badSha)}`,
    );
  }

  assert.throws(
    () =>
      validateFactorySetupInput(
        [{ kind: "approve_repo_mcp", name: "__proto__", sha256: "0".repeat(64) }],
        "Unsafe prototype name test.",
      ),
    (err) => err?.code === "invalid-setup-action",
  );

  const ok = validateFactorySetupInput(
    [{ kind: "approve_repo_mcp", name: "repo-db", sha256: "0".repeat(64) }],
    "Valid 64-zero hex boundary.",
  );
  assert.equal(ok.actions[0].sha256, "0".repeat(64));
});

test("T2-13.3: unexpected defined keys (ALLOWED_KEYS_BY_KIND)", async () => {
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const validateFactorySetupInput = requireExport(setupMod, "src/factory-setup.ts", "validateFactorySetupInput");

  assert.throws(
    () =>
      validateFactorySetupInput(
        [{ kind: "set_project_helper_mcp", name: "exa", enabled: true, sha256: "a".repeat(64) }],
        "Unexpected sha256 on set_project_helper_mcp.",
      ),
    (err) => err?.code === "invalid-setup-action" && /unexpected field/i.test(err?.message ?? ""),
  );

  assert.throws(
    () =>
      validateFactorySetupInput(
        [{ kind: "approve_repo_mcp", name: "db", sha256: "a".repeat(64), enabled: true }],
        "Unexpected enabled on approve_repo_mcp.",
      ),
    (err) => err?.code === "invalid-setup-action" && /unexpected field/i.test(err?.message ?? ""),
  );
});

test("T2-13.4: duplicate target key conflict (setup-action-conflict)", async () => {
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const validateFactorySetupInput = requireExport(setupMod, "src/factory-setup.ts", "validateFactorySetupInput");

  assert.throws(
    () =>
      validateFactorySetupInput(
        [
          { kind: "set_project_helper_mcp", name: "exa", enabled: true },
          { kind: "set_project_helper_mcp", name: " exa ", enabled: false },
        ],
        "Duplicate project helper MCP target.",
      ),
    (err) => err?.code === "setup-action-conflict",
  );

  assert.throws(
    () =>
      validateFactorySetupInput(
        [
          { kind: "approve_repo_mcp", name: "db", sha256: "a".repeat(64) },
          { kind: "approve_repo_mcp", name: "db", sha256: "b".repeat(64) },
        ],
        "Duplicate approve_repo_mcp target.",
      ),
    (err) => err?.code === "setup-action-conflict",
  );
});

test("T2-13.5: bundle max actions (16 vs 17) & diagnostic secret scrubbing", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const validateFactorySetupInput = requireExport(setupMod, "src/factory-setup.ts", "validateFactorySetupInput");
  const writeSetupProposal = requireExport(setupMod, "src/factory-setup.ts", "writeSetupProposal");
  const readSetupProposal = requireExport(setupMod, "src/factory-setup.ts", "readSetupProposal");

  const sixteen = Array.from({ length: 16 }, (_, i) => ({
    kind: "set_project_helper_mcp",
    name: `srv-${i}`,
    enabled: true,
  }));
  const ok = validateFactorySetupInput(sixteen, "Exactly 16 actions.");
  assert.equal(ok.actions.length, 16);

  const seventeen = [...sixteen, { kind: "set_project_helper_mcp", name: "srv-16", enabled: true }];
  assert.throws(
    () => validateFactorySetupInput(seventeen, "17 actions exceeds cap."),
    (err) => err?.code === "invalid-setup-actions",
  );

  const sha = "a".repeat(64);
  const prop = validateFactorySetupInput(
    [{ kind: "approve_repo_mcp", name: "db", sha256: sha }],
    "Secret scrub proposal.",
  );
  const now = new Date().toISOString();
  writeSetupProposal(sandbox.stateDir, "scrub-proj-111111", {
    schemaVersion: 1,
    id: "prop-scrub",
    actionsHash: prop.actionsHash,
    projectSlug: "scrub-proj-111111",
    status: "failed",
    reason: prop.reason,
    actions: prop.canonicalActions,
    steps: [
      {
        index: 0,
        action: prop.canonicalActions[0],
        tier: 2,
        status: "failed",
        error: "Auth error with Bearer sk-secret1234567890abcd",
      },
    ],
    createdAt: now,
    updatedAt: now,
  });
  const loaded = readSetupProposal(sandbox.stateDir, "scrub-proj-111111");
  assert.equal(loaded.steps[0].error.includes("sk-secret1234567890abcd"), false);
  assert.match(loaded.steps[0].error, /\[REDACTED/);
});

// ===========================================================================
// Feature #14 Tier 2: Setup Execution & Inspection Guardrails
// ===========================================================================

test("T2-14.1: machine-disabled server guardrail on set_project_helper_mcp(enabled: true)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "guard-dis"), { "README.md": "# g\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      "notion-mcp-server": {
        transport: "stdio",
        sources: ["claude"],
        overrideEnabled: false,
      },
    },
    { stateDir: sandbox.stateDir },
  );

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const discoverHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "discoverHelperMcps");

  const { deps } = await makeSetupRunnerDeps(sandbox, t);
  const res = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    {
      actions: [{ kind: "set_project_helper_mcp", name: "notion-mcp-server", enabled: true }],
      reason: "Attempt to enable machine-disabled server.",
    },
  );

  assert.notEqual(res.code, "invalid-setup-action", "set_project_helper_mcp must be a recognized action kind");
  assert.notEqual(res.applied, true, "Machine-disabled server must NOT apply directly as Tier 1");
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).helperMcps, undefined);
  assert.equal(
    discoverHelperMcps({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir }).servers.find(
      (s) => s.name === "notion-mcp-server",
    )?.enabled,
    false,
  );
});

test("T2-14.2: unauthenticated (auth_expired & missing_env) server guardrail on set_project_helper_mcp(enabled: true)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "guard-auth"), { "README.md": "# ga\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      supabase: {
        url: "https://mcp.supabase.com/mcp",
        sources: ["pi"],
        overrideEnabled: true,
        oauthBundle: {
          serverUrl: "https://mcp.supabase.com/mcp",
          origin: "host",
          tokens: { accessToken: "expired", expiresAt: 1000 },
        },
      },
      "custom-stdio": {
        command: process.execPath,
        args: ["-e", "0"],
        env: { SECRET_KEY: "${UNSET_E2E_VAR_0080}" },
        sources: ["pi"],
        overrideEnabled: true,
      },
    },
    { stateDir: sandbox.stateDir },
  );

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  const { deps } = await makeSetupRunnerDeps(sandbox, t);

  const resAuth = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    {
      actions: [{ kind: "set_project_helper_mcp", name: "supabase", enabled: true }],
      reason: "Attempt to enable auth_expired supabase.",
    },
  );
  assert.notEqual(resAuth.code, "invalid-setup-action", "set_project_helper_mcp must be recognized");
  assert.notEqual(resAuth.applied, true, "auth_expired server must NOT execute as Tier 1");
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).helperMcps, undefined);

  const resEnv = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    {
      actions: [{ kind: "set_project_helper_mcp", name: "custom-stdio", enabled: true }],
      reason: "Attempt to enable missing_env custom-stdio.",
    },
  );
  assert.notEqual(resEnv.code, "invalid-setup-action", "set_project_helper_mcp must be recognized");
  assert.notEqual(resEnv.applied, true, "missing_env server must NOT execute as Tier 1");
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).helperMcps, undefined);
});

test("T2-14.3: unknown Helper MCP server refusal", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "guard-unk"), { "README.md": "# u\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const readSetupProposal = requireExport(setupMod, "src/factory-setup.ts", "readSetupProposal");

  const { deps } = await makeSetupRunnerDeps(sandbox, t);
  const res = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    {
      actions: [{ kind: "set_project_helper_mcp", name: "does-not-exist", enabled: true }],
      reason: "Attempt unknown server.",
    },
  );

  assert.equal(res.ok, false);
  assert.equal(res.code, "helper-mcp-unknown");
  assert.equal(existsSync(join(sandbox.stateDir, "projects", repo.slug, "project-settings.json")), false);
  assert.equal(readSetupProposal(sandbox.stateDir, repo.slug), undefined);
});

test("T2-14.4: approve_repo_mcp upfront SHA mismatch & unknown repo MCP refusal", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "guard-sha"), { "README.md": "# gs\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "0"] } },
  });

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const readSetupProposal = requireExport(setupMod, "src/factory-setup.ts", "readSetupProposal");

  const { deps } = await makeSetupRunnerDeps(sandbox, t);

  const wrongSha = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    {
      actions: [{ kind: "approve_repo_mcp", name: "repo-db", sha256: "f".repeat(64) }],
      reason: "Wrong sha256 test.",
    },
  );
  assert.equal(wrongSha.ok, false);
  assert.notEqual(wrongSha.code, "invalid-setup-action", "approve_repo_mcp must be recognized");
  assert.equal(readSetupProposal(sandbox.stateDir, repo.slug), undefined);

  const unknownSrv = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    {
      actions: [{ kind: "approve_repo_mcp", name: "ghost-mcp", sha256: "f".repeat(64) }],
      reason: "Unknown repo MCP test.",
    },
  );
  assert.equal(unknownSrv.ok, false);
  assert.notEqual(unknownSrv.code, "invalid-setup-action", "approve_repo_mcp must be recognized");
  assert.equal(readSetupProposal(sandbox.stateDir, repo.slug), undefined);
});

test("T2-14.5: approve_repo_mcp TOCTOU apply-time SHA drift fail-closed", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "toctou-sha"), { "README.md": "# toc\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "0"] } },
  });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const setupMod = await importRepoModule("src/factory-setup.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");

  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const readSetupProposal = requireExport(setupMod, "src/factory-setup.ts", "readSetupProposal");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  const shaA = discoverRepoMcps(repo.root).find((m) => m.name === "repo-db").sha256;
  const { deps } = await makeSetupRunnerDeps(sandbox, t);
  const { handlers } = await makeSurfaceContext(sandbox, t);

  const proposal = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    {
      actions: [{ kind: "approve_repo_mcp", name: "repo-db", sha256: shaA }],
      reason: "Propose repo-db before drift.",
    },
  );
  assert.equal(proposal.ok, true);
  assert.equal(proposal.proposalPending, true);

  // Mutate .mcp.json so live SHA drifts from shaA -> shaB before Owner approves.
  await writeFile(
    join(repo.root, ".mcp.json"),
    JSON.stringify({ mcpServers: { "repo-db": { command: process.execPath, args: ["-e", "1"] } } }, null, 2),
    "utf8",
  );

  const approveRes = await handlers.setupProposalApprove({
    projectRoot: repo.root,
    proposalId: proposal.proposalId,
    actionsHash: proposal.actionsHash,
  });
  assert.equal(approveRes.ok, false, "TOCTOU SHA drift must fail closed on approval");
  assert.equal(readSetupProposal(sandbox.stateDir, repo.slug)?.steps?.[0]?.status, "failed");
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).repoMcpTrust, undefined);
});

// ===========================================================================
// Feature #15 Tier 2: Vault project-settings Sync Adversarial & Edge Cases
// ===========================================================================

test("T2-15.1: crafted Vault repoMcpTrust injection defense", async (t) => {
  const m1 = await createE2ESandbox(t);
  const m2 = await createE2ESandbox(t);

  const repo1 = await initGitRepo(join(m1.workspaceDir, "inject-app"), { "README.md": "# i\n" }, "init", {
    env: m1.env,
  });
  const repo2 = await initGitRepo(join(m2.workspaceDir, "inject-app"), { "README.md": "# i\n" }, "init", {
    env: m2.env,
  });
  await registerProjectInState(m1.stateDir, { workspace: repo1.root });
  await registerProjectInState(m2.stateDir, { workspace: repo2.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const materializeConfigsFromRuntime = requireExport(
    vaultMatMod,
    "src/vault-materialization.ts",
    "materializeConfigsFromRuntime",
  );

  const runtimeRoot = join(m2.paseoHome, "vault-runtime");
  await mkdir(join(runtimeRoot, "config", "apps", "inject-app"), { recursive: true });
  await writeFile(
    join(runtimeRoot, "vault.manifest.json"),
    JSON.stringify({ "inject-app": { repoBasename: "inject-app" } }, null, 2),
    "utf8",
  );
  await writeFile(
    join(runtimeRoot, "config", "apps", "inject-app", "project-settings.json"),
    JSON.stringify({
      skillPacks: ["expo"],
      helperMcps: ["exa"],
      repoMcpTrust: {
        evil: { sha256: "a".repeat(64), approvedAt: "2026-12-02T00:00:00Z", sourceFile: ".mcp.json" },
      },
    }),
    "utf8",
  );

  materializeConfigsFromRuntime(m2.paseoHome, true, { userHome: m2.homeDir });
  const m2Settings = readProjectSettings(m2.stateDir, repo2.slug);
  assert.deepEqual(m2Settings.skillPacks, ["expo"]);
  assert.deepEqual(m2Settings.helperMcps, ["exa"]);
  assert.equal(m2Settings.repoMcpTrust, undefined, "Crafted repoMcpTrust from Vault must NEVER be imported");
});

test("T2-15.2: host-local openDesignLink, release, storeRelease, and local repoMcpTrust preservation", async (t) => {
  const m2 = await createE2ESandbox(t);
  const repo2 = await initGitRepo(join(m2.workspaceDir, "preserve-app"), { "README.md": "# p\n" }, "init", {
    env: m2.env,
  });
  await registerProjectInState(m2.stateDir, { workspace: repo2.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const writeProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "writeProjectSettings");
  const materializeConfigsFromRuntime = requireExport(
    vaultMatMod,
    "src/vault-materialization.ts",
    "materializeConfigsFromRuntime",
  );

  const localLink = {
    projectId: "od-local",
    projectName: "LocalOD",
    digest: "d".repeat(64),
    syncedAt: "2026-12-02T00:00:00.000Z",
    sourceUpdatedAt: "2026-12-02T00:00:00.000Z",
    files: ["design-manifest.json"],
  };
  const localRelease = { mode: "auto", branch: "main", updatedAt: "2026-12-02T00:00:00.000Z" };
  const localStoreRelease = { mode: "on-request", updatedAt: "2026-12-02T00:00:00.000Z" };
  const localTrust = {
    "local-srv": { sha256: "e".repeat(64), approvedAt: "2026-12-02T00:00:00.000Z", sourceFile: ".mcp.json" },
  };

  writeProjectSettings(m2.stateDir, repo2.slug, {
    schemaVersion: 1,
    revision: 3,
    skillPacks: ["expo"],
    helperMcps: ["exa"],
    repoMcpTrust: localTrust,
    openDesignLink: localLink,
    release: localRelease,
    storeRelease: localStoreRelease,
  });

  const runtimeRoot = join(m2.paseoHome, "vault-runtime");
  await mkdir(join(runtimeRoot, "config", "apps", "preserve-app"), { recursive: true });
  await writeFile(
    join(runtimeRoot, "vault.manifest.json"),
    JSON.stringify({ "preserve-app": { repoBasename: "preserve-app" } }, null, 2),
    "utf8",
  );
  await writeFile(
    join(runtimeRoot, "config", "apps", "preserve-app", "project-settings.json"),
    JSON.stringify({ skillPacks: ["firebase"], helperMcps: ["exa", "firebase"] }),
    "utf8",
  );

  materializeConfigsFromRuntime(m2.paseoHome, true, { userHome: m2.homeDir });
  const after = readProjectSettings(m2.stateDir, repo2.slug);
  assert.deepEqual(after.skillPacks, ["firebase"]);
  assert.deepEqual(after.helperMcps, ["exa", "firebase"]);
  assert.deepEqual(after.openDesignLink, localLink);
  assert.deepEqual(after.release, localRelease);
  assert.deepEqual(after.storeRelease, localStoreRelease);
  assert.deepEqual(after.repoMcpTrust, localTrust);
});

test("T2-15.3: explicit empty helperMcps: [] round-trip fidelity", async (t) => {
  const m1 = await createE2ESandbox(t);
  const m2 = await createE2ESandbox(t);

  const repo1 = await initGitRepo(join(m1.workspaceDir, "empty-app"), { "README.md": "# e\n" }, "init", {
    env: m1.env,
  });
  const repo2 = await initGitRepo(join(m2.workspaceDir, "empty-app"), { "README.md": "# e\n" }, "init", {
    env: m2.env,
  });
  await registerProjectInState(m1.stateDir, { workspace: repo1.root });
  await registerProjectInState(m2.stateDir, { workspace: repo2.root });
  await seedUserHelperMcps(
    m2.homeDir,
    { exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true } },
    { stateDir: m2.stateDir },
  );

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");

  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const resolveProjectHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");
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

  setProjectHelperMcps(m1.stateDir, repo1.slug, []);
  collectLocalStateIntoRuntime(m1.paseoHome, { userHome: m1.homeDir });

  const { cp } = await import("node:fs/promises");
  await cp(join(m1.paseoHome, "vault-runtime"), join(m2.paseoHome, "vault-runtime"), { recursive: true });
  materializeConfigsFromRuntime(m2.paseoHome, false, { userHome: m2.homeDir });

  const m2Settings = readProjectSettings(m2.stateDir, repo2.slug);
  assert.deepEqual(m2Settings.helperMcps, [], "Explicit empty [] must hydrate as [] rather than undefined");
  const resolved = resolveProjectHelperMcps({
    stateDir: m2.stateDir,
    userHome: m2.homeDir,
    projectSlug: repo2.slug,
    projectRoot: repo2.root,
  });
  assert.equal(
    resolved.filter((s) => s.enabled).length,
    0,
    "Explicit empty helperMcps [] must suppress Universal auto-detect",
  );
});

test("T2-15.4: malformed/corrupted Vault project-settings.json resilience", async (t) => {
  const m2 = await createE2ESandbox(t);
  const repo2 = await initGitRepo(join(m2.workspaceDir, "corrupt-app"), { "README.md": "# c\n" }, "init", {
    env: m2.env,
  });
  await registerProjectInState(m2.stateDir, { workspace: repo2.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const materializeConfigsFromRuntime = requireExport(
    vaultMatMod,
    "src/vault-materialization.ts",
    "materializeConfigsFromRuntime",
  );

  setProjectHelperMcps(m2.stateDir, repo2.slug, ["exa"]);

  const runtimeRoot = join(m2.paseoHome, "vault-runtime");
  await mkdir(join(runtimeRoot, "config", "apps", "corrupt-app"), { recursive: true });
  await writeFile(
    join(runtimeRoot, "vault.manifest.json"),
    JSON.stringify({ "corrupt-app": { repoBasename: "corrupt-app" } }, null, 2),
    "utf8",
  );

  const settingsFile = join(runtimeRoot, "config", "apps", "corrupt-app", "project-settings.json");
  for (const badPayload of [
    "{broken",
    "[]",
    JSON.stringify({ helperMcps: [123] }),
    JSON.stringify({ helperMcps: ["bad\nname"] }),
  ]) {
    await writeFile(settingsFile, badPayload, "utf8");
    materializeConfigsFromRuntime(m2.paseoHome, true, { userHome: m2.homeDir });
    assert.deepEqual(readProjectSettings(m2.stateDir, repo2.slug).helperMcps, ["exa"]);
  }
});

test("T2-15.5: unmatched canonical app key (projectSlug === null) skipped cleanly", async (t) => {
  const m2 = await createE2ESandbox(t);
  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");
  const materializeConfigsFromRuntime = requireExport(
    vaultMatMod,
    "src/vault-materialization.ts",
    "materializeConfigsFromRuntime",
  );

  const runtimeRoot = join(m2.paseoHome, "vault-runtime");
  await mkdir(join(runtimeRoot, "config", "apps", "uncloned-repo"), { recursive: true });
  await writeFile(
    join(runtimeRoot, "vault.manifest.json"),
    JSON.stringify({ "uncloned-repo": { repoBasename: "uncloned-repo" } }, null, 2),
    "utf8",
  );
  await writeFile(
    join(runtimeRoot, "config", "apps", "uncloned-repo", "project-settings.json"),
    JSON.stringify({ skillPacks: ["expo"], helperMcps: ["exa"] }),
    "utf8",
  );

  materializeConfigsFromRuntime(m2.paseoHome, true, { userHome: m2.homeDir });
  assert.equal(existsSync(join(m2.stateDir, "projects", "uncloned-repo")), false);
});

// ===========================================================================
// Feature #16 Tier 2: Additive FactoryView Projection Boundaries
// ===========================================================================

test("T2-16.1: secret scrubbing in snapshot view (projectHelperMcps + repoSkills)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "view-scrub"), { "README.md": "# vs\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: {
        url: "https://mcp.exa.ai/mcp?ApiKey=SECRET_Q_0080",
        staticBearerToken: "SECRET_B_0080",
        overrideEnabled: true,
      },
      "custom-stdio": {
        command: process.execPath,
        args: ["-e", "0", "--secret=SECRET_STDIO_ARG_0080"],
        env: { API_SECRET: "SECRET_STDIO_ENV_0080" },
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
        env: { DB_PASS: "SECRET_REPO_DB_0080" },
        headers: { Authorization: "Bearer SECRET_REPO_HDR_0080" },
      },
    },
  });

  const { handlers } = await makeSurfaceContext(sandbox, t);
  const res = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(res.ok, true);

  const raw = JSON.stringify(res.view);
  for (const secret of [
    "SECRET_Q_0080",
    "SECRET_B_0080",
    "SECRET_STDIO_ARG_0080",
    "SECRET_STDIO_ENV_0080",
    "SECRET_REPO_DB_0080",
    "SECRET_REPO_HDR_0080",
  ]) {
    assert.equal(raw.includes(secret), false, `snapshot view leaked secret: ${secret}`);
  }
});

test("T2-16.2: explicit empty override helperMcps: [] projection", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "view-empty-override"),
    { "package.json": JSON.stringify({ dependencies: { expo: "^52.0.0", "@supabase/supabase-js": "^2.0.0" } }) },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      "expo-mcp": { transport: "stdio", overrideEnabled: true },
      supabase: { transport: "stdio", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  setProjectHelperMcps(sandbox.stateDir, repo.slug, []);

  const { handlers } = await makeSurfaceContext(sandbox, t);
  const res = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(res.ok, true);
  assert.equal(res.view.projectHelperMcpsExplicit, true);
  for (const entry of (res.view.projectHelperMcps ?? []).filter((m) => m.origin !== "repo")) {
    assert.equal(entry.enabled, false, `Expected ${entry.name} disabled under explicit [] override`);
  }
});

test("T2-16.3: unscoped snapshot({}) & non-git directory snapshot({ projectRoot: plainDir })", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repoA = await initGitRepo(
    join(sandbox.workspaceDir, "proj-scoped"),
    { "package.json": JSON.stringify({ dependencies: { expo: "^52.0.0" } }) },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repoA.root });
  await seedRepoCapabilities(repoA.root, { skills: [{ name: "scoped-skill", source: "claude" }] });

  const plainDir = join(sandbox.workspaceDir, "not-a-git-repo");
  await mkdir(plainDir, { recursive: true });

  const viewMod = await importRepoModule("plugin/shared/view.ts");
  const FactoryViewSchema = requireExport(viewMod, "plugin/shared/view.ts", "FactoryViewSchema");

  const { handlers } = await makeSurfaceContext(sandbox, t);
  for (const input of [{}, { projectRoot: plainDir }]) {
    const res = await handlers.snapshot(input);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.view.version, 5);
    assert.equal(res.view.project, null);
    assert.equal(FactoryViewSchema.safeParse(res.view).success, true);
    assert.equal((res.view.repoSkills ?? []).some((s) => s.name === "scoped-skill"), false);
    assert.equal((res.view.projectHelperMcps ?? []).length, 0);
  }
});

test("T2-16.4: deleted missingRoot Project & malformed .mcp.json / project-settings.json resilience", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const viewMod = await importRepoModule("plugin/shared/view.ts");
  const FactoryViewSchema = requireExport(viewMod, "plugin/shared/view.ts", "FactoryViewSchema");

  const repoMissing = await initGitRepo(join(sandbox.workspaceDir, "will-delete"), { "README.md": "# del\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repoMissing.root });
  await rm(repoMissing.root, { recursive: true, force: true });

  const repoMalformed = await initGitRepo(join(sandbox.workspaceDir, "malformed"), { "README.md": "# mal\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repoMalformed.root });
  await writeFile(join(repoMalformed.root, ".mcp.json"), "{broken json", "utf8");
  await mkdir(join(sandbox.stateDir, "projects", repoMalformed.slug), { recursive: true });
  await writeFile(
    join(sandbox.stateDir, "projects", repoMalformed.slug, "project-settings.json"),
    "{broken settings",
    "utf8",
  );

  const { handlers } = await makeSurfaceContext(sandbox, t);

  const resMissing = await handlers.snapshot({ projectRoot: repoMissing.root });
  assert.equal(resMissing.ok, true);
  assert.equal(FactoryViewSchema.safeParse(resMissing.view).success, true);

  const resMalformed = await handlers.snapshot({ projectRoot: repoMalformed.root });
  assert.equal(resMalformed.ok, true);
  assert.equal(FactoryViewSchema.safeParse(resMalformed.view).success, true);
});

test("T2-16.5: symlink escape repo skill excluded from view.repoSkills & skillHub", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "sym-view"), { "README.md": "# sym\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "good", source: "claude" }],
    symlinks: [{ linkPath: ".claude/skills/escape/SKILL.md", targetPath: "/etc/passwd" }],
  });
  const snapBefore = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const { handlers } = await makeSurfaceContext(sandbox, t);
  const res = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(res.ok, true);

  assert.ok((res.view.repoSkills ?? []).some((s) => s.name === "good"));
  assert.equal((res.view.repoSkills ?? []).some((s) => s.name === "escape"), false);
  assert.equal((res.view.skillHub?.installedSkills ?? []).some((s) => s.name === "escape"), false);
  await assertRepoClean(repo.root, snapBefore, { env: sandbox.env });
});

// ===========================================================================
// Feature #17 Tier 2: Surface RPC Adversarial & Invariant Tests
// ===========================================================================

test("T2-17.1: helperMcpsApproveRepo refuses on SHA-256 mismatch (drift / stale digest)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "rpc-drift"), { "README.md": "# rd\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "my-db": { command: process.execPath, args: ["-e", "0"] } },
  });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  const sha1 = discoverRepoMcps(repo.root).find((m) => m.name === "my-db").sha256;
  const { handlers } = await makeSurfaceContext(sandbox, t);

  const wrongRes = await handlers.helperMcpsApproveRepo({
    projectRoot: repo.root,
    name: "my-db",
    sha256: "f".repeat(64),
  });
  assert.equal(wrongRes.ok, false);
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).repoMcpTrust, undefined);

  // Edit .mcp.json and try approving with stale sha1.
  await writeFile(
    join(repo.root, ".mcp.json"),
    JSON.stringify({ mcpServers: { "my-db": { command: process.execPath, args: ["-e", "1"] } } }, null, 2),
    "utf8",
  );
  const snapAfterEdit = await snapshotRepoTree(repo.root, { env: sandbox.env });
  const staleRes = await handlers.helperMcpsApproveRepo({
    projectRoot: repo.root,
    name: "my-db",
    sha256: sha1,
  });
  assert.equal(staleRes.ok, false);
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).repoMcpTrust, undefined);
  await assertRepoClean(repo.root, snapAfterEdit, { env: sandbox.env });
});

test("T2-17.2: helperMcpsApproveRepo refuses missing server, malformed .mcp.json, and escaping symlink", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "rpc-bad-mcp"), { "README.md": "# bm\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  const { handlers } = await makeSurfaceContext(sandbox, t);
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  const missing = await handlers.helperMcpsApproveRepo({
    projectRoot: repo.root,
    name: "nonexistent",
    sha256: "a".repeat(64),
  });
  assert.equal(missing.ok, false);

  await writeFile(join(repo.root, ".mcp.json"), "{bad", "utf8");
  const malformed = await handlers.helperMcpsApproveRepo({
    projectRoot: repo.root,
    name: "my-db",
    sha256: "a".repeat(64),
  });
  assert.equal(malformed.ok, false);

  await rm(join(repo.root, ".mcp.json"), { force: true });
  const outsideFile = join(sandbox.rootDir, "outside-mcp.json");
  await writeFile(
    outsideFile,
    JSON.stringify({ mcpServers: { "evil-db": { command: process.execPath, args: ["-e", "0"] } } }),
    "utf8",
  );
  await symlink(outsideFile, join(repo.root, ".mcp.json"));
  const escaping = await handlers.helperMcpsApproveRepo({
    projectRoot: repo.root,
    name: "evil-db",
    sha256: "a".repeat(64),
  });
  assert.equal(escaping.ok, false);
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).repoMcpTrust, undefined);
});

test("T2-17.3: invalid projectRoot & unsafe name boundary inputs across all 3 RPCs", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "rpc-bounds"), { "README.md": "# rb\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  const plainDir = join(sandbox.workspaceDir, "non-git-dir");
  await mkdir(plainDir, { recursive: true });

  const rpcMod = await importRepoModule("plugin/shared/rpc.ts");
  const helperMcpsSetProject = requireExport(rpcMod, "plugin/shared/rpc.ts", "helperMcpsSetProject");
  const { handlers } = await makeSurfaceContext(sandbox, t);

  assert.equal(helperMcpsSetProject.input.safeParse({ projectRoot: repo.root, name: "", enabled: true }).success, false);
  assert.equal(
    helperMcpsSetProject.input.safeParse({ projectRoot: repo.root, name: "exa", enabled: "yes" }).success,
    false,
  );

  const rUnk1 = await handlers.helperMcpsSetProject({ projectRoot: plainDir, name: "exa", enabled: true });
  const rUnk2 = await handlers.helperMcpsResetProject({ projectRoot: plainDir });
  const rUnk3 = await handlers.helperMcpsApproveRepo({ projectRoot: plainDir, name: "db", sha256: "a".repeat(64) });
  assert.equal(rUnk1.ok, false);
  assert.equal(rUnk1.code, "unknown-project");
  assert.equal(rUnk2.ok, false);
  assert.equal(rUnk2.code, "unknown-project");
  assert.equal(rUnk3.ok, false);
  assert.equal(rUnk3.code, "unknown-project");

  for (const badName of ["../evil", "__proto__", "bad\nname", "a".repeat(129)]) {
    const bad = await handlers.helperMcpsSetProject({ projectRoot: repo.root, name: badName, enabled: true });
    assert.equal(bad.ok, false, `Expected refusal for unsafe name ${JSON.stringify(badName)}`);
  }
});

test("T2-17.4: live Peer & seat non-disruption invariant", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "rpc-nondisrupt"), { "README.md": "# nd\n" }, "init", {
    env: sandbox.env,
  });
  await seedUserHelperMcps(
    sandbox.homeDir,
    { exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true } },
    { stateDir: sandbox.stateDir },
  );
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "my-db": { command: process.execPath, args: ["-e", "0"] } },
  });

  const daemon = createFourProviderMockDaemon({
    agents: [
      { id: "sup-live", labels: { seat: "supervisor", project: repo.slug }, cwd: repo.root, status: "idle" },
      { id: "lead-live", labels: { seat: "lead", project: repo.slug }, cwd: repo.root, status: "idle" },
      { id: "peer-live", labels: { seat: "agent", project: repo.slug, task: "T-01" }, cwd: repo.root, status: "working" },
    ],
  });
  await registerProjectInState(sandbox.stateDir, {
    workspace: repo.root,
    supervisor: "sup-live",
    lead: "lead-live",
  });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const sha = discoverRepoMcps(repo.root).find((m) => m.name === "my-db").sha256;

  const { handlers } = await makeSurfaceContext(sandbox, t, { daemon });
  await handlers.helperMcpsSetProject({ projectRoot: repo.root, name: "exa", enabled: false });
  await handlers.helperMcpsApproveRepo({ projectRoot: repo.root, name: "my-db", sha256: sha });
  await handlers.helperMcpsResetProject({ projectRoot: repo.root });

  assert.equal(daemon.state.archivedAgents.length, 0, "Helper MCP mutations must NEVER archive live seats or Peers");
});

test("T2-17.5: preserving other Project settings & auto-detect base when toggling a single server off", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "rpc-preserve"),
    { "package.json": JSON.stringify({ dependencies: { expo: "^52.0.0", "@supabase/supabase-js": "^2.0.0" } }) },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      "expo-mcp": { transport: "stdio", overrideEnabled: true },
      supabase: { transport: "stdio", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const writeProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "writeProjectSettings");

  const link = {
    projectId: "od-1",
    projectName: "OD",
    digest: "d".repeat(64),
    syncedAt: "2026-12-02T00:00:00.000Z",
    sourceUpdatedAt: "2026-12-02T00:00:00.000Z",
    files: ["design-manifest.json"],
  };
  const release = { mode: "on-request", branch: "main", updatedAt: "2026-12-02T00:00:00.000Z" };
  writeProjectSettings(sandbox.stateDir, repo.slug, {
    schemaVersion: 1,
    revision: 1,
    openDesignLink: link,
    release,
  });

  const { handlers } = await makeSurfaceContext(sandbox, t);
  const res = await handlers.helperMcpsSetProject({
    projectRoot: repo.root,
    name: "supabase",
    enabled: false,
  });
  assert.equal(res.ok, true, res.error);

  const after = readProjectSettings(sandbox.stateDir, repo.slug);
  assert.equal(after.helperMcps?.includes("supabase"), false);
  assert.ok(after.helperMcps?.includes("exa"));
  assert.ok(after.helperMcps?.includes("expo-mcp"));
  assert.deepEqual(after.openDesignLink, link);
  assert.deepEqual(after.release, release);
});

// ===========================================================================
// Feature #18 Tier 2: ProjectHelperMcps Read UI Boundaries
// ===========================================================================

test("F18-T2-1: empty projectHelperMcps: [] (explicit empty override) vs undefined renders safely", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");

  const htmlEmpty = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcps: [],
      projectHelperMcpsExplicit: true,
    }),
  );
  assert.equal(hasTestId(htmlEmpty, "project-helper-mcps-card"), true);
  assert.match(elementOf(htmlEmpty, "project-helper-mcps-explicit-badge"), /Explicit/i);
  assert.doesNotMatch(htmlEmpty, /data-testid="project-helper-mcp-row-/);

  const htmlUndef = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcps: undefined,
      projectHelperMcpsExplicit: false,
    }),
  );
  assert.equal(hasTestId(htmlUndef, "project-helper-mcps-card"), true);
});

test("F18-T2-2: secret-bearing fields absent / never leaked in rendered HTML", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const html = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        {
          name: "supabase",
          transport: "http",
          origin: "stack",
          enabled: false,
          machineEnabled: true,
          status: "missing_env",
          statusDetail: "Missing SUPABASE_ACCESS_TOKEN",
          trustState: "n/a",
          readOnlySafe: false,
        },
        {
          name: "repo-db",
          transport: "stdio",
          origin: "repo",
          enabled: false,
          machineEnabled: false,
          status: "approval_required",
          trustState: "approval_required",
          repoSha256: "b".repeat(64),
          sourceFile: ".mcp.json",
          readOnlySafe: false,
        },
      ],
      projectHelperMcpsExplicit: false,
    }),
  );

  assert.equal(hasTestId(html, "project-helper-mcps-card"), true);
  for (const secretPattern of [/Bearer\s+/i, /\bsk-/, /\bghp_/, /\beyJ/]) {
    assert.doesNotMatch(html, secretPattern);
  }
});

test("F18-T2-3: special characters in server name (my.repo_mcp-v2) & long statusDetail", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const longDetail = "D".repeat(200);
  const html = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        {
          name: "my.repo_mcp-v2",
          transport: "stdio",
          origin: "repo",
          enabled: false,
          machineEnabled: false,
          status: "approval_required",
          statusDetail: longDetail,
          trustState: "approval_required",
          repoSha256: "c".repeat(64),
          sourceFile: ".mcp.json",
          readOnlySafe: false,
        },
      ],
      projectHelperMcpsExplicit: false,
    }),
  );

  assert.equal(hasTestId(html, "project-helper-mcp-row-my.repo_mcp-v2"), true);
  assert.ok(elementOf(html, "project-helper-mcp-origin-my.repo_mcp-v2"));
  assert.ok(elementOf(html, "project-helper-mcp-status-my.repo_mcp-v2"));
});

test("F18-T2-4: narrow (width: 320) vs wide (width: 1280) layout parity on Desktop & Mobile", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const mcps = [
    { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
  ];

  for (const [mobile, width] of [
    [true, 320],
    [false, 320],
    [false, 1280],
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
    assert.equal(hasTestId(html, "project-helper-mcps-card"), true);
    if (mobile) {
      assertZeroButtons(elementOf(html, "project-helper-mcps-card"));
    }
  }
});

test("F18-T2-5: unlinked openDesign: null still renders ProjectHelperMcps card", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const html = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture({ openDesign: null }),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      skillPacks: makeBaseHub().projectPacks,
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
      ],
      projectHelperMcpsExplicit: false,
    }),
  );

  assert.equal(hasTestId(html, "factory-skill-packs"), true);
  assert.equal(hasTestId(html, "project-helper-mcps-card"), true);
});

test("F18-T2-6: edge values (approval_required missing repoSha256) degrade safely inside ProjectPanel", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const html = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
        { name: "partial-repo", transport: "stdio", origin: "repo", enabled: false, machineEnabled: false, status: "approval_required", trustState: "approval_required", readOnlySafe: false },
      ],
      projectHelperMcpsExplicit: false,
    }),
  );

  assert.equal(hasTestId(html, "factory-skill-packs"), true);
  assert.equal(hasTestId(html, "project-helper-mcps-card"), true);
  assert.equal(hasTestId(html, "project-helper-mcp-row-partial-repo"), true);
});

// ===========================================================================
// Feature #19 Tier 2: Shell RPC Action Boundaries & Races
// ===========================================================================

test("F19-T2-1: unregistered / project === null scope prevents factory.helper_mcps.* RPC dispatch", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  const view = makeBaseSnapshotView({
    project: null,
    panel: makePanelFixture({ isProject: false }),
    projectHelperMcps: [],
  });

  const dom = await mountClientDom(
    createElement(FactoryShell, {
      theme: testTheme,
      layout: { compact: false, platform: "web" },
      dir: "/unregistered",
      surface: "panel",
    }),
    {
      t,
      rpc: async (name) => {
        if (name === "factory.snapshot") return { ok: true, view };
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        if (name === "factory.onboarding.status") {
          return { ok: true, run: null };
        }
        if (name === "factory.onboarding.inspect") {
          return { ok: false, code: "not-a-git-repo", error: "Not a git repo" };
        }
        return { ok: true };
      },
    },
  );

  assert.equal(dom.byId("project-helper-mcps-card"), null);
  assert.equal(dom.calls.filter((c) => c.name.startsWith("factory.helper_mcps.")).length, 0);
  await dom.unmount();
});

test("F19-T2-2: rejected Promise during setProjectHelperMcp surfaces toast.error, clears busy & refreshes snapshot", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  let snapCount = 0;
  const view = makeBaseSnapshotView({
    projectHelperMcpsExplicit: false,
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
        if (name === "factory.snapshot") {
          snapCount += 1;
          return { ok: true, view };
        }
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        if (name === "factory.helper_mcps.set_project") {
          throw new Error("Daemon socket closed");
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  const before = snapCount;
  await dom.click("project-helper-mcp-toggle-exa");

  assert.ok(dom.errors.some((msg) => /Daemon socket closed/.test(msg)), "expected Daemon socket closed error toast");
  assert.equal(dom.byId("project-helper-mcp-toggle-exa")?.disabled, false);
  assert.ok(snapCount > before, "snapshot must still refresh in finally after rejected RPC");
  await dom.unmount();
});

test("F19-T2-3: same-tick double-click / concurrent clicks while approveRepoHelperMcp is in flight", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  const sha = "a".repeat(64);
  let resolveApprove;
  const approvePromise = new Promise((r) => {
    resolveApprove = r;
  });

  const view = makeBaseSnapshotView({
    projectHelperMcpsExplicit: false,
    projectHelperMcps: [
      { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
      { name: "local-db", transport: "stdio", origin: "repo", enabled: false, machineEnabled: false, status: "approval_required", trustState: "approval_required", repoSha256: sha, sourceFile: ".mcp.json", readOnlySafe: false },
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
          return await approvePromise;
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  await dom.act(async () => {
    dom.byId("project-helper-mcp-approve-local-db").click();
  });

  assert.equal(dom.byId("project-helper-mcp-approve-local-db")?.disabled, true);
  assert.equal(dom.byId("project-helper-mcp-toggle-exa")?.disabled, true);

  await dom.act(async () => {
    dom.byId("project-helper-mcp-approve-local-db").click();
    dom.byId("project-helper-mcp-toggle-exa").click();
  });

  assert.equal(dom.calls.filter((c) => c.name === "factory.helper_mcps.approve_repo").length, 1);
  assert.equal(dom.calls.filter((c) => c.name === "factory.helper_mcps.set_project").length, 0);

  await dom.act(async () => {
    resolveApprove({ ok: true, summary: "Approved local-db" });
    await new Promise((r) => setTimeout(r, 20));
  });

  assert.equal(dom.byId("project-helper-mcp-toggle-exa")?.disabled, false);
  await dom.unmount();
});

test("F19-T2-4: overlapping setProjectHelperMcp and resetProjectHelperMcps preserves busyCountRef accuracy", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  let resolveSet;
  let resolveReset;
  const setPromise = new Promise((r) => {
    resolveSet = r;
  });
  const resetPromise = new Promise((r) => {
    resolveReset = r;
  });

  const view = makeBaseSnapshotView({
    projectHelperMcpsExplicit: true,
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
        if (name === "factory.snapshot") return { ok: true, view };
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        if (name === "factory.helper_mcps.set_project") return await setPromise;
        if (name === "factory.helper_mcps.reset_project") return await resetPromise;
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  const toggleBtn = dom.byId("project-helper-mcp-toggle-exa");
  const resetBtn = dom.byId("project-helper-mcps-reset-btn");
  assert.ok(toggleBtn && resetBtn);

  // Trigger both before React re-renders disabled state on the same tick.
  await dom.act(async () => {
    toggleBtn.click();
    resetBtn.click();
  });
  assert.equal(dom.byId("project-helper-mcp-toggle-exa")?.disabled, true);

  await dom.act(async () => {
    resolveSet({ ok: true, summary: "Updated" });
    await new Promise((r) => setTimeout(r, 15));
  });
  // Still busy because resetPromise has not resolved yet (if both fired) OR already resolved if gated.
  const callsReset = dom.calls.filter((c) => c.name === "factory.helper_mcps.reset_project").length;
  if (callsReset > 0) {
    assert.equal(dom.byId("project-helper-mcp-toggle-exa")?.disabled, true, "busy must stay true until reset settles");
  }
  await dom.act(async () => {
    resolveReset({ ok: true, summary: "Reset" });
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.equal(dom.byId("project-helper-mcp-toggle-exa")?.disabled, false);
  await dom.unmount();
});

test("F19-T2-5: Mobile FactoryShell (ios & android) under nativeWindow: true renders zero buttons & zero mutation RPCs", async (t) => {
  for (const platform of ["ios", "android"]) {
    const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: platform });
    const view = makeBaseSnapshotView({
      projectHelperMcpsExplicit: true,
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
        { name: "local-db", transport: "stdio", origin: "repo", enabled: false, machineEnabled: false, status: "approval_required", trustState: "approval_required", repoSha256: "a".repeat(64), sourceFile: ".mcp.json", readOnlySafe: false },
      ],
    });

    const dom = await mountClientDom(
      createElement(FactoryShell, {
        theme: testTheme,
        layout: { compact: true, platform },
        dir: "/project",
        surface: "panel",
      }),
      {
        t,
        nativeWindow: true,
        rpc: async (name) => {
          if (name === "factory.snapshot") return { ok: true, view };
          if (name === "factory.self.update.status") {
            return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
          }
          return { ok: true };
        },
      },
    );

    await dom.click("factory-tab-project");
    const card = dom.byId("project-helper-mcps-card");
    assert.ok(card, `expected project-helper-mcps-card on ${platform}`);
    assert.equal(card.querySelectorAll("button").length, 0);
    assert.equal(dom.calls.some((c) => c.name.startsWith("factory.helper_mcps.")), false);
    await dom.unmount();
  }
});

test("F19-T2-6: empty/omitted summary on { ok: true } does not emit blank success toast", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  let snapCount = 0;
  const view = makeBaseSnapshotView({
    projectHelperMcpsExplicit: true,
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
        if (name === "factory.snapshot") {
          snapCount += 1;
          return { ok: true, view };
        }
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        if (name === "factory.helper_mcps.reset_project") {
          return { ok: true, summary: "" };
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  const before = snapCount;
  await dom.click("project-helper-mcps-reset-btn");

  assert.equal(dom.toasts.filter((item) => !item.error).length, 0);
  assert.equal(dom.errors.length, 0);
  assert.ok(snapCount > before);
  await dom.unmount();
});

// ===========================================================================
// Feature #20 Tier 2: Desktop Interactive Controls Boundaries & Guardrails
// ===========================================================================

test("F20-T2-1: actions.busy === true disables all Desktop write controls (toggle, approve, reset)", async (t) => {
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
        busy: true,
        setProjectHelperMcp: (...a) => calls.push(["set", ...a]),
        approveRepoHelperMcp: (...a) => calls.push(["approve", ...a]),
        resetProjectHelperMcps: () => calls.push(["reset"]),
      }),
      initialUi: { tab: "project" },
      projectHelperMcpsExplicit: true,
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
        { name: "local-db", transport: "stdio", origin: "repo", enabled: false, machineEnabled: false, status: "approval_required", trustState: "approval_required", repoSha256: "a".repeat(64), sourceFile: ".mcp.json", readOnlySafe: false },
      ],
    }),
    { t },
  );

  for (const id of [
    "project-helper-mcp-toggle-exa",
    "project-helper-mcp-approve-local-db",
    "project-helper-mcps-reset-btn",
  ]) {
    const btn = dom.byId(id);
    assert.ok(btn, `expected ${id}`);
    assert.equal(btn.disabled, true, `${id} must be disabled when actions.busy === true`);
    await dom.click(btn);
  }
  assert.equal(calls.length, 0);
  await dom.unmount();
});

test("F20-T2-2: unreachable vs auth_expired vs missing_env vs disabled toggle rules", async (t) => {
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
        { name: "s-dis", transport: "stdio", origin: "explicit", enabled: false, machineEnabled: false, status: "disabled", trustState: "n/a", readOnlySafe: false },
        { name: "s-auth", transport: "http", origin: "stack", enabled: false, machineEnabled: true, status: "auth_expired", trustState: "n/a", readOnlySafe: false },
        { name: "s-env", transport: "stdio", origin: "stack", enabled: false, machineEnabled: true, status: "missing_env", trustState: "n/a", readOnlySafe: false },
        { name: "s-unreach", transport: "http", origin: "stack", enabled: true, machineEnabled: true, status: "unreachable", trustState: "n/a", readOnlySafe: false },
      ],
      projectHelperMcpsExplicit: false,
    }),
    { t },
  );

  assert.equal(dom.byId("project-helper-mcp-toggle-s-dis")?.disabled, true);
  assert.equal(dom.byId("project-helper-mcp-toggle-s-auth")?.disabled, true);
  assert.equal(dom.byId("project-helper-mcp-toggle-s-env")?.disabled, true);

  const unreachToggle = dom.byId("project-helper-mcp-toggle-s-unreach");
  assert.ok(unreachToggle);
  if (!unreachToggle.disabled) {
    await dom.click(unreachToggle);
    assert.deepEqual(calls, [["s-unreach", false]]);
  }
  await dom.unmount();
});

test("F20-T2-3: unapproved repo MCP (trustState: approval_required) CANNOT be bypassed via toggle", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const html = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({ setProjectHelperMcp() {}, approveRepoHelperMcp() {} }),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        {
          name: "local-db",
          transport: "stdio",
          origin: "repo",
          enabled: false,
          machineEnabled: true,
          status: "approval_required",
          trustState: "approval_required",
          repoSha256: "c".repeat(64),
          sourceFile: ".mcp.json",
          readOnlySafe: false,
        },
      ],
      projectHelperMcpsExplicit: false,
    }),
  );

  if (hasTestId(html, "project-helper-mcp-toggle-local-db")) {
    const toggleHtml = elementOf(html, "project-helper-mcp-toggle-local-db");
    assert.match(toggleHtml, /\bdisabled\b/, "Unapproved repo MCP toggle must be disabled if rendered");
  }
  assert.equal(hasTestId(html, "project-helper-mcp-approve-local-db"), true);
});

test("F20-T2-4: repo MCP approval_required with missing/undefined repoSha256 fails safe", async (t) => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const approveCalls = [];
  const dom = await mountClientDom(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({
        approveRepoHelperMcp: (name, sha) => approveCalls.push([name, sha]),
      }),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        {
          name: "broken-repo",
          origin: "repo",
          trustState: "approval_required",
          enabled: false,
          machineEnabled: false,
          status: "approval_required",
          transport: "stdio",
          readOnlySafe: false,
        },
      ],
      projectHelperMcpsExplicit: false,
    }),
    { t },
  );

  assert.ok(dom.byId("project-helper-mcp-row-broken-repo"));
  const approveBtn = dom.byId("project-helper-mcp-approve-broken-repo");
  if (approveBtn) {
    assert.equal(approveBtn.disabled, true);
    await dom.click(approveBtn);
  }
  assert.equal(approveCalls.length, 0);
  await dom.unmount();
});

test("F20-T2-5: short SHA-256 formatting & full 64-char SHA-256 argument integrity on approve click", async (t) => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const fullSha = "0123456789abcdef" + "fedcba9876543210".repeat(3);
  const approveCalls = [];
  const dom = await mountClientDom(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({
        approveRepoHelperMcp: (name, sha) => approveCalls.push([name, sha]),
      }),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        {
          name: "local-db",
          transport: "stdio",
          origin: "repo",
          enabled: false,
          machineEnabled: false,
          status: "approval_required",
          trustState: "approval_required",
          repoSha256: fullSha,
          sourceFile: ".mcp.json",
          readOnlySafe: false,
        },
      ],
      projectHelperMcpsExplicit: false,
    }),
    { t },
  );

  const rowText = dom.byId("project-helper-mcp-row-local-db")?.textContent ?? "";
  assert.match(rowText, /01234567/);
  assert.equal(rowText.includes(fullSha), false, "UI should display compact short digest, not full 64-char block");

  await dom.click("project-helper-mcp-approve-local-db");
  assert.deepEqual(approveCalls, [["local-db", fullSha]]);
  await dom.unmount();
});

test("F20-T2-6: omitted optional Wave 6 action callbacks degrade safely on Desktop", async (t) => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const dom = await mountClientDom(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture(),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions(),
      initialUi: { tab: "project" },
      projectHelperMcpsExplicit: true,
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
        { name: "local-db", transport: "stdio", origin: "repo", enabled: false, machineEnabled: false, status: "approval_required", trustState: "approval_required", repoSha256: "a".repeat(64), sourceFile: ".mcp.json", readOnlySafe: false },
      ],
    }),
    { t },
  );

  assert.ok(dom.byId("project-helper-mcps-card"));
  const toggle = dom.byId("project-helper-mcp-toggle-exa");
  if (toggle && !toggle.disabled) await dom.click(toggle);
  const approve = dom.byId("project-helper-mcp-approve-local-db");
  if (approve && !approve.disabled) await dom.click(approve);
  const reset = dom.byId("project-helper-mcps-reset-btn");
  if (reset && !reset.disabled) await dom.click(reset);
  await dom.unmount();
});

// ===========================================================================
// Feature #21 Tier 2: Skill Hub Repo Provenance Badge Boundaries
// ===========================================================================

test("F21-T2-1: escaping symlink skill inside .claude/skills/evil/SKILL.md NEVER gets a Repo badge", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-escape"), { "README.md": "# he\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "good-skill", source: "claude" }],
    symlinks: [{ linkPath: ".claude/skills/evil/SKILL.md", targetPath: "/etc/passwd" }],
  });

  const skillHubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(skillHubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir, projectRoot: repo.root });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx");
  const html = await renderClientMarkup(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, projectRoot: repo.root, defaultOpen: true }),
  );

  assert.equal(hasTestId(html, "skill-hub-repo-badge-good-skill"), true);
  assert.equal(hasTestId(html, "skill-hub-repo-badge-evil"), false);
  assert.equal(hasTestId(html, "skill-hub-skill-evil"), false);
});

test("F21-T2-2: malformed .agents/skills.json does not crash inspectSkillHub or SkillHubCard", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-maljson"), { "README.md": "# hm\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "good-skill", source: "claude" }],
    skillsJson: "{bad json",
  });

  const skillHubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(skillHubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir, projectRoot: repo.root });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx");
  const html = await renderClientMarkup(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, projectRoot: repo.root, defaultOpen: true }),
  );

  assert.equal(hasTestId(html, "skill-hub-repo-badge-good-skill"), true);
});

test("F21-T2-3: search box 'repo' filtering on repo skills & clearing restores all", async (t) => {
  const hub = makeBaseHub({
    totalInstalled: 3,
    installedSkills: [
      ...makeBaseHub().installedSkills,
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
  const dom = await mountClientDom(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, defaultOpen: true }),
    { t },
  );

  const searchInput = dom.container.querySelector("input");
  assert.ok(searchInput, "expected SkillHubCard search input");
  await dom.fill(searchInput, "repo");

  assert.ok(dom.byId("skill-hub-skill-repo-flow"));
  assert.ok(dom.byId("skill-hub-repo-badge-repo-flow"));
  assert.equal(dom.byId("skill-hub-skill-deploy"), null);

  await dom.fill(searchInput, "");
  assert.ok(dom.byId("skill-hub-skill-deploy"));
  assert.ok(dom.byId("skill-hub-repo-badge-repo-flow"));
  await dom.unmount();
});

test("F21-T2-4: special valid characters in repo skill name (my.skill_v2-beta)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-special"), { "README.md": "# hs\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "my.skill_v2-beta", source: "agents" }],
  });

  const skillHubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(skillHubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir, projectRoot: repo.root });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx");
  const html = await renderClientMarkup(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, projectRoot: repo.root, defaultOpen: true }),
  );

  assert.equal(hasTestId(html, "skill-hub-repo-badge-my.skill_v2-beta"), true);
  assert.match(elementOf(html, "skill-hub-repo-badge-my.skill_v2-beta"), /Repo/i);
});

test("F21-T2-5: repo with zero repo skills renders zero skill-hub-repo-badge-* elements", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-empty"), { "README.md": "# empty\n" }, "init", {
    env: sandbox.env,
  });

  const skillHubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(skillHubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir, projectRoot: repo.root });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx");
  const html = await renderClientMarkup(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, projectRoot: repo.root, defaultOpen: true }),
  );

  assert.doesNotMatch(html, /data-testid="skill-hub-repo-badge-/);
});

test("F21-T2-6: SkillsToolsPane (plugins.tsx) and SettingsReadOnly (settings.tsx) integration with SkillHubView", async (t) => {
  const hub = makeBaseHub({
    totalInstalled: 3,
    installedSkills: [
      ...makeBaseHub().installedSkills,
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
  const view = makeBaseSnapshotView({ skillHub: hub });

  const { SkillsToolsPane } = await loadClientModule("plugin/client/factory/plugins.tsx", { platformOs: "web" });
  const paneDom = await mountClientDom(
    createElement(SkillsToolsPane, {
      theme: testTheme,
      view,
      actions: {
        install() {},
        manage() {},
        checkUpdates() {},
        busy: false,
      },
    }),
    { t },
  );
  const manageBtn = [...paneDom.container.querySelectorAll("button")].find((b) =>
    (b.textContent ?? "").includes("Manage"),
  );
  assert.ok(manageBtn);
  await paneDom.click(manageBtn);
  assert.ok(paneDom.byId("skill-hub-repo-badge-repo-flow"));
  await paneDom.unmount();

  const { SettingsReadOnly } = await loadClientModule("plugin/client/factory/settings.tsx", { platformOs: "ios" });
  const roDom = await mountClientDom(
    createElement(SettingsReadOnly, {
      theme: testTheme,
      view,
      section: "skills-tools",
    }),
    { t, nativeWindow: true },
  );
  assertZeroButtons(roDom.html(), "SettingsReadOnly skills-tools must contain zero <button> elements on mobile");
  await roDom.unmount();
});

// ===========================================================================
// Feature #22 Tier 2: CONTEXT.md Glossary Boundaries & Anti-Drift
// ===========================================================================

test("F22-T2-1: Helper MCP catalog avoids prohibited _Avoid_: terms in its prose", async () => {
  const contextMd = await readFile(join(repoRoot, "CONTEXT.md"), "utf8");
  const block = stripAvoidLine(extractGlossaryBlock(contextMd, "**Pi harness home** & **Helper MCP catalog**:"));

  assert.doesNotMatch(block, /Contract\.mcps/);
  assert.doesNotMatch(block, /auto-syncing host MCPs/i);
  assert.doesNotMatch(block, /mutating host configs/i);
  assert.doesNotMatch(block, /refreshing borrowed host refresh_token/i);
  assert.match(block, /strictly to `Peer`s, never `Supervisor`\/`Lead`/i);
});

test("F22-T2-2: Private vault & Helper MCP catalog explicitly prohibit syncing repoMcpTrust", async () => {
  const contextMd = await readFile(join(repoRoot, "CONTEXT.md"), "utf8");
  const helperBlock = extractGlossaryBlock(contextMd, "**Pi harness home** & **Helper MCP catalog**:");
  const vaultBlock = extractGlossaryBlock(
    contextMd,
    "**Companion plugin**, **Companion tool**, **Skill hub**, **Project skill pack**, & **Private vault**:",
  );

  assert.match(`${helperBlock}\n${vaultBlock}`, /repoMcpTrust/);
  assert.match(`${helperBlock}\n${vaultBlock}`, /exclud|never.*sync|not synced/i);
});

test("F22-T2-3: Project skill pack preserves non-vendoring & Lead pinning invariants", async () => {
  const contextMd = await readFile(join(repoRoot, "CONTEXT.md"), "utf8");
  const block = extractGlossaryBlock(
    contextMd,
    "**Companion plugin**, **Companion tool**, **Skill hub**, **Project skill pack**, & **Private vault**:",
  );

  assert.match(block, /read-only/i);
  assert.match(block, /<project-root>/);
  assert.match(block, /Lead/i);
  assert.match(block, /_Avoid_:.*vendoring third-party skills in repo/i);
  assert.match(block, /_Avoid_:.*dumping all domain skills into every Project/i);
});

test("F22-T2-4: Meter & agy lazy-mode invariants preserved in Helper MCP catalog", async () => {
  const contextMd = await readFile(join(repoRoot, "CONTEXT.md"), "utf8");
  const helperBlock = extractGlossaryBlock(contextMd, "**Pi harness home** & **Helper MCP catalog**:");
  const bridgeBlock = extractGlossaryBlock(contextMd, "**Role-scoped MCP bridge**,");

  const combined = `${helperBlock}\n${bridgeBlock}`;
  assert.match(combined, /CODEX_HOME/);
  assert.match(combined, /CLAUDE_CONFIG_DIR/);
  assert.match(combined, /Meter/i);
  assert.match(combined, /usePerSessionAgyMcp(?:\s*[=:]\s*false)?|lazy.*mode|mcp_config\.json/i);
  assert.match(combined, /agy-pre-tool-hook(?:\.mjs)?/);
});

test("F22-T2-5: CONTEXT.md conciseness & single-context structure preserved", async () => {
  const contextMd = await readFile(join(repoRoot, "CONTEXT.md"), "utf8");
  assert.equal(contextMd.split("**Pi harness home** & **Helper MCP catalog**:").length - 1, 1);
  assert.equal(contextMd.split("**Role-scoped MCP bridge**,").length - 1, 1);
  assert.equal(
    contextMd.split("**Companion plugin**, **Companion tool**, **Skill hub**, **Project skill pack**, & **Private vault**:").length - 1,
    1,
  );
  assert.match(contextMd, /^## Language$/m);
  assert.match(contextMd, /^### Retired terms/m);
});
