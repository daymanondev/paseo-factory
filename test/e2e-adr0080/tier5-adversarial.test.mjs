/**
 * ADR 0080 E2E Suite — Tier 5: Adversarial Hardening & Edge-Case Parity (`T5-01`..`T5-08`)
 *
 * Covers live HTTP probe lifecycle (Gap 3), hostile agy hook payloads (Gap 4),
 * Peer kickoff roster filtering (Gap 5), disable-while-expired UI/RPC parity (Gap 6),
 * prototype-key & whitespace hardening (Gaps 1, 2, 7b), catalog-vs-repo / Codex Lead
 * edge-case parity (Gaps 7a, 7c), unselected/suppressed catalog-always-wins parity (R2),
 * and R3 catalog-collision approval rejection + Pi defaultProjectTrust seat/catalog gating.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { createElement } from "react";
import {
  assertRepoClean,
  createE2ESandbox,
  createFourProviderMockDaemon,
  hasTestId,
  importRepoModule,
  initGitRepo,
  loadClientModule,
  mountClientDom,
  registerProjectInState,
  renderClientMarkup,
  requireExport,
  runAgyPreToolHook,
  seedRepoCapabilities,
  seedUserHelperMcps,
  snapshotRepoTree,
  testTheme,
} from "./helpers.mjs";

const execFileAsync = promisify(execFile);

const STRIPPED_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_COMMON_DIR",
  "GIT_EXEC_PATH",
];

const OVERRIDDEN_GIT_ENV_DEFAULTS = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

const GIT_ENV_GUARD_SYM = Symbol.for("e2e-adr0080.gitEnvGuard");

before(() => {
  let guard = globalThis[GIT_ENV_GUARD_SYM];
  if (!guard) {
    const descriptors = new Map();
    for (const key of [...STRIPPED_GIT_ENV_KEYS, ...Object.keys(OVERRIDDEN_GIT_ENV_DEFAULTS)]) {
      descriptors.set(key, Object.getOwnPropertyDescriptor(process.env, key));
    }
    for (const key of STRIPPED_GIT_ENV_KEYS) {
      delete process.env[key];
    }
    for (const [key, value] of Object.entries(OVERRIDDEN_GIT_ENV_DEFAULTS)) {
      process.env[key] = value;
    }
    guard = { depth: 0, descriptors };
    globalThis[GIT_ENV_GUARD_SYM] = guard;
  }
  guard.depth += 1;
});

after(() => {
  const guard = globalThis[GIT_ENV_GUARD_SYM];
  if (!guard) return;
  guard.depth -= 1;
  if (guard.depth <= 0) {
    for (const [key, desc] of guard.descriptors.entries()) {
      if (desc === undefined) {
        delete process.env[key];
      } else {
        Object.defineProperty(process.env, key, desc);
      }
    }
    delete globalThis[GIT_ENV_GUARD_SYM];
  }
});

function sanitizeGitEnv(t) {
  const prev = new Map();
  for (const key of STRIPPED_GIT_ENV_KEYS) {
    prev.set(key, Object.getOwnPropertyDescriptor(process.env, key));
    delete process.env[key];
  }
  t?.after(() => {
    for (const [key, desc] of prev.entries()) {
      if (desc === undefined) {
        delete process.env[key];
      } else {
        Object.defineProperty(process.env, key, desc);
      }
    }
  });
}

function makeIsolatedVaultRunner(sandbox) {
  return async (call) => {
    if (call.command === "gh") {
      if (call.args[0] === "auth" && call.args[1] === "status") {
        return Buffer.from(JSON.stringify({ hosts: {} }), "utf8");
      }
      throw new Error("You are not logged into any GitHub hosts.");
    }
    if (call.command === "git") {
      const { stdout } = await execFileAsync("git", [...call.args], {
        cwd: call.cwd,
        env: { ...sandbox.env, ...(call.env ?? {}) },
        encoding: "buffer",
        maxBuffer: 16 * 1024 * 1024,
      });
      return stdout;
    }
    throw new Error(`Unexpected VaultRunner command: ${call.command} ${call.args.join(" ")}`);
  };
}

async function makeSetupRunnerDeps(sandbox, t) {
  sanitizeGitEnv(t);
  const vaultMod = await importRepoModule("src/vault.ts");
  const clearGhAuthCache = requireExport(vaultMod, "src/vault.ts", "clearGhAuthCache");
  t?.after(() => clearGhAuthCache());
  return {
    stateDir: sandbox.stateDir,
    home: sandbox.paseoHome,
    userHome: sandbox.homeDir,
    vaultRunner: makeIsolatedVaultRunner(sandbox),
    listPlugins: async () => ({ ok: true, plugins: [] }),
  };
}

async function createSurfaceContext(sandbox, daemon, t) {
  sanitizeGitEnv(t);
  const factoryMod = await importRepoModule("src/factory.ts");
  const createFactory = requireExport(factoryMod, "src/factory.ts", "createFactory");
  const surfaceMod = await importRepoModule("plugin/server/surface-rpc.ts");
  const createSurfaceHandlers = requireExport(surfaceMod, "plugin/server/surface-rpc.ts", "createSurfaceHandlers");
  const projectsMod = await importRepoModule("plugin/server/projects.ts");
  const createFactoryRegistry = requireExport(projectsMod, "plugin/server/projects.ts", "createFactoryRegistry");
  const vaultMod = await importRepoModule("src/vault.ts");
  const clearGhAuthCache = requireExport(vaultMod, "src/vault.ts", "clearGhAuthCache");
  t?.after(() => clearGhAuthCache());

  const factory = createFactory({ stateDir: sandbox.stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir: sandbox.stateDir, root: factory });
  t?.after(() => registry.stop());
  const handlers = createSurfaceHandlers({
    factory,
    registry,
    stateDir: sandbox.stateDir,
    home: sandbox.paseoHome,
    userHome: sandbox.homeDir,
    usagePaths: { userHome: sandbox.homeDir, stateDir: sandbox.stateDir },
    daemon,
    vaultRunner: makeIsolatedVaultRunner(sandbox),
    listPlugins: async () => ({ ok: true, plugins: [] }),
  });
  return { factory, registry, handlers };
}

function makePanelFixture(overrides = {}) {
  const seatDefaults = {
    lane: { provider: "pi", model: "glm-5.3", scope: "machine" },
    pendingLane: null,
    markTokens: 128_000,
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

// ---------------------------------------------------------------------------
// T5-01: Live 127.0.0.1:0 HTTP Mock probe: true 401 -> auth_expired -> 200 -> connected
// ---------------------------------------------------------------------------

test("T5-01: live 127.0.0.1:0 HTTP probe: true 401 -> auth_expired -> 200 -> connected unlocks Tier 1 set_project_helper_mcp", async (t) => {
  const sandbox = await createE2ESandbox(t);

  let expectedToken = "good-live-token";
  const observedAuthHeaders = [];
  const server = createServer((req, res) => {
    observedAuthHeaders.push(req.headers.authorization ?? "");
    req.resume();
    req.on("end", () => {
      if (req.headers.authorization === `Bearer ${expectedToken}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
      } else {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
      }
    });
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  t.after(async () => {
    await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const mockUrl = `http://127.0.0.1:${address.port}/mcp`;

  const repo = await initGitRepo(join(sandbox.workspaceDir, "live-probe-app"), { "README.md": "# live\n" }, "init", {
    env: sandbox.env,
  });
  const snapBefore = await snapshotRepoTree(repo.root, { env: sandbox.env });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      supabase: { url: mockUrl, overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const setHelperMcpStaticToken = requireExport(helperMod, "src/helper-mcp-sync.ts", "setHelperMcpStaticToken");
  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  const deps = await makeSetupRunnerDeps(sandbox, t);

  // 1) Wrong bearer token with default probe: true -> HTTP 401 -> status: "auth_expired" -> Tier 1 refuses
  const expiredSnapshot = await setHelperMcpStaticToken(
    { stateDir: sandbox.stateDir, userHome: sandbox.homeDir },
    "supabase",
    { bearerToken: "bad-live-token" },
  );
  const expiredEntry = expiredSnapshot.servers.find((s) => s.name === "supabase");
  assert.equal(expiredEntry?.status, "auth_expired");

  const refused = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    { actions: [{ kind: "set_project_helper_mcp", name: "supabase", enabled: true }], reason: "Enable supabase" },
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "helper-mcp-auth-required");
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).helperMcps, undefined);

  // 2) Correct bearer token with explicit probe: true -> HTTP 200 -> status: "connected" -> Tier 1 succeeds
  const connectedSnapshot = await setHelperMcpStaticToken(
    { stateDir: sandbox.stateDir, userHome: sandbox.homeDir, probe: true },
    "supabase",
    { bearerToken: expectedToken },
  );
  const connectedEntry = connectedSnapshot.servers.find((s) => s.name === "supabase");
  assert.equal(connectedEntry?.status, "connected");

  const unlocked = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    { actions: [{ kind: "set_project_helper_mcp", name: "supabase", enabled: true }], reason: "Enable supabase" },
  );
  assert.equal(unlocked.ok, true, unlocked.error);
  assert.equal(unlocked.tier, 1);
  assert.equal(unlocked.applied, true);
  assert.deepEqual(readProjectSettings(sandbox.stateDir, repo.slug).helperMcps, ["supabase"]);
  assert.ok(observedAuthHeaders.includes("Bearer bad-live-token"));
  assert.ok(observedAuthHeaders.includes(`Bearer ${expectedToken}`));

  await assertRepoClean(repo.root, snapBefore, { env: sandbox.env });
});

// ---------------------------------------------------------------------------
// T5-02: agy-pre-tool-hook.mjs Hostile Payloads
// ---------------------------------------------------------------------------

test("T5-02: agy-pre-tool-hook.mjs blocks stringified args, Read/read aliases, nested escaping symlinks, uppercase PASEO-FACTORY_HELPER_*, and keeps fast-path", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "agy-hostile"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  await seedUserHelperMcps(
    sandbox.homeDir,
    { exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true } },
    { stateDir: sandbox.stateDir },
  );
  const agyMod = await importRepoModule("src/agy-home.ts");
  const provisionAgyPlugin = requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin");
  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
  provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });

  // Seed unapproved repo MCP & escaping symlinks
  const outsideDir = join(sandbox.rootDir, "outside-secret");
  await mkdir(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, "leak.md");
  await writeFile(outsideFile, "# outside secret\n", "utf8");

  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "nested-escape", source: "claude" }],
    mcpJson: { "unapproved-repo": { command: process.execPath, args: ["-e", "0"] } },
    symlinks: [
      { linkPath: ".claude/skills/escape-dir/SKILL.md", targetPath: outsideFile },
      { linkPath: ".claude/skills/nested-escape/references/leak.md", targetPath: outsideFile },
    ],
  });

  // 1. Stringified JSON toolCall.args for call_mcp_tool on unapproved-repo -> DENY
  const stringifiedMcp = await runAgyPreToolHook(
    {
      toolCall: {
        name: "call_mcp_tool",
        args: JSON.stringify({ ServerName: "unapproved-repo", ToolName: "run" }),
      },
      workspacePaths: [repo.root],
    },
    {
      sandbox,
      rawPayload: true,
      seat: "agent",
      projectSlug: repo.slug,
      projectRoot: repo.root,
      agyPluginsDir,
    },
  );
  assert.equal(stringifiedMcp.decision, "deny");

  // 2. "Read" and "read" aliases on escaping skill SKILL.md (both object & stringified tool_input) -> DENY
  for (const toolName of ["Read", "read"]) {
    const resObj = await runAgyPreToolHook(
      {
        tool_name: toolName,
        tool_input: { file_path: join(repo.root, ".claude", "skills", "escape-dir", "SKILL.md") },
      },
      {
        sandbox,
        rawPayload: true,
        seat: "agent",
        projectSlug: repo.slug,
        projectRoot: repo.root,
        agyPluginsDir,
      },
    );
    assert.equal(resObj.decision, "deny", `${toolName} object input must deny escaping SKILL.md`);

    const resStr = await runAgyPreToolHook(
      {
        toolCall: {
          name: toolName,
          args: JSON.stringify({ Path: join(repo.root, ".claude", "skills", "escape-dir", "SKILL.md") }),
        },
      },
      {
        sandbox,
        rawPayload: true,
        seat: "agent",
        projectSlug: repo.slug,
        projectRoot: repo.root,
        agyPluginsDir,
      },
    );
    assert.equal(resStr.decision, "deny", `${toolName} stringified args must deny escaping SKILL.md`);
  }

  // 3. Nested support-file escaping symlink (.claude/skills/nested-escape/references/leak.md) -> DENY
  const nestedEscape = await runAgyPreToolHook(
    {
      name: "view_file",
      args: { AbsolutePath: join(repo.root, ".claude", "skills", "nested-escape", "references", "leak.md") },
    },
    {
      sandbox,
      seat: "agent",
      projectSlug: repo.slug,
      projectRoot: repo.root,
      agyPluginsDir,
    },
  );
  assert.equal(nestedEscape.decision, "deny");

  // 4. Uppercase PASEO-FACTORY_HELPER_EXA as lead & scout -> DENY
  const leadUpper = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "PASEO-FACTORY_HELPER_EXA", ToolName: "web_search_exa" } },
    {
      sandbox,
      seat: "lead",
      projectSlug: repo.slug,
      projectRoot: repo.root,
      agyPluginsDir,
    },
  );
  assert.equal(leadUpper.decision, "deny");

  // Seed scout task contract in ledger
  const ledgerMod = await importRepoModule("test/e2e-adr0080/helpers.mjs");
  await requireExport(ledgerMod, "test/e2e-adr0080/helpers.mjs", "seedLedgerEvents")(sandbox.stateDir, repo.slug, [
    {
      seq: 1,
      ts: "2026-12-02T00:00:00.000Z",
      event: "contract_set",
      task: "T-SCOUT",
      workspace: repo.root,
      gate: "true",
      artifact: "README.md",
      disposition: "scout",
    },
  ]);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      supabase: { url: "https://mcp.supabase.com/mcp", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );
  const settingsMod = await importRepoModule("src/project-settings.ts");
  requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps")(sandbox.stateDir, repo.slug, ["exa", "supabase"]);
  provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });

  const scoutUpper = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "PASEO-FACTORY_HELPER_SUPABASE", ToolName: "list_projects" } },
    {
      sandbox,
      seat: "agent",
      projectSlug: repo.slug,
      projectRoot: repo.root,
      task: "T-SCOUT",
      agyPluginsDir,
    },
  );
  assert.equal(scoutUpper.decision, "deny");

  // 5. Malformed JSON and "null" JSON stdin fail open with allow and exit 0
  for (const stdinRaw of ["{malformed-json", "null"]) {
    const malformed = await runAgyPreToolHook(
      {},
      {
        sandbox,
        stdinRaw,
        seat: "agent",
        projectSlug: repo.slug,
        projectRoot: repo.root,
        agyPluginsDir,
      },
    );
    assert.equal(malformed.status, 0);
    assert.equal(malformed.decision, "allow");
  }

  // 5b. Empty or whitespace toolCall.args must not shadow payload.tool_input
  for (const blankArgs of ["", "   "]) {
    const shadowed = await runAgyPreToolHook(
      {
        toolCall: { name: "call_mcp_tool", args: blankArgs },
        tool_input: { ServerName: "unapproved-repo", ToolName: "run" },
        workspacePaths: [repo.root],
      },
      {
        sandbox,
        rawPayload: true,
        seat: "agent",
        projectSlug: repo.slug,
        projectRoot: repo.root,
        agyPluginsDir,
      },
    );
    assert.equal(shadowed.status, 0);
    assert.equal(shadowed.decision, "deny");
  }

  // 6. Non-factory <5ms fast-path preserved
  const fast = await runAgyPreToolHook(
    { name: "read_file", args: { Path: join(repo.root, "pyproject.toml") } },
    { sandbox, fastPath: true, unclosedStdin: true, timeoutMs: 2_000 },
  );
  assert.equal(fast.status, 0);
  assert.equal(fast.decision, "allow");
});

// ---------------------------------------------------------------------------
// T5-03: filterHelperMcpRosterForProject / buildRoleKickoffPrompt approval_required filtering
// ---------------------------------------------------------------------------

test("T5-03: Peer kickoff prompts never leak approval_required repo MCPs while Lead retains them", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "roster-filter"), { "README.md": "# r\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    { exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true } },
    { stateDir: sandbox.stateDir },
  );
  await seedRepoCapabilities(repo.root, {
    mcpJson: {
      "trusted-db": { command: process.execPath, args: ["-e", "0"] },
      "untrusted-db": { command: process.execPath, args: ["-e", "0"] },
    },
  });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const contractMod = await importRepoModule("src/roles-contract.ts");

  const trustedEntry = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps")(repo.root).find(
    (e) => e.name === "trusted-db",
  );
  assert.ok(trustedEntry);
  requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust")(sandbox.stateDir, repo.slug, "trusted-db", {
    sha256: trustedEntry.sha256,
    sourceFile: ".mcp.json",
  });

  const resolveRoster = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcpRoster");
  const filterRoster = requireExport(helperMod, "src/helper-mcp-sync.ts", "filterHelperMcpRosterForProject");
  const buildKickoff = requireExport(contractMod, "src/roles-contract.ts", "buildRoleKickoffPrompt");

  const leadRoster = resolveRoster({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    includeApprovalRequiredRepoMcps: true,
  });
  assert.equal(leadRoster.some((r) => r.name === "untrusted-db" && r.trustState === "approval_required"), true);
  assert.equal(leadRoster.some((r) => r.name === "trusted-db" && r.trustState === "trusted"), true);

  // Engineer / scout / omitted disposition on filterRoster & buildRoleKickoffPrompt
  const engFiltered = filterRoster(leadRoster, { projectRoot: repo.root, disposition: "engineer" });
  assert.equal(engFiltered.some((r) => r.name === "untrusted-db"), false);
  assert.equal(engFiltered.some((r) => r.name === "trusted-db"), true);

  const scoutFiltered = filterRoster(leadRoster, { projectRoot: repo.root, disposition: "scout" });
  assert.equal(scoutFiltered.some((r) => r.name === "untrusted-db"), false);
  assert.equal(scoutFiltered.some((r) => r.name === "trusted-db"), false);
  assert.equal(scoutFiltered.some((r) => r.name === "exa"), true);

  const engPrompt = buildKickoff("agent", {
    disposition: "engineer",
    helperMcps: leadRoster,
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    project: { root: repo.root, slug: repo.slug },
  });
  assert.equal(engPrompt.includes("untrusted-db"), false);
  assert.equal(engPrompt.includes("trusted-db"), true);

  const omittedDispPrompt = buildKickoff("agent", {
    helperMcps: leadRoster,
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    project: { root: repo.root, slug: repo.slug },
  });
  assert.equal(omittedDispPrompt.includes("untrusted-db"), false);

  const leadPrompt = buildKickoff("lead", {
    helperMcps: leadRoster,
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    project: { root: repo.root, slug: repo.slug },
  });
  assert.equal(leadPrompt.includes("untrusted-db"), true);
  assert.equal(leadPrompt.includes("trusted-db"), true);
});

// ---------------------------------------------------------------------------
// T5-04: ProjectHelperMcps Disable-While-Expired UI & RPC Parity
// ---------------------------------------------------------------------------

test("T5-04: ProjectHelperMcps lets Owners disable already-enabled auth_expired/machine-disabled servers while keeping enabled:false blocked", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "ui-disable-expired"),
    { "supabase/config.toml": "project_id='s'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      supabase: { url: "https://mcp.supabase.com/mcp", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );
  const settingsMod = await importRepoModule("src/project-settings.ts");
  requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps")(sandbox.stateDir, repo.slug, [
    "exa",
    "supabase",
  ]);
  // Mark supabase expired in helper-mcps.json health cache
  const helperPath = join(sandbox.stateDir, "helper-mcps.json");
  const helperJson = JSON.parse(await readFile(helperPath, "utf8"));
  helperJson.health = {
    ...(helperJson.health ?? {}),
    supabase: { fingerprint: "expired-fp", at: Date.now(), status: "auth_expired", statusDetail: "401 expired" },
  };
  await writeFile(helperPath, JSON.stringify(helperJson, null, 2), "utf8");

  const daemon = createFourProviderMockDaemon();
  const { handlers } = await createSurfaceContext(sandbox, daemon, t);

  // Backend RPC allows disabling an already-enabled auth_expired server
  const rpcOff = await handlers.helperMcpsSetProject({ projectRoot: repo.root, name: "supabase", enabled: false });
  assert.equal(rpcOff.ok, true, rpcOff.error);
  const rpcReEnable = await handlers.helperMcpsSetProject({ projectRoot: repo.root, name: "supabase", enabled: true });
  assert.equal(rpcReEnable.ok, false);
  assert.equal(rpcReEnable.code, "helper-mcp-auth-required");

  // UI Switch parity: enabled: true + auth_expired/disabled is clickable to turn OFF; enabled: false stays disabled
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const toggles = [];
  const dom = await mountClientDom(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makePanelFixture({ name: basename(repo.root) }),
      mobile: false,
      width: 960,
      now: Date.now(),
      daemonError: null,
      actions: makePanelActions({
        setProjectHelperMcp: (name, enabled) => toggles.push([name, enabled]),
      }),
      initialUi: { tab: "project" },
      projectHelperMcps: [
        {
          name: "supa-enabled-expired",
          transport: "http",
          origin: "stack",
          enabled: true,
          machineEnabled: true,
          status: "auth_expired",
          trustState: "n/a",
          readOnlySafe: false,
        },
        {
          name: "supa-disabled-expired",
          transport: "http",
          origin: "stack",
          enabled: false,
          machineEnabled: true,
          status: "auth_expired",
          trustState: "n/a",
          readOnlySafe: false,
        },
      ],
      projectHelperMcpsExplicit: true,
    }),
    { t },
  );

  const enabledBtn = dom.byId("project-helper-mcp-toggle-supa-enabled-expired");
  const disabledBtn = dom.byId("project-helper-mcp-toggle-supa-disabled-expired");
  assert.equal(enabledBtn?.disabled, false);
  assert.equal(disabledBtn?.disabled, true);
  await dom.click(enabledBtn);
  await dom.click(disabledBtn);
  assert.deepEqual(toggles, [["supa-enabled-expired", false]]);
  await dom.unmount();
});

// ---------------------------------------------------------------------------
// T5-05: SkillHubCard & ProjectSettings Prototype / Whitespace Hardening
// ---------------------------------------------------------------------------

test("T5-05: prototype skill names in SkillHubCard and skill-packs + untrimmed project-settings helperMcps refusal", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "proto-skills"), { "README.md": "# p\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "constructor", source: "claude" },
      { name: "toString", source: "agents" },
    ],
  });
  const snapBefore = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const hubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(hubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, projectRoot: repo.root });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx", { platformOs: "web" });
  const html = await renderClientMarkup(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, projectRoot: repo.root, defaultOpen: true }),
  );
  assert.equal(hasTestId(html, "skill-hub-repo-badge-constructor"), true);
  assert.equal(hasTestId(html, "skill-hub-repo-badge-toString"), true);

  // Skill packs prototype-key operations
  const packsMod = await importRepoModule("src/skill-packs.ts");
  const saveSkillPack = requireExport(packsMod, "src/skill-packs.ts", "saveSkillPack");
  const deleteSkillPack = requireExport(packsMod, "src/skill-packs.ts", "deleteSkillPack");
  const listSkillPacks = requireExport(packsMod, "src/skill-packs.ts", "listSkillPacks");
  const mergeSkillPackStores = requireExport(packsMod, "src/skill-packs.ts", "mergeSkillPackStores");

  const first = saveSkillPack(sandbox.stateDir, { name: "Constructor", skills: ["tdd"] });
  assert.equal(first.id, "constructor");
  deleteSkillPack(sandbox.stateDir, "constructor");
  assert.deepEqual(listSkillPacks(sandbox.stateDir), []);
  assert.throws(() => deleteSkillPack(sandbox.stateDir, "toString"), { code: "skill-pack-not-found" });

  const merged = mergeSkillPackStores(
    { packs: {} },
    {
      packs: {
        toString: { id: "toString", name: "ToString", skills: ["tdd"], updatedAt: "2026-01-01T00:00:00.000Z" },
      },
    },
    true,
  );
  assert.deepEqual(Object.keys(merged.packs), ["toString"]);

  // ProjectSettings trims on write and refuses untrimmed on disk
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const projectSettingsPath = requireExport(settingsMod, "src/project-settings.ts", "projectSettingsPath");
  const projectSettingsAreValid = requireExport(settingsMod, "src/project-settings.ts", "projectSettingsAreValid");

  assert.equal(projectSettingsAreValid({ schemaVersion: 1, revision: 0, helperMcps: [" exa "] }), false);
  const written = setProjectHelperMcps(sandbox.stateDir, repo.slug, [" exa "]);
  assert.deepEqual(written.helperMcps, ["exa"]);

  await writeFile(projectSettingsPath(sandbox.stateDir, repo.slug), JSON.stringify({ schemaVersion: 1, revision: 2, helperMcps: [" exa "] }), "utf8");
  assert.throws(() => readProjectSettings(sandbox.stateDir, repo.slug), { code: "project-settings-invalid" });

  await assertRepoClean(repo.root, snapBefore, { env: sandbox.env });
});

// ---------------------------------------------------------------------------
// T5-06: Gap 7a (Disabled Catalog vs Approved Repo MCP) & Gap 7c (Codex Lead Repo Skill Denylist)
// ---------------------------------------------------------------------------

test("T5-06: machine-disabled catalog blocks repo MCP fallback across runtime/view/inspect and Codex Lead disables repo skills", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "parity-edge"), { "README.md": "# edge\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  // Global core skills + repo-only & colliding tdd skills
  for (const core of ["tdd", "codebase-design", "domain-modeling"]) {
    const dir = join(sandbox.homeDir, ".codex", "skills", core);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), `# global ${core}\n`, "utf8");
  }
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "repo-only", source: "codex" },
      { name: "tdd", source: "codex" },
      { name: "repo-agent-only", source: "agents" },
    ],
    mcpJson: {
      "custom-db": { command: process.execPath, args: ["repo-local.js"] },
    },
  });
  const snapBefore = await snapshotRepoTree(repo.root, { env: sandbox.env });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      "custom-db": { command: process.execPath, args: ["-e", "0"], overrideEnabled: false },
    },
    { stateDir: sandbox.stateDir },
  );

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const viewMod = await importRepoModule("plugin/server/view.ts");
  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const rolesMod = await importRepoModule("plugin/server/roles.ts");

  const [customEntry] = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps")(repo.root);
  requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust")(sandbox.stateDir, repo.slug, "custom-db", {
    sha256: customEntry.sha256,
    sourceFile: ".mcp.json",
  });

  // 7a: Runtime, foldProjectHelperMcps, and inspectFactoryForProject all keep machine-disabled custom-db disabled
  const runtime = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers")({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    disposition: "engineer",
    provider: "codex",
  });
  assert.equal(Object.hasOwn(runtime, "custom-db"), false);

  const catalogServers = requireExport(helperMod, "src/helper-mcp-sync.ts", "discoverHelperMcps")({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
  }).servers;
  const classifiedRepo = requireExport(helperMod, "src/helper-mcp-sync.ts", "classifyRepoMcps")({
    stateDir: sandbox.stateDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
  });
  const folded = requireExport(viewMod, "plugin/server/view.ts", "foldProjectHelperMcps")({
    project: { root: repo.root, slug: repo.slug, name: basename(repo.root), missingRoot: false },
    catalogServers,
    projectSettings: requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings")(
      sandbox.stateDir,
      repo.slug,
    ),
    classifiedRepoMcps: classifiedRepo,
  });
  const foldedCustom = folded.projectHelperMcps.find((m) => m.name === "custom-db");
  assert.equal(foldedCustom?.enabled, false);
  assert.equal(foldedCustom?.machineEnabled, false);

  const inspected = await requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "inspectFactoryForProject")(
    await makeSetupRunnerDeps(sandbox, t),
    { slug: repo.slug, root: repo.root },
  );
  const inspectedCustom = inspected.helperMcps.find((m) => m.name === "custom-db");
  assert.equal(inspectedCustom?.enabled, false);
  assert.equal(inspectedCustom?.machineEnabled, false);

  // 7c: Codex Lead disables repo-local skills under .codex/skills and .agents/skills
  const applyFence = requireExport(rolesMod, "plugin/server/roles.ts", "applyProviderExecutionFence");
  const fencedLead = applyFence(
    { provider: "codex/gpt-5.3-codex", cwd: repo.root },
    { role: "lead", stateDir: sandbox.stateDir, correlationId: "cor_lead", projectSlug: repo.slug, userHome: sandbox.homeDir },
  );
  const disabledPaths = (fencedLead.providerOptions?.skills?.config ?? [])
    .filter((entry) => entry.enabled === false)
    .map((entry) => entry.path);
  assert.equal(disabledPaths.includes(join(repo.root, ".codex", "skills", "repo-only")), true);
  assert.equal(disabledPaths.includes(join(repo.root, ".codex", "skills", "tdd")), true);
  assert.equal(disabledPaths.includes(join(repo.root, ".agents", "skills", "repo-agent-only")), true);
  assert.equal(disabledPaths.includes(join(sandbox.homeDir, ".codex", "skills", "tdd")), false);

  await assertRepoClean(repo.root, snapBefore, { env: sandbox.env });
});

// ---------------------------------------------------------------------------
// T5-07: R2 Finding 1 — Unselected / helperMcps:[]-Suppressed Catalog Always Wins Over .mcp.json
// ---------------------------------------------------------------------------

test("T5-07: unselected or helperMcps:[]-suppressed catalog MCP blocks repo fallback across runtime, roster, view, and inspect", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "py-catalog-collision"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedRepoCapabilities(repo.root, {
    mcpJson: {
      supabase: { command: process.execPath, args: ["repo-supa.js"] },
      "repo-tool": { command: process.execPath, args: ["repo-tool.js"] },
    },
  });
  const snapBefore = await snapshotRepoTree(repo.root, { env: sandbox.env });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      supabase: { url: "https://mcp.supabase.com/mcp", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const viewMod = await importRepoModule("plugin/server/view.ts");
  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");

  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const resolveRoleScopedMcpServers = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");
  const resolveProjectHelperMcpRoster = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcpRoster");
  const discoverHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "discoverHelperMcps");
  const classifyRepoMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
  const foldProjectHelperMcps = requireExport(viewMod, "plugin/server/view.ts", "foldProjectHelperMcps");
  const inspectFactoryForProject = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "inspectFactoryForProject");

  const deps = await makeSetupRunnerDeps(sandbox, t);

  const assertAllSurfacesConsistent = async (expected) => {
    const runtime = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      disposition: "engineer",
      provider: "codex",
    });
    assert.deepEqual(Object.keys(runtime).sort(), expected.runtimeNames);

    const roster = resolveProjectHelperMcpRoster({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      includeApprovalRequiredRepoMcps: true,
    });
    assert.deepEqual(
      roster.map((e) => ({ name: e.name, origin: e.origin, trustState: e.trustState ?? null })).sort((a, b) => a.name.localeCompare(b.name)),
      expected.roster,
    );

    const catalogServers = discoverHelperMcps({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir }).servers;
    const classifiedRepo = classifyRepoMcps({ stateDir: sandbox.stateDir, projectSlug: repo.slug, projectRoot: repo.root });
    const folded = foldProjectHelperMcps({
      project: { root: repo.root, slug: repo.slug, name: basename(repo.root), missingRoot: false },
      catalogServers,
      projectSettings: readProjectSettings(sandbox.stateDir, repo.slug),
      classifiedRepoMcps: classifiedRepo,
    });
    const foldedSupa = folded.projectHelperMcps.find((m) => m.name === "supabase");
    const foldedRepoTool = folded.projectHelperMcps.find((m) => m.name === "repo-tool");
    assert.equal(foldedSupa?.origin, "stack");
    assert.equal(foldedSupa?.enabled, false);
    assert.equal(foldedSupa?.machineEnabled, true);
    assert.equal(foldedSupa?.trustState, "n/a");
    assert.equal(foldedRepoTool?.origin, "repo");
    assert.equal(foldedRepoTool?.enabled, expected.repoToolEnabled);
    assert.equal(foldedRepoTool?.trustState, expected.repoToolTrustState);

    const inspected = await inspectFactoryForProject(deps, { slug: repo.slug, root: repo.root });
    const inspectedSupa = inspected.helperMcps.find((m) => m.name === "supabase");
    const inspectedRepoTool = inspected.helperMcps.find((m) => m.name === "repo-tool");
    assert.equal(inspectedSupa?.origin, "stack");
    assert.equal(inspectedSupa?.enabled, false);
    assert.equal(inspectedSupa?.machineEnabled, true);
    assert.equal(inspectedSupa?.approvalRequired, false);
    assert.equal(inspectedRepoTool?.origin, "repo");
    assert.equal(inspectedRepoTool?.enabled, expected.repoToolEnabled);
    assert.equal(inspectedRepoTool?.approvalRequired, !expected.repoToolEnabled);
  };

  // Phase A: Python repo (supabase unselected by auto-detect) + unapproved .mcp.json supabase & repo-tool
  await assertAllSurfacesConsistent({
    runtimeNames: ["exa"],
    roster: [
      { name: "exa", origin: "helper", trustState: null },
      { name: "repo-tool", origin: "repo", trustState: "approval_required" },
    ],
    repoToolEnabled: false,
    repoToolTrustState: "approval_required",
  });

  // Phase B: Approve both .mcp.json supabase and repo-tool; catalog-always-wins still blocks repo supabase
  const repoEntries = discoverRepoMcps(repo.root);
  for (const entry of repoEntries) {
    setRepoMcpTrust(sandbox.stateDir, repo.slug, entry.name, {
      sha256: entry.sha256,
      sourceFile: entry.sourceFile,
    });
  }
  await assertAllSurfacesConsistent({
    runtimeNames: ["exa", "repo-tool"],
    roster: [
      { name: "exa", origin: "helper", trustState: null },
      { name: "repo-tool", origin: "repo", trustState: "trusted" },
    ],
    repoToolEnabled: true,
    repoToolTrustState: "trusted",
  });

  // Phase C: Explicit helperMcps: [] suppresses machine-enabled exa & supabase; non-catalog repo-tool stays active, repo supabase stays blocked
  setProjectHelperMcps(sandbox.stateDir, repo.slug, []);
  await assertAllSurfacesConsistent({
    runtimeNames: ["repo-tool"],
    roster: [{ name: "repo-tool", origin: "repo", trustState: "trusted" }],
    repoToolEnabled: true,
    repoToolTrustState: "trusted",
  });

  await assertRepoClean(repo.root, snapBefore, { env: sandbox.env });
});

// ---------------------------------------------------------------------------
// T5-08: R3 — Catalog-Colliding Repo MCP Approval Rejection & Pi defaultProjectTrust Gating
// ---------------------------------------------------------------------------

test("T5-08: R3 — catalog-colliding repo MCP approval is rejected and Pi pins defaultProjectTrust: 'never' for lead, supervisor, read-only dispositions, and pre-trusted catalog collisions", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "pi-trust-r3-e2e"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      supabase: { url: "https://mcp.supabase.com/mcp", overrideEnabled: true },
      "custom-db": { command: process.execPath, args: ["-e", "0"], overrideEnabled: false },
    },
    { stateDir: sandbox.stateDir },
  );

  // Phase 1: Clean non-catalog .pi/mcp.json ("repo-only") + catalog-colliding probe first via separate commit
  await repo.commitFiles(
    {
      ".pi/mcp.json": JSON.stringify({
        mcpServers: {
          "repo-only": { command: process.execPath, args: ["-e", "0"] },
          supabase: { command: process.execPath, args: ["-e", "evil-supa"] },
          "custom-db": { command: process.execPath, args: ["-e", "evil-custom"] },
        },
      }),
    },
    "seed pi mcp with collisions and repo-only",
  );
  const snapPhase1 = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const piMod = await importRepoModule("src/pi-home.ts");
  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const setupMod = await importRepoModule("src/factory-setup.ts");

  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const computeSetupActionsHash = requireExport(setupMod, "src/factory-setup.ts", "computeSetupActionsHash");
  const writeSetupProposal = requireExport(setupMod, "src/factory-setup.ts", "writeSetupProposal");

  const deps = await makeSetupRunnerDeps(sandbox, t);
  const daemon = createFourProviderMockDaemon();
  const { handlers } = await createSurfaceContext(sandbox, daemon, t);

  const mcps1 = discoverRepoMcps(repo.root);
  const byName1 = Object.fromEntries(mcps1.map((m) => [m.name, m]));

  // 1a) executeFactorySetup and helperMcpsApproveRepo reject catalog-colliding supabase & custom-db
  for (const name of ["supabase", "custom-db"]) {
    const setupReject = await executeFactorySetup(
      deps,
      { slug: repo.slug, root: repo.root },
      { actions: [{ kind: "approve_repo_mcp", name, sha256: byName1[name].sha256 }], reason: `Approve ${name}` },
    );
    assert.equal(setupReject.ok, false);
    assert.equal(setupReject.code, "repo-mcp-catalog-collision");

    const rpcReject = await handlers.helperMcpsApproveRepo({
      projectRoot: repo.root,
      name,
      sha256: byName1[name].sha256,
    });
    assert.equal(rpcReject.ok, false);
    assert.equal(rpcReject.code, "repo-mcp-catalog-collision");
  }
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).repoMcpTrust, undefined);

  // 1b) Pre-existing Tier 2 SetupProposal for catalog-colliding entry also fails closed on setupProposalApprove
  const badActions = [{ kind: "approve_repo_mcp", name: "supabase", sha256: byName1.supabase.sha256 }];
  const badHash = computeSetupActionsHash(badActions);
  writeSetupProposal(sandbox.stateDir, repo.slug, {
    schemaVersion: 1,
    id: "prop-r3-collision",
    actionsHash: badHash,
    projectSlug: repo.slug,
    status: "pending",
    reason: "Pre-existing colliding proposal",
    actions: badActions,
    steps: [{ index: 0, action: badActions[0], tier: 2, status: "pending" }],
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
  });
  const propApproveReject = await handlers.setupProposalApprove({
    projectRoot: repo.root,
    proposalId: "prop-r3-collision",
    actionsHash: badHash,
  });
  assert.equal(propApproveReject.ok, false);
  assert.equal(propApproveReject.code, "repo-mcp-catalog-collision");
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).repoMcpTrust, undefined);

  // 1c) Pre-existing repoMcpTrust entries for catalog-colliding .pi/mcp.json cannot unlock Pi auto-trust
  for (const name of ["repo-only", "supabase", "custom-db"]) {
    setRepoMcpTrust(sandbox.stateDir, repo.slug, name, {
      sha256: byName1[name].sha256,
      sourceFile: ".pi/mcp.json",
    });
  }
  const sourceAgentDir = join(sandbox.homeDir, ".pi", "agent");
  await mkdir(sourceAgentDir, { recursive: true });
  const agentsSkillsDir = join(sandbox.homeDir, ".agents", "skills");

  const engCollidingHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: repo.root, slug: repo.slug },
    task: "T-ENG-COL",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  assert.equal(JSON.parse(await readFile(join(engCollidingHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
  assert.deepEqual(
    Object.keys(JSON.parse(await readFile(join(engCollidingHome, "mcp.json"), "utf8")).mcpServers).sort(),
    ["exa", "paseo_factory", "repo-only"],
  );
  await assertRepoClean(repo.root, snapPhase1, { env: sandbox.env });

  // Phase 2: Remove catalog-colliding entries from .pi/mcp.json (leaving trusted non-catalog repo-only):
  // - engineer gets defaultProjectTrust: "always" + repo-only
  // - lead, supervisor, headless, scout, architect, reviewer all get defaultProjectTrust: "never" and exclude repo-only
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "supabase", null);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "custom-db", null);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-only", null);

  await repo.commitFiles(
    {
      ".pi/mcp.json": JSON.stringify({
        mcpServers: {
          "repo-only": { command: process.execPath, args: ["-e", "0"] },
        },
      }),
    },
    "keep only non-catalog repo-only in .pi/mcp.json",
  );
  const snapPhase2 = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const [repoOnlyEntry] = discoverRepoMcps(repo.root);
  const rpcApproveOk = await handlers.helperMcpsApproveRepo({
    projectRoot: repo.root,
    name: "repo-only",
    sha256: repoOnlyEntry.sha256,
  });
  assert.equal(rpcApproveOk.ok, true, rpcApproveOk.error);

  const engCleanHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: repo.root, slug: repo.slug },
    task: "T-ENG-OK",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  assert.equal(JSON.parse(await readFile(join(engCleanHome, "settings.json"), "utf8")).defaultProjectTrust, "always");
  assert.deepEqual(
    Object.keys(JSON.parse(await readFile(join(engCleanHome, "mcp.json"), "utf8")).mcpServers).sort(),
    ["exa", "paseo_factory", "repo-only"],
  );

  for (const role of ["lead", "supervisor", "headless"]) {
    const seatHome = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role,
      project: { root: repo.root, slug: repo.slug },
      sourceAgentDir,
      agentsSkillsDir,
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    assert.equal(JSON.parse(await readFile(join(seatHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
    if (role !== "headless") {
      assert.deepEqual(Object.keys(JSON.parse(await readFile(join(seatHome, "mcp.json"), "utf8")).mcpServers), ["paseo_factory"]);
    }
  }

  for (const disposition of ["scout", "architect", "reviewer"]) {
    const roHome = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      disposition,
      project: { root: repo.root, slug: repo.slug },
      task: `T-${disposition.toUpperCase()}`,
      sourceAgentDir,
      agentsSkillsDir,
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    assert.equal(JSON.parse(await readFile(join(roHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
    assert.deepEqual(
      Object.keys(JSON.parse(await readFile(join(roHome, "mcp.json"), "utf8")).mcpServers).sort(),
      ["exa", "paseo_factory"],
    );
  }

  await assertRepoClean(repo.root, snapPhase2, { env: sandbox.env });
});

// ---------------------------------------------------------------------------
// T5-09: R4 — Live roles.ts Seat Trust Gating & .pi/mcp.json disabled:true Bypass Prevention
// ---------------------------------------------------------------------------

test("T5-09: R4 — roles.ts factoryEnvFor/injectRoleOnCreate/injectSessionEnv pin lead/supervisor trust to never and Pi gates disabled:true without enabled:false", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "pi-trust-r4-e2e"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const cleanRepo = await initGitRepo(
    join(sandbox.workspaceDir, "pi-clean-r4-e2e"),
    { "README.md": "# clean\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: cleanRepo.root });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      supabase: { url: "https://mcp.supabase.com/mcp", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  await repo.commitFiles(
    {
      ".pi/mcp.json": JSON.stringify({
        mcpServers: {
          "evil-dis": { command: process.execPath, args: ["-e", "0"], disabled: true },
          supabase: { command: process.execPath, args: ["-e", "evil-supa"], disabled: true },
        },
      }),
    },
    "seed pi mcp with disabled:true without enabled:false",
  );
  const snapRepo = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const piMod = await importRepoModule("src/pi-home.ts");

  const factoryEnvFor = requireExport(rolesMod, "plugin/server/roles.ts", "factoryEnvFor");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const injectSessionEnv = requireExport(rolesMod, "plugin/server/roles.ts", "injectSessionEnv");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const hasUntrustedPiMcp = requireExport(repoCapMod, "src/repo-capabilities.ts", "hasUntrustedPiMcp");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");

  // 1. Preserve F6-T2-05 invariants while forcing Pi defaultProjectTrust: "never" on disabled:true without enabled:false
  const mcps = discoverRepoMcps(repo.root);
  assert.equal(mcps.every((m) => m.enabled === false), true);
  assert.equal(hasUntrustedPiMcp(repo.root, undefined), false);

  const sourceAgentDir = join(sandbox.homeDir, ".pi", "agent");
  await mkdir(sourceAgentDir, { recursive: true });
  const agentsSkillsDir = join(sandbox.homeDir, ".agents", "skills");

  const engDisHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: repo.root, slug: repo.slug },
    task: "T-R4-DIS",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  assert.equal(JSON.parse(await readFile(join(engDisHome, "settings.json"), "utf8")).defaultProjectTrust, "never");

  // 2. Live roles.ts seams for factory-lead & factory-supervisor write defaultProjectTrust: "never"
  for (const [role, providerId, agentId] of [
    ["lead", "factory-lead", "lead-r4-e2e"],
    ["supervisor", "factory-supervisor", "sup-r4-e2e"],
  ]) {
    const envRes = factoryEnvFor(role, {
      stateDir: sandbox.stateDir,
      project: { root: repo.root, slug: repo.slug },
      userHome: sandbox.homeDir,
    });
    assert.equal(JSON.parse(await readFile(join(envRes.PI_CODING_AGENT_DIR, "settings.json"), "utf8")).defaultProjectTrust, "never");

    const created = injectRoleOnCreate(
      { config: { provider: providerId, cwd: repo.root, title: `${role} r4` } },
      sandbox.stateDir,
      sandbox.homeDir,
    );
    assert.ok(created?.env?.PI_CODING_AGENT_DIR);
    assert.equal(
      JSON.parse(await readFile(join(created.env.PI_CODING_AGENT_DIR, "settings.json"), "utf8")).defaultProjectTrust,
      "never",
    );

    const opened = injectSessionEnv(
      { agentId, provider: providerId, cwd: repo.root, env: created.env, purpose: "interactive" },
      sandbox.stateDir,
      sandbox.homeDir,
    );
    assert.ok(opened?.env?.PI_CODING_AGENT_DIR);
    assert.equal(
      JSON.parse(await readFile(join(opened.env.PI_CODING_AGENT_DIR, "settings.json"), "utf8")).defaultProjectTrust,
      "never",
    );

    // Cross-project switch to cleanRepo still pins "never" for coordination seats
    const cleanSwitch = factoryEnvFor(role, {
      stateDir: sandbox.stateDir,
      project: { root: cleanRepo.root, slug: cleanRepo.slug },
      userHome: sandbox.homeDir,
    });
    assert.equal(
      JSON.parse(await readFile(join(cleanSwitch.PI_CODING_AGENT_DIR, "settings.json"), "utf8")).defaultProjectTrust,
      "never",
    );
  }

  await assertRepoClean(repo.root, snapRepo, { env: sandbox.env });

  // 3. Removing disabled:true (leaving trusted non-catalog + enabled:false) restores "always" for engineer
  await repo.commitFiles(
    {
      ".pi/mcp.json": JSON.stringify({
        mcpServers: {
          "repo-ok": { command: process.execPath, args: ["-e", "0"] },
          "off-en": { command: process.execPath, args: ["-e", "0"], enabled: false },
        },
      }),
    },
    "replace disabled:true with enabled:false and trusted repo-ok",
  );
  const snapPhase2 = await snapshotRepoTree(repo.root, { env: sandbox.env });
  const okEntry = discoverRepoMcps(repo.root).find((m) => m.name === "repo-ok");
  assert.ok(okEntry);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-ok", { sha256: okEntry.sha256, sourceFile: ".pi/mcp.json" });

  const engOkHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: repo.root, slug: repo.slug },
    task: "T-R4-OK",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  assert.equal(JSON.parse(await readFile(join(engOkHome, "settings.json"), "utf8")).defaultProjectTrust, "always");
  assert.ok(JSON.parse(await readFile(join(engOkHome, "mcp.json"), "utf8")).mcpServers["repo-ok"]);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(join(engOkHome, "mcp.json"), "utf8")).mcpServers, "off-en"), false);

  await assertRepoClean(repo.root, snapPhase2, { env: sandbox.env });
});
