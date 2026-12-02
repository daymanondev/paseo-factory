/**
 * ADR 0080 E2E Suite — Tier 4: Real-World End-to-End Scenarios (`Scenario 1`..`Scenario 11`)
 *
 * Exercises multi-feature end-to-end user journeys matching
 * TEST_INFRA.md § Real-World Application Scenarios (Tier 4) 1:1.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, cp, mkdir, readFile, readlink, realpath, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { createElement } from "react";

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

function getExtraArgValue(extraArgs, flagName) {
  const bare = flagName.replace(/^--/, "");
  if (extraArgs && typeof extraArgs === "object" && !Array.isArray(extraArgs)) {
    return extraArgs[flagName] ?? extraArgs[bare];
  }
  if (Array.isArray(extraArgs)) {
    const idx = extraArgs.findIndex((item) => item === flagName || item === bare);
    if (idx !== -1 && idx + 1 < extraArgs.length) return extraArgs[idx + 1];
    const eq = extraArgs.find((item) => typeof item === "string" && item.startsWith(`${flagName}=`));
    if (eq) return eq.slice(flagName.length + 1);
  }
  return undefined;
}

function hasDisabledCodexSkill(providerOptions, skillName) {
  const candidates = [
    providerOptions?.skills?.config,
    providerOptions?.config?.skills?.config,
  ];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.enabled !== false) continue;
      if (
        entry.name === skillName ||
        (typeof entry.path === "string" && entry.path.includes(skillName))
      ) {
        return true;
      }
    }
  }
  const extra = providerOptions?.extraArgs;
  const tokens = Array.isArray(extra)
    ? extra
    : extra && typeof extra === "object"
      ? Object.entries(extra).flatMap(([k, v]) => (v === null ? [k] : [k, String(v)]))
      : [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = String(tokens[i]);
    const val = tok === "-c" || tok === "--config" ? String(tokens[i + 1] ?? "") : tok;
    if (val.includes("skills.config") && val.includes(skillName) && /enabled\s*[:=]\s*false/.test(val)) {
      return true;
    }
  }
  return false;
}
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
  runAgyPreToolHook,
  seedRepoCapabilities,
  seedUserHelperMcps,
  snapshotRepoTree,
  testTheme,
} from "./helpers.mjs";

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

function makeSnapshotView(projectRoot, projectSlug, overrides = {}) {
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
    kpis: { running: 0, needsHuman: 0, openTasks: 0, greenClaims: 0, redClaims: 0, sessions: 0 },
    agents: [],
    providers: [],
    supervisor: null,
    lead: null,
    daemonError: null,
    project: { root: projectRoot, slug: projectSlug, name: basename(projectRoot), missingRoot: false },
    corePlugin: { id: "paseo-factory", title: "Factory Core", status: "running", enabled: true },
    companions: [],
    companionTools: [],
    pluginsCheckedAt: null,
    vault: { configured: false, ghAuthenticated: false, historyImports: [], hydratedApps: [] },
    profiles: [],
    activeProfileId: null,
    activeProfileModified: false,
    hasProjectLaneOverride: false,
    panel: makePanelFixture({ name: basename(projectRoot) }),
    ...overrides,
  };
}

async function seedGlobalSkills(homeDir, entries) {
  const skillsDir = join(homeDir, ".agents", "skills");
  const lockSkills = {};
  for (const item of entries) {
    const name = typeof item === "string" ? item : item.name;
    const content =
      typeof item === "string"
        ? `---\nname: ${name}\ndescription: Global skill ${name}\n---\n# GLOBAL_${name}\n`
        : item.content;
    const dir = join(skillsDir, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), content, "utf8");
    lockSkills[name] = {
      source: "factory-skills-pack",
      sourceType: "github",
      sourceUrl: "https://github.com/example/skills",
      skillPath: name,
    };
  }
  await writeFile(
    join(homeDir, ".agents", ".skill-lock.json"),
    `${JSON.stringify({ version: 3, skills: lockSkills }, null, 2)}\n`,
    "utf8",
  );
  return skillsDir;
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

test("Scenario 1 [#1,#2,#3,#8,#9,#10,#11,#12,#16,#17,#18,#19,#20]: Multi-Project Isolation & Zero Bleed (Expo+Supabase vs Python CLI)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const agentsSkillsDir = await seedGlobalSkills(sandbox.homeDir, ["tdd", "diagnosing-bugs", "codebase-design"]);

  const mobileRepo = await initGitRepo(join(sandbox.workspaceDir, "mobile-app"), { "README.md": "# mobile\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(mobileRepo.root, {
    packageJson: { name: "mobile-app", dependencies: { expo: "~53.0.0", "@supabase/supabase-js": "^2.0.0" } },
    files: { "app.json": JSON.stringify({ expo: { name: "mobile-app" } }) },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: mobileRepo.root });

  const pyRepo = await initGitRepo(join(sandbox.workspaceDir, "py-cli"), { "pyproject.toml": "[project]\nname='py-cli'\n" }, "init", { env: sandbox.env });
  await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      context7: { url: "https://mcp.context7.com/mcp" },
      "expo-mcp": {
        url: "https://mcp.expo.dev/mcp",
        oauthBundle: { serverUrl: "https://mcp.expo.dev/mcp", origin: "factory", tokens: { accessToken: "expo-at", expiresAt: Math.floor(Date.now() / 1000) + 3600 } },
      },
      supabase: { url: "https://mcp.supabase.com/mcp", staticBearerToken: "supa-tok" },
      "notion-mcp-server": { url: "https://mcp.notion.com/mcp", staticBearerToken: "not-tok", overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const detectProjectHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "detectProjectHelperMcps");
  const mobileDetected = detectProjectHelperMcps(mobileRepo.root);
  const pyDetected = detectProjectHelperMcps(pyRepo.root);
  assert.ok(mobileDetected.includes("expo-mcp") && mobileDetected.includes("supabase"));
  assert.equal(pyDetected.includes("expo-mcp"), false);
  assert.equal(pyDetected.includes("supabase"), false);
  assert.equal(mobileDetected.includes("notion-mcp-server"), false);
  assert.equal(pyDetected.includes("notion-mcp-server"), false);

  const piHomeMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piHomeMod, "src/pi-home.ts", "provisionPiAgentHome");
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const agyMod = await importRepoModule("src/agy-home.ts");
  const provisionAgyPlugin = requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin");
  const corrMod = await importRepoModule("src/correlations.ts");
  const CorrelationRegistry = requireExport(corrMod, "src/correlations.ts", "CorrelationRegistry");
  const factoryMod = await importRepoModule("src/factory.ts");
  const createFactory = requireExport(factoryMod, "src/factory.ts", "createFactory");
  const projectMod = await importRepoModule("src/project.ts");
  const projectStateDir = requireExport(projectMod, "src/project.ts", "projectStateDir");

  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
  provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });

  // Provision Pi, Claude, Codex, and Agy hook across both projects simultaneously.
  for (const [repoObj, taskId] of [
    [mobileRepo, "T-MOB"],
    [pyRepo, "T-PY"],
  ]) {
    createFactory({ stateDir: projectStateDir(sandbox.stateDir, repoObj.slug), eyeCliProbe: () => false }).ledger.append({
      event: "contract_set",
      task: taskId,
      workspace: repoObj.root,
      gate: "true",
      disposition: "engineer",
      base: repoObj.initialSha,
      scope: ["src"],
      description: "Engineer task",
    });
  }

  const piSource = join(sandbox.homeDir, ".pi", "agent");
  const piMobileHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: mobileRepo.root, slug: mobileRepo.slug },
    task: "T-MOB",
    disposition: "engineer",
    sourceAgentDir: piSource,
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: piSource },
  });
  const piPyHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: pyRepo.root, slug: pyRepo.slug },
    task: "T-PY",
    disposition: "engineer",
    sourceAgentDir: piSource,
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: piSource },
  });

  const piMobileMcps = JSON.parse(await readFile(join(piMobileHome, "mcp.json"), "utf8")).mcpServers;
  const piPyMcps = JSON.parse(await readFile(join(piPyHome, "mcp.json"), "utf8")).mcpServers;
  assert.ok("expo-mcp" in piMobileMcps && "supabase" in piMobileMcps);
  assert.equal("expo-mcp" in piPyMcps, false);
  assert.equal("supabase" in piPyMcps, false);
  assert.equal("notion-mcp-server" in piPyMcps, false);

  const wtPy = join(projectStateDir(sandbox.stateDir, pyRepo.slug), "worktrees", "T-PY");
  await mkdir(wtPy, { recursive: true });
  for (const provider of ["claude/claude-sonnet-4-5", "codex/gpt-5.3-codex"]) {
    const pyPeer = injectRoleOnCreate({ config: { provider, cwd: wtPy } }, sandbox.stateDir, sandbox.homeDir);
    assert.equal("supabase" in pyPeer.config.mcpServers, false, `${provider} leaked supabase to py-cli`);
    assert.equal("expo-mcp" in pyPeer.config.mcpServers, false, `${provider} leaked expo-mcp to py-cli`);
  }

  // Lead rosters are strictly scoped to each Project.
  const leadMobile = injectRoleOnCreate({ config: { provider: "pi/zcode/glm-5.3", cwd: mobileRepo.root, title: "Lead" }, labels: { seat: "lead" } }, sandbox.stateDir, sandbox.homeDir);
  const leadPy = injectRoleOnCreate({ config: { provider: "pi/zcode/glm-5.3", cwd: pyRepo.root, title: "Lead" }, labels: { seat: "lead" } }, sandbox.stateDir, sandbox.homeDir);
  const extractHelperRosterLines = (prompt) => {
    const start = prompt.indexOf("Available Peer Helper MCPs:");
    if (start === -1) return "";
    const after = prompt.slice(start);
    const end = after.indexOf("\nAntigravity seats:");
    return end === -1 ? after : after.slice(0, end);
  };
  const mobileRoster = extractHelperRosterLines(leadMobile.config.systemPrompt ?? "");
  const pyRoster = extractHelperRosterLines(leadPy.config.systemPrompt ?? "");
  assert.match(mobileRoster, /^supabase\s+\[/m);
  assert.match(mobileRoster, /^expo-mcp\s+\[/m);
  assert.doesNotMatch(pyRoster, /^supabase\s+\[/m);
  assert.doesNotMatch(pyRoster, /^expo-mcp\s+\[/m);
  assert.doesNotMatch(pyRoster, /^notion-mcp-server\s+\[/m);
  assert.doesNotMatch(pyRoster, /\bsupabase\b/);
  assert.doesNotMatch(pyRoster, /\bexpo-mcp\b/);
  assert.match(pyRoster, /^exa\s+\[/m);
  assert.match(pyRoster, /^context7\s+\[/m);

  // Antigravity hook denies supabase and expo-mcp on py-cli.
  const pyCorr = new CorrelationRegistry(sandbox.stateDir).issue({ role: "agent", projectSlug: pyRepo.slug, projectRoot: pyRepo.root, task: "T-PY" }).correlationId;
  const agyDenySupa = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_supabase", ToolName: "execute_sql" } },
    { sandbox, seat: "agent", correlation: pyCorr, projectSlug: pyRepo.slug, projectRoot: pyRepo.root, task: "T-PY", agyPluginsDir },
  );
  assert.equal(agyDenySupa.decision, "deny");

  // Surface views differ cleanly; toggling notion-mcp-server on py-cli leaves mobile-app unaffected.
  const daemon = createFourProviderMockDaemon();
  const { handlers } = await createSurfaceContext(sandbox, daemon, t);
  const setProjFn = requireExport(handlers, "plugin/server/surface-rpc.ts", "helperMcpsSetProject");
  const setRes = await setProjFn({ projectRoot: pyRepo.root, name: "notion-mcp-server", enabled: true });
  assert.equal(setRes.ok, true);

  const snapPy = await handlers.snapshot({ projectRoot: pyRepo.root });
  const snapMobile = await handlers.snapshot({ projectRoot: mobileRepo.root });
  assert.equal(snapPy.view.projectHelperMcpsExplicit, true);
  assert.equal(snapPy.view.projectHelperMcps.find((m) => m.name === "notion-mcp-server")?.enabled, true);
  assert.equal(snapMobile.view.projectHelperMcpsExplicit, false);
  assert.equal(snapMobile.view.projectHelperMcps.find((m) => m.name === "notion-mcp-server")?.enabled, false);
});

test("Scenario 2 [#3,#7,#8,#9,#10,#11,#12]: Disposition Least-Privilege Matrix Across All 4 Providers", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const agentsSkillsDir = await seedGlobalSkills(sandbox.homeDir, ["tdd", "diagnosing-bugs", "codebase-design"]);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "disp-matrix"), { "README.md": "# m\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "disp-matrix", dependencies: { firebase: "^11.0.0", vite: "^6.0.0" } },
    files: { "firebase.json": "{}\n", "index.html": "<!doctype html>\n" },
    mcpJson: { "deploy-cli": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const writeProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "writeProjectSettings");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");

  writeProjectSettings(sandbox.stateDir, repo.slug, {
    schemaVersion: 1,
    revision: 1,
    openDesignLink: { projectId: "od-1", projectName: "Matrix UI", linkedAt: "2026-12-02T00:00:00Z" },
  });
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "deploy-cli", {
    sha256: discoverRepoMcps(repo.root)[0].sha256,
    sourceFile: ".mcp.json",
  });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      context7: { url: "https://mcp.context7.com/mcp" },
      "zai-vision": { command: process.execPath, args: ["-e", "0"] },
      "sequential-thinking": { command: process.execPath, args: ["-e", "0"] },
      "open-design": { command: process.execPath, args: ["-e", "0"] },
      firebase: { command: process.execPath, args: ["-e", "0"] },
      "chrome-devtools-mcp": { command: process.execPath, args: ["-e", "0"] },
    },
    { stateDir: sandbox.stateDir },
  );

  const factoryMod = await importRepoModule("src/factory.ts");
  const createFactory = requireExport(factoryMod, "src/factory.ts", "createFactory");
  const projectMod = await importRepoModule("src/project.ts");
  const projectStateDir = requireExport(projectMod, "src/project.ts", "projectStateDir");
  const projFactory = createFactory({ stateDir: projectStateDir(sandbox.stateDir, repo.slug), eyeCliProbe: () => false });

  const piHomeMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piHomeMod, "src/pi-home.ts", "provisionPiAgentHome");
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const agyMod = await importRepoModule("src/agy-home.ts");
  const provisionAgyPlugin = requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin");
  const corrMod = await importRepoModule("src/correlations.ts");
  const CorrelationRegistry = requireExport(corrMod, "src/correlations.ts", "CorrelationRegistry");

  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
  provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });
  const corr = new CorrelationRegistry(sandbox.stateDir);
  const piSource = join(sandbox.homeDir, ".pi", "agent");

  const expectedReadOnly = ["context7", "exa", "open-design", "paseo_factory", "sequential-thinking", "zai-vision"];
  const expectedEngineer = [...expectedReadOnly, "chrome-devtools-mcp", "deploy-cli", "firebase"].sort();

  for (const disp of ["engineer", "scout", "architect", "reviewer"]) {
    const taskId = `T-${disp.toUpperCase()}`;
    projFactory.ledger.append({
      event: "contract_set",
      task: taskId,
      workspace: repo.root,
      gate: "true",
      disposition: disp,
      base: repo.initialSha,
      scope: ["src"],
      description: `${disp} task`,
    });
    const wt = join(projectStateDir(sandbox.stateDir, repo.slug), "worktrees", taskId);
    await mkdir(wt, { recursive: true });

    const piHome = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      project: { root: repo.root, slug: repo.slug },
      task: taskId,
      disposition: disp,
      sourceAgentDir: piSource,
      agentsSkillsDir,
      helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: piSource },
    });
    const piMcps = Object.keys(JSON.parse(await readFile(join(piHome, "mcp.json"), "utf8")).mcpServers).sort();
    assert.deepEqual(piMcps, disp === "engineer" ? expectedEngineer : expectedReadOnly);

    for (const provider of ["claude/claude-sonnet-4-5", "codex/gpt-5.3-codex"]) {
      const res = injectRoleOnCreate({ config: { provider, cwd: wt } }, sandbox.stateDir, sandbox.homeDir);
      assert.deepEqual(Object.keys(res.config.mcpServers).sort(), disp === "engineer" ? expectedEngineer : expectedReadOnly);
    }

    const piCreated = injectRoleOnCreate(
      { config: { provider: "pi/zcode/glm-5.3", cwd: wt, title: taskId } },
      sandbox.stateDir,
      sandbox.homeDir,
    );
    assert.ok(piCreated?.env?.PI_CODING_AGENT_DIR, `expected PI_CODING_AGENT_DIR for ${disp}`);
    const piCreatedMcps = Object.keys(
      JSON.parse(await readFile(join(piCreated.env.PI_CODING_AGENT_DIR, "mcp.json"), "utf8")).mcpServers,
    ).sort();
    assert.deepEqual(
      piCreatedMcps,
      disp === "engineer" ? expectedEngineer : expectedReadOnly,
      `injectRoleOnCreate -> factoryEnvFor Pi mcp.json mismatch for ${disp}`,
    );

    const cid = corr.issue({ role: "agent", projectSlug: repo.slug, projectRoot: repo.root, task: taskId }).correlationId;
    const fbRes = await runAgyPreToolHook(
      { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_firebase", ToolName: "get_project" } },
      { sandbox, seat: "agent", correlation: cid, projectSlug: repo.slug, projectRoot: repo.root, task: taskId, agyPluginsDir },
    );
    assert.equal(fbRes.decision, disp === "engineer" ? "allow" : "deny");
    const exaRes = await runAgyPreToolHook(
      { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_exa", ToolName: "web_search_exa" } },
      { sandbox, seat: "agent", correlation: cid, projectSlug: repo.slug, projectRoot: repo.root, task: taskId, agyPluginsDir },
    );
    assert.equal(exaRes.decision, "allow");
  }

  for (const seat of ["supervisor", "lead"]) {
    const res = injectRoleOnCreate(
      { config: { provider: "claude/claude-sonnet-4-5", cwd: repo.root, title: seat === "supervisor" ? "Supervisor" : "Lead" }, labels: { seat } },
      sandbox.stateDir,
      sandbox.homeDir,
    );
    assert.deepEqual(Object.keys(res.config.mcpServers), ["paseo_factory"]);
    const hookDeny = await runAgyPreToolHook(
      { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_exa", ToolName: "web_search_exa" } },
      { sandbox, seat, projectSlug: repo.slug, projectRoot: repo.root, agyPluginsDir },
    );
    assert.equal(hookDeny.decision, "deny");
  }
});

test("Scenario 3 [#4,#5,#8,#9,#10,#11,#16,#21]: Read-Only Repo Skill Discovery, Symlink Escape Defense & Cross-Provider Fencing", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const agentsSkillsDir = await seedGlobalSkills(sandbox.homeDir, ["tdd", "codebase-design", "domain-modeling", "unrelated-global"]);
  const outsideSecret = join(sandbox.rootDir, "outside-secret");
  await mkdir(outsideSecret, { recursive: true });
  await writeFile(join(outsideSecret, "SKILL.md"), "# SECRET\n", "utf8");

  const repo = await initGitRepo(join(sandbox.workspaceDir, "skills-fence"), { "README.md": "# s\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "api-design", source: "claude" },
      { name: "db-migrate", source: "agents" },
      { name: "cli-pack", source: "codex" },
    ],
    files: {
      "extra/perf/SKILL.md": "---\nname: perf\n---\n# perf\n",
    },
    skillsJson: {
      skills: [
        { name: "perf", path: "./extra/perf" },
        { name: "bad-escape", path: "../../outside-secret" },
      ],
    },
    symlinks: [
      { linkPath: ".claude/skills/escape-outside", targetPath: "../../outside-secret" },
      { linkPath: ".agents/skills/cycle/sub", targetPath: ".." },
    ],
  });
  await writeFile(join(repo.root, ".agents", "skills", "cycle", "SKILL.md"), "# cycle\n", "utf8");
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  const snapBefore = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoSkills = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoSkills");
  const hubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(hubMod, "src/skill-hub.ts", "inspectSkillHub");

  const discoveredNames = discoverRepoSkills(repo.root).map((s) => s.name).sort();
  assert.deepEqual(discoveredNames, ["api-design", "cli-pack", "db-migrate", "perf"]);

  const hub = inspectSkillHub({ stateDir: sandbox.stateDir, projectRoot: repo.root, userHome: sandbox.homeDir });
  for (const name of ["api-design", "cli-pack", "db-migrate", "perf"]) {
    assert.equal(hub.installedSkills.find((s) => s.name === name)?.origin, "repo");
  }

  // Pi, Claude, Codex, and Agy allow the 4 repo skills for Peer, block unrelated-global, and pin Lead.
  const piHomeMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piHomeMod, "src/pi-home.ts", "provisionPiAgentHome");
  const piPeerHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-SK",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: join(sandbox.homeDir, ".pi", "agent") },
  });
  const piSettings = JSON.parse(await readFile(join(piPeerHome, "settings.json"), "utf8"));
  assert.ok(piSettings.skills.some((s) => s.includes("api-design")));
  assert.equal(piSettings.skills.some((s) => s.includes("unrelated-global")), false);

  const projectMod = await importRepoModule("src/project.ts");
  const projectStateDir = requireExport(projectMod, "src/project.ts", "projectStateDir");
  const wt = join(projectStateDir(sandbox.stateDir, repo.slug), "worktrees", "T-SK");
  await mkdir(wt, { recursive: true });

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const claudePeer = injectRoleOnCreate({ config: { provider: "claude/claude-sonnet-4-5", cwd: wt } }, sandbox.stateDir, sandbox.homeDir);
  const pluginDir = getExtraArgValue(claudePeer.config.providerOptions?.extraArgs, "--plugin-dir");
  assert.ok(typeof pluginDir === "string");
  await access(join(pluginDir, "skills", "api-design"));
  await assert.rejects(() => access(join(pluginDir, "skills", "unrelated-global")), { code: "ENOENT" });

  const codexPeer = injectRoleOnCreate({ config: { provider: "codex/gpt-5.3-codex", cwd: wt } }, sandbox.stateDir, sandbox.homeDir);
  assert.match(codexPeer.config.systemPrompt ?? "", /api-design/);
  assert.equal(
    hasDisabledCodexSkill(codexPeer.config.providerOptions, "unrelated-global"),
    true,
    `expected unrelated-global disabled via Codex skills.config (enabled: false), got ${JSON.stringify(codexPeer.config.providerOptions)}`,
  );
  assert.equal(hasDisabledCodexSkill(codexPeer.config.providerOptions, "api-design"), false);

  // Agy read_file blocks unrelated-global/SKILL.md and allows repo api-design/SKILL.md.
  const agyAllow = await runAgyPreToolHook(
    { name: "read_file", args: { Path: join(repo.root, ".claude", "skills", "api-design", "SKILL.md") } },
    { sandbox, seat: "agent", projectSlug: repo.slug, projectRoot: repo.root, task: "T-SK" },
  );
  assert.equal(agyAllow.decision, "allow");
  const agyDeny = await runAgyPreToolHook(
    { name: "read_file", args: { Path: join(sandbox.homeDir, ".agents", "skills", "unrelated-global", "SKILL.md") } },
    { sandbox, seat: "agent", projectSlug: repo.slug, projectRoot: repo.root, task: "T-SK" },
  );
  assert.equal(agyDeny.decision, "deny");

  // SkillHubCard renders Repo badge for all 4 valid repo skills.
  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx", {
    platformOs: "web",
    workspaceRoot: repo.root,
    fresh: true,
  });
  const hubHtml = await renderClientMarkup(createElement(SkillHubCard, { theme: testTheme, hub, busy: false, defaultOpen: true }));
  for (const name of ["api-design", "cli-pack", "db-migrate", "perf"]) {
    assert.equal(hasTestId(hubHtml, `skill-hub-repo-badge-${name}`), true, `missing repo badge for ${name}`);
  }

  await assertRepoClean(repo.root, snapBefore, { env: sandbox.env });
});

test("Scenario 4 [#1,#6,#7,#8,#11,#13,#14,#17,#20]: Repo .mcp.json/.pi/mcp.json SHA-256 Trust Gate Lifecycle & git pull Drift", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const agentsSkillsDir = await seedGlobalSkills(sandbox.homeDir, ["tdd", "codebase-design"]);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "trust-lifecycle"), { "README.md": "# t\n" }, "init", { env: sandbox.env });
  await repo.commitFiles({
    ".mcp.json": JSON.stringify({ mcpServers: { "db-migrate": { command: process.execPath, args: ["-e", "1"] } } }, null, 2),
    ".pi/mcp.json": JSON.stringify({ mcpServers: { "pi-local": { command: process.execPath, args: ["-e", "1"] } } }, null, 2),
  }, "add repo mcps");
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  const snapCommitted = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const piHomeMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piHomeMod, "src/pi-home.ts", "provisionPiAgentHome");
  const agyMod = await importRepoModule("src/agy-home.ts");
  const provisionAgyPlugin = requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin");
  const agyHelperMcpServerName = requireExport(agyMod, "src/agy-home.ts", "agyHelperMcpServerName");
  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");

  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
  provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });
  const dbMigrateAgyName = agyHelperMcpServerName("db-migrate");
  assert.equal(dbMigrateAgyName, "paseo-factory_helper_db-migrate");

  const initialMcps = discoverRepoMcps(repo.root);
  const shaDb1 = initialMcps.find((m) => m.name === "db-migrate").sha256;
  const shaPi1 = initialMcps.find((m) => m.name === "pi-local").sha256;

  // 1) Initial untrusted state: Pi pins defaultProjectTrust=never & omits both; hook denies.
  const piHome1 = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-01",
    disposition: "engineer",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: join(sandbox.homeDir, ".pi", "agent") },
  });
  assert.equal(JSON.parse(await readFile(join(piHome1, "settings.json"), "utf8")).defaultProjectTrust, "never");
  assert.equal("db-migrate" in JSON.parse(await readFile(join(piHome1, "mcp.json"), "utf8")).mcpServers, false);

  const hookDenyInitial = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: dbMigrateAgyName, ToolName: "migrate" } },
    { sandbox, seat: "agent", projectSlug: repo.slug, projectRoot: repo.root, task: "T-01", agyPluginsDir },
  );
  assert.equal(hookDenyInitial.decision, "deny");

  // 2) Supervisor proposes approve_repo_mcp for db-migrate -> Owner approves via setupProposalApprove, and pi-local via Surface RPC.
  const daemon = createFourProviderMockDaemon();
  const { handlers } = await createSurfaceContext(sandbox, daemon, t);
  const setupDeps = await makeSetupRunnerDeps(sandbox, t);
  const proposal = await executeFactorySetup(
    setupDeps,
    { slug: repo.slug, root: repo.root },
    { actions: [{ kind: "approve_repo_mcp", name: "db-migrate", sha256: shaDb1 }], reason: "Approve db-migrate" },
  );
  assert.equal(proposal.tier, 2);
  const approvedProp = await handlers.setupProposalApprove({ projectRoot: repo.root, proposalId: proposal.proposalId });
  assert.equal(approvedProp.ok, true);

  const approveRpc = requireExport(handlers, "plugin/server/surface-rpc.ts", "helperMcpsApproveRepo");
  const approvedPi = await approveRpc({ projectRoot: repo.root, name: "pi-local", sha256: shaPi1 });
  assert.equal(approvedPi.ok, true);

  const piHome2 = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-01",
    disposition: "engineer",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: join(sandbox.homeDir, ".pi", "agent") },
  });
  const piMcps2 = JSON.parse(await readFile(join(piHome2, "mcp.json"), "utf8")).mcpServers;
  assert.ok("db-migrate" in piMcps2 && "pi-local" in piMcps2);
  assert.equal(JSON.parse(await readFile(join(piHome2, "settings.json"), "utf8")).defaultProjectTrust, "always");

  await assertRepoClean(repo.root, snapCommitted, { env: sandbox.env });

  // 3) Simulate git pull drift on .mcp.json -> db-migrate automatically blocked, stale approve fails, new SHA succeeds.
  await repo.commitFiles({
    ".mcp.json": JSON.stringify({ mcpServers: { "db-migrate": { command: process.execPath, args: ["-e", "2"] } } }, null, 2),
  }, "git pull drift");
  const snapPostPull = await snapshotRepoTree(repo.root, { env: sandbox.env });
  const shaDb2 = discoverRepoMcps(repo.root).find((m) => m.name === "db-migrate").sha256;
  assert.notEqual(shaDb2, shaDb1);

  const piHome3 = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-01",
    disposition: "engineer",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: join(sandbox.homeDir, ".pi", "agent") },
  });
  assert.equal("db-migrate" in JSON.parse(await readFile(join(piHome3, "mcp.json"), "utf8")).mcpServers, false);

  const staleApprove = await approveRpc({ projectRoot: repo.root, name: "db-migrate", sha256: shaDb1 });
  assert.equal(staleApprove.ok, false);

  const freshApprove = await approveRpc({ projectRoot: repo.root, name: "db-migrate", sha256: shaDb2 });
  assert.equal(freshApprove.ok, true);
  await assertRepoClean(repo.root, snapPostPull, { env: sandbox.env });
});

test("Scenario 5 [#1,#13,#14,#15,#17]: Supervisor Tiered Setup + Private Vault Multi-Host Sync Boundary", async (t) => {
  const hostA = await createE2ESandbox(t, { prefix: "e2e-adr0080-s5-a-" });
  const hostB = await createE2ESandbox(t, { prefix: "e2e-adr0080-s5-b-" });

  const files = {
    "package.json": JSON.stringify({ name: "multi-host", dependencies: { expo: "~53.0.0", "@supabase/supabase-js": "^2.0.0" } }),
    ".mcp.json": JSON.stringify({ mcpServers: { "repo-tool": { command: process.execPath, args: ["-e", "0"] } } }),
  };
  const repoA = await initGitRepo(join(hostA.workspaceDir, "multi-host"), files, "init", { env: hostA.env });
  await repoA.git(["remote", "add", "origin", "https://github.com/acme/multi-host.git"]);
  const repoB = await initGitRepo(join(hostB.workspaceDir, "multi-host"), files, "init", { env: hostB.env });
  await repoB.git(["remote", "add", "origin", "https://github.com/acme/multi-host.git"]);
  assert.notEqual(repoA.slug, repoB.slug);

  await registerProjectInState(hostA.stateDir, { workspace: repoA.root });
  await registerProjectInState(hostB.stateDir, { workspace: repoB.root });

  await seedUserHelperMcps(
    hostA.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      supabase: { url: "https://mcp.supabase.com/mcp", staticBearerToken: "supa-a", overrideEnabled: true },
    },
    { stateDir: hostA.stateDir },
  );

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setProjectSkillPacks = requireExport(settingsMod, "src/project-settings.ts", "setProjectSkillPacks");
  const setProjectReleaseSettings = requireExport(settingsMod, "src/project-settings.ts", "setProjectReleaseSettings");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  setProjectSkillPacks(hostA.stateDir, repoA.slug, ["expo"]);
  setProjectReleaseSettings(hostB.stateDir, repoB.slug, { mode: "on-request" });

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const repoSha = discoverRepoMcps(repoA.root)[0].sha256;

  const depsA = await makeSetupRunnerDeps(hostA, t);
  const t1 = await executeFactorySetup(
    depsA,
    { slug: repoA.slug, root: repoA.root },
    {
      actions: [
        { kind: "set_project_helper_mcp", name: "exa", enabled: true },
        { kind: "set_project_helper_mcp", name: "supabase", enabled: true },
      ],
      reason: "Enable project helpers",
    },
  );
  assert.equal(t1.ok, true);
  assert.equal(t1.tier, 1);

  const t2 = await executeFactorySetup(
    depsA,
    { slug: repoA.slug, root: repoA.root },
    { actions: [{ kind: "approve_repo_mcp", name: "repo-tool", sha256: repoSha }], reason: "Approve repo-tool on Host A" },
  );
  assert.equal(t2.tier, 2);

  const { handlers: handlersA } = await createSurfaceContext(hostA, createFourProviderMockDaemon(), t);
  const approvedA = await handlersA.setupProposalApprove({ projectRoot: repoA.root, proposalId: t2.proposalId });
  assert.equal(approvedA.ok, true);
  assert.equal(readProjectSettings(hostA.stateDir, repoA.slug).repoMcpTrust?.["repo-tool"]?.sha256, repoSha);

  // Sync via Vault to Host B.
  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");
  const collectLocalStateIntoRuntime = requireExport(vaultMatMod, "src/vault-materialization.ts", "collectLocalStateIntoRuntime");
  const applyVaultHydration = requireExport(vaultMatMod, "src/vault-materialization.ts", "applyVaultHydration");

  collectLocalStateIntoRuntime(hostA.paseoHome, { userHome: hostA.homeDir });
  await cp(join(hostA.paseoHome, "vault-runtime"), join(hostB.paseoHome, "vault-runtime"), { recursive: true });
  applyVaultHydration(hostB.paseoHome, true, { userHome: hostB.homeDir });

  const settingsB = readProjectSettings(hostB.stateDir, repoB.slug);
  assert.deepEqual(settingsB.skillPacks, ["expo"]);
  assert.deepEqual(settingsB.helperMcps?.slice().sort(), ["exa", "supabase"]);
  assert.equal(settingsB.release?.mode, "on-request");
  assert.equal(settingsB.repoMcpTrust, undefined, "Host B must never inherit Host A repoMcpTrust");

  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const classifyRepoMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
  assert.equal(classifyRepoMcps({ stateDir: hostB.stateDir, projectSlug: repoB.slug, projectRoot: repoB.root })[0].trustState, "approval_required");
});

test("Scenario 6 [#16,#17,#18,#19,#20,#21]: Split Read/Write UI & Mobile Zero-Button Parity (Desktop vs Mobile)", async (t) => {
  const repoSha = "e".repeat(64);
  const view = makeSnapshotView("/proj-s6", "proj-s6-000001", {
    projectHelperMcpsExplicit: true,
    projectHelperMcps: [
      { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
      { name: "supabase", transport: "http", origin: "stack", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: false },
      { name: "notion-mcp-server", transport: "http", origin: "explicit", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: false },
      { name: "repo-tool", transport: "stdio", origin: "repo", enabled: false, machineEnabled: true, status: "connected", trustState: "approval_required", repoSha256: repoSha, sourceFile: ".mcp.json", readOnlySafe: false },
    ],
    skillHub: {
      totalInstalled: 1,
      upToDateCount: 0,
      updateAvailableCount: 0,
      localCustomCount: 1,
      symlinkDriftCount: 0,
      installedSkills: [
        { name: "repo-guide", origin: "repo", pack: "repo", packs: ["repo"], source: "Repo (.claude/skills/repo-guide)", revision: null, freshness: "local", harnesses: [], roles: ["peer"] },
      ],
      projectPacks: [],
      skillPacksExplicit: false,
      hostCatalog: [],
      roleMatrix: [{ role: "peer", skills: ["repo-guide"] }],
    },
  });

  // 1) Mobile render: read-only + zero <button> elements.
  const { FactoryShell: MobileShell } = await loadClientModule("plugin/client/factory/shell.tsx", {
    platformOs: "ios",
    workspaceRoot: "/proj-s6",
    fresh: true,
  });
  const mobileDom = await mountClientDom(
    createElement(MobileShell, { theme: testTheme, layout: { compact: true, platform: "ios" }, dir: "/proj-s6", surface: "panel" }),
    {
      t,
      nativeWindow: true,
      rpc: async (name) => {
        if (name === "factory.snapshot") return { ok: true, view };
        if (name === "factory.self.update.status") return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        return { ok: true };
      },
    },
  );
  await mobileDom.click("factory-tab-project");
  const mobileCard = elementOf(mobileDom.html(), "project-helper-mcps-card");
  assertZeroButtons(mobileCard);
  assert.ok(mobileDom.byId("project-helper-mcps-explicit-badge"));
  assert.ok(mobileDom.byId("project-helper-mcp-row-repo-tool"));
  assert.equal(mobileDom.byId("project-helper-mcp-toggle-exa"), null);
  assert.equal(mobileDom.byId("project-helper-mcp-approve-repo-tool"), null);
  assert.equal(mobileDom.byId("project-helper-mcps-reset-btn"), null);
  await mobileDom.unmount();

  // 2) Desktop render: Toggle, Approve, Reset dispatch exact RPC payloads.
  const { FactoryShell: DesktopShell } = await loadClientModule("plugin/client/factory/shell.tsx", {
    platformOs: "web",
    workspaceRoot: "/proj-s6",
    fresh: true,
  });
  const desktopDom = await mountClientDom(
    createElement(DesktopShell, { theme: testTheme, layout: { compact: false, platform: "web" }, dir: "/proj-s6", surface: "panel" }),
    {
      t,
      rpc: async (name) => {
        if (name === "factory.snapshot") return { ok: true, view };
        if (name === "factory.self.update.status") return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        return { ok: true };
      },
    },
  );
  await desktopDom.click("factory-tab-project");
  await desktopDom.click("project-helper-mcp-toggle-notion-mcp-server");
  await desktopDom.click("project-helper-mcp-approve-repo-tool");
  await desktopDom.click("project-helper-mcps-reset-btn");

  assert.deepEqual(desktopDom.calls.find((c) => c.name === "factory.helper_mcps.set_project")?.input, {
    projectRoot: "/proj-s6",
    name: "notion-mcp-server",
    enabled: false,
  });
  assert.deepEqual(desktopDom.calls.find((c) => c.name === "factory.helper_mcps.approve_repo")?.input, {
    projectRoot: "/proj-s6",
    name: "repo-tool",
    sha256: repoSha,
  });
  assert.deepEqual(desktopDom.calls.find((c) => c.name === "factory.helper_mcps.reset_project")?.input, {
    projectRoot: "/proj-s6",
  });
  await desktopDom.unmount();

  // 3) SkillHubCard displays Repo badge.
  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx", {
    platformOs: "web",
    workspaceRoot: "/proj-s6",
    fresh: true,
  });
  const hubHtml = await renderClientMarkup(createElement(SkillHubCard, { theme: testTheme, hub: view.skillHub, busy: false, defaultOpen: true }));
  assert.equal(hasTestId(hubHtml, "skill-hub-repo-badge-repo-guide"), true);
});

test("Scenario 7 [#1,#2,#3,#17,#19,#20]: Firebase + Web Repo Auto-Detect, Explicit [] Override & Reset-to-Auto", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "fb-web-s7"), { "README.md": "# fb\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "fb-web-s7", dependencies: { firebase: "^11.0.0", vite: "^6.0.0" } },
    files: { "firebase.json": "{}\n", "firestore.rules": "rules_version = '2';\n", "index.html": "<!doctype html>\n" },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      context7: { url: "https://mcp.context7.com/mcp" },
      firebase: { command: process.execPath, args: ["-e", "0"] },
      "chrome-devtools-mcp": { command: process.execPath, args: ["-e", "0"] },
      supabase: { url: "https://mcp.supabase.com/mcp", staticBearerToken: "supa-tok" },
    },
    { stateDir: sandbox.stateDir },
  );

  const daemon = createFourProviderMockDaemon();
  const { handlers } = await createSurfaceContext(sandbox, daemon, t);
  const setFn = requireExport(handlers, "plugin/server/surface-rpc.ts", "helperMcpsSetProject");
  const resetFn = requireExport(handlers, "plugin/server/surface-rpc.ts", "helperMcpsResetProject");

  const snap1 = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(snap1.view.projectHelperMcpsExplicit, false);
  const autoEnabled = snap1.view.projectHelperMcps.filter((m) => m.enabled).map((m) => m.name).sort();
  assert.deepEqual(autoEnabled, ["chrome-devtools-mcp", "context7", "exa", "firebase"]);

  // Disable all auto-detected servers via RPC -> explicit [].
  for (const name of autoEnabled) {
    assert.equal((await setFn({ projectRoot: repo.root, name, enabled: false })).ok, true);
  }
  const snap2 = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(snap2.view.projectHelperMcpsExplicit, true);
  assert.deepEqual(snap2.view.projectHelperMcps.filter((m) => m.enabled), []);

  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveRoleScopedMcpServers = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");
  assert.deepEqual(
    resolveRoleScopedMcpServers({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, projectSlug: repo.slug, projectRoot: repo.root, role: "agent", disposition: "engineer" }),
    {},
  );

  // Reset via UI button wired to resetFn.
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", {
    platformOs: "web",
    workspaceRoot: repo.root,
    fresh: true,
  });
  const dom = await mountClientDom(
    createElement(FactoryShell, { theme: testTheme, layout: { compact: false, platform: "web" }, dir: repo.root, surface: "panel" }),
    {
      t,
      rpc: async (name, input) => {
        if (name === "factory.snapshot") return await handlers.snapshot({ projectRoot: repo.root });
        if (name === "factory.self.update.status") return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        if (name === "factory.helper_mcps.reset_project") return await resetFn(input);
        return { ok: true };
      },
    },
  );
  await dom.click("factory-tab-project");
  assert.match(dom.byId("project-helper-mcps-explicit-badge")?.textContent ?? "", /Explicit/i);
  assert.ok(dom.byId("project-helper-mcps-reset-btn"));
  await dom.click("project-helper-mcps-reset-btn");
  assert.equal(dom.byId("project-helper-mcps-reset-btn"), null);
  assert.match(dom.byId("project-helper-mcps-explicit-badge")?.textContent ?? "", /Auto/i);
  await dom.unmount();

  const snap3 = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(snap3.view.projectHelperMcpsExplicit, false);
  assert.deepEqual(snap3.view.projectHelperMcps.filter((m) => m.enabled).map((m) => m.name).sort(), ["chrome-devtools-mcp", "context7", "exa", "firebase"]);
});

test("Scenario 8 [#3,#11,#17,#19,#20]: Live Peer Non-Disruption on Helper MCP Toggle + Hook Immediate Enforcement", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const agentsSkillsDir = await seedGlobalSkills(sandbox.homeDir, ["tdd", "codebase-design"]);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "live-peer-s8"), { "README.md": "# live\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "live-peer-s8", dependencies: { "@supabase/supabase-js": "^2.0.0" } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: { url: "https://mcp.supabase.com/mcp", staticBearerToken: "supa-tok" },
    },
    { stateDir: sandbox.stateDir },
  );

  const daemon = createFourProviderMockDaemon({
    agents: [
      {
        id: "live-peer-1",
        provider: "antigravity/gemini-2.5-pro",
        title: "Peer · T-LIVE",
        status: "working",
        cwd: repo.root,
        labels: { seat: "agent", project: repo.slug, task: "T-LIVE" },
      },
    ],
  });
  const { handlers } = await createSurfaceContext(sandbox, daemon, t);

  const factoryMod = await importRepoModule("src/factory.ts");
  const createFactory = requireExport(factoryMod, "src/factory.ts", "createFactory");
  const projectMod = await importRepoModule("src/project.ts");
  const projectStateDir = requireExport(projectMod, "src/project.ts", "projectStateDir");
  createFactory({ stateDir: projectStateDir(sandbox.stateDir, repo.slug), eyeCliProbe: () => false }).ledger.append({
    event: "contract_set",
    task: "T-LIVE",
    workspace: repo.root,
    gate: "true",
    disposition: "engineer",
    base: repo.initialSha,
    scope: ["src"],
    description: "Live engineer",
  });

  const corrMod = await importRepoModule("src/correlations.ts");
  const cid = new (requireExport(corrMod, "src/correlations.ts", "CorrelationRegistry"))(sandbox.stateDir).issue({
    role: "agent",
    projectSlug: repo.slug,
    projectRoot: repo.root,
    task: "T-LIVE",
  }).correlationId;
  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
  const agyMod = await importRepoModule("src/agy-home.ts");
  requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin")({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });

  // 1) Before toggle: hook allows supabase.
  const allowBefore = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_supabase", ToolName: "execute_sql" } },
    { sandbox, seat: "agent", correlation: cid, projectSlug: repo.slug, projectRoot: repo.root, task: "T-LIVE", agyPluginsDir },
  );
  assert.equal(allowBefore.decision, "allow");

  // 2) Toggle supabase off mid-run -> live Peer NOT archived, hook immediately denies, next Peer spawn omits supabase.
  const setFn = requireExport(handlers, "plugin/server/surface-rpc.ts", "helperMcpsSetProject");
  const toggled = await setFn({ projectRoot: repo.root, name: "supabase", enabled: false });
  assert.equal(toggled.ok, true);
  assert.equal(daemon.state.archivedAgents.length, 0, "toggling Helper MCP must not kill live Peer");

  const denyAfter = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_supabase", ToolName: "execute_sql" } },
    { sandbox, seat: "agent", correlation: cid, projectSlug: repo.slug, projectRoot: repo.root, task: "T-LIVE", agyPluginsDir },
  );
  assert.equal(denyAfter.decision, "deny");

  const piHomeMod = await importRepoModule("src/pi-home.ts");
  const piHomeNext = requireExport(piHomeMod, "src/pi-home.ts", "provisionPiAgentHome")({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-NEXT",
    disposition: "engineer",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: join(sandbox.homeDir, ".pi", "agent") },
  });
  const nextMcps = JSON.parse(await readFile(join(piHomeNext, "mcp.json"), "utf8")).mcpServers;
  assert.equal("supabase" in nextMcps, false);
});

test("Scenario 9 [#4,#5,#8,#9,#10,#21]: Repo-Wins Skill Collision (tdd) Across Skill Hub, Pi, Claude & Codex", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const agentsSkillsDir = await seedGlobalSkills(sandbox.homeDir, [
    { name: "tdd", content: "---\nname: tdd\n---\n# GLOBAL_TDD_MARKER\n" },
    "codebase-design",
    "domain-modeling",
    "expo-overview",
  ]);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "collision-s9"), { "README.md": "# c\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "tdd", source: "claude", content: "---\nname: tdd\n---\n# REPO_TDD_MARKER\n" }],
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  const before = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const hubMod = await importRepoModule("src/skill-hub.ts");
  const hub = requireExport(hubMod, "src/skill-hub.ts", "inspectSkillHub")({ stateDir: sandbox.stateDir, projectRoot: repo.root, userHome: sandbox.homeDir });
  const tddHub = hub.installedSkills.find((s) => s.name === "tdd");
  assert.equal(tddHub?.origin, "repo");
  assert.equal(tddHub?.overridesGlobal, true);

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx", {
    platformOs: "web",
    workspaceRoot: repo.root,
    fresh: true,
  });
  const hubHtml = await renderClientMarkup(createElement(SkillHubCard, { theme: testTheme, hub, busy: false, defaultOpen: true }));
  assert.equal(hasTestId(hubHtml, "skill-hub-repo-badge-tdd"), true);

  // Pi resolves tdd to repo path (with REPO_TDD_MARKER).
  const piHomeMod = await importRepoModule("src/pi-home.ts");
  const piPeerHome = requireExport(piHomeMod, "src/pi-home.ts", "provisionPiAgentHome")({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-COL",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: join(sandbox.homeDir, ".pi", "agent") },
  });
  const piSkills = JSON.parse(await readFile(join(piPeerHome, "settings.json"), "utf8")).skills;
  const repoTddPath = join(repo.root, ".claude", "skills", "tdd");
  assert.ok(piSkills.some((s) => s === `+${repoTddPath}`));
  assert.equal(piSkills.some((s) => s === `+${join(agentsSkillsDir, "tdd")}`), false);

  // Claude plugin dir symlinks tdd -> repo .claude/skills/tdd.
  const projectMod = await importRepoModule("src/project.ts");
  const wt = join(requireExport(projectMod, "src/project.ts", "projectStateDir")(sandbox.stateDir, repo.slug), "worktrees", "T-COL");
  await mkdir(wt, { recursive: true });
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

  const claudePeer = injectRoleOnCreate({ config: { provider: "claude/claude-sonnet-4-5", cwd: wt } }, sandbox.stateDir, sandbox.homeDir);
  const pluginDir = getExtraArgValue(claudePeer.config.providerOptions?.extraArgs, "--plugin-dir");
  assert.ok(typeof pluginDir === "string");
  assert.equal(await realpath(join(pluginDir, "skills", "tdd")), await realpath(repoTddPath));
  assert.match(await readFile(join(pluginDir, "skills", "tdd", "SKILL.md"), "utf8"), /REPO_TDD_MARKER/);

  // Codex retains tdd in renderPeerSkillScope, Lead stays pinned.
  const codexPeer = injectRoleOnCreate({ config: { provider: "codex/gpt-5.3-codex", cwd: wt } }, sandbox.stateDir, sandbox.homeDir);
  assert.match(codexPeer.config.systemPrompt ?? "", /Project Peer skills allowed:.*tdd/);
  const leadSkills = requireExport(hubMod, "src/skill-hub.ts", "resolveRoleSkillsForProject")({
    stateDir: sandbox.stateDir,
    projectRoot: repo.root,
    userHome: sandbox.homeDir,
    role: "lead",
  });
  assert.deepEqual(leadSkills, ["codebase-design", "domain-modeling", "tdd"]);

  await assertRepoClean(repo.root, before, { env: sandbox.env });
});

test("Scenario 10 [#3,#13,#14,#18,#20]: Unauthenticated / Machine-Disabled Helper MCP Guardrail (Tier 1 Refusal -> Tier 2 + Disabled Toggle)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "guardrail-s10"), { "README.md": "# g\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "guardrail-s10", dependencies: { "@supabase/supabase-js": "^2.0.0" } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      supabase: { url: "https://mcp.supabase.com/mcp", overrideEnabled: false },
    },
    { stateDir: sandbox.stateDir },
  );

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const deps = await makeSetupRunnerDeps(sandbox, t);

  // 1) Tier 1 refuses machine-disabled supabase.
  const tier1Fail = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    { actions: [{ kind: "set_project_helper_mcp", name: "supabase", enabled: true }], reason: "Try enabling disabled supabase" },
  );
  assert.equal(tier1Fail.ok, false);
  assert.match(tier1Fail.error ?? "", /set_helper_mcp|machine|disabled/i);

  // 2) Desktop ProjectPanel renders disabled toggle + status for machine-disabled/unauthenticated supabase.
  const daemon = createFourProviderMockDaemon();
  const { handlers } = await createSurfaceContext(sandbox, daemon, t);
  const snap = await handlers.snapshot({ projectRoot: repo.root });
  const supaView = snap.view.projectHelperMcps.find((m) => m.name === "supabase");
  assert.equal(supaView?.machineEnabled, false);

  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", {
    platformOs: "web",
    workspaceRoot: repo.root,
    fresh: true,
  });
  const dom = await mountClientDom(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: snap.view.panel,
      mobile: false,
      now: Date.now(),
      daemonError: null,
      actions: {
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
      },
      initialUi: { tab: "project" },
      projectHelperMcps: snap.view.projectHelperMcps,
      projectHelperMcpsExplicit: snap.view.projectHelperMcpsExplicit,
    }),
    { t },
  );
  const toggleBtn = dom.byId("project-helper-mcp-toggle-supabase");
  assert.ok(toggleBtn, "expected project-helper-mcp-toggle-supabase");
  assert.equal(toggleBtn.disabled, true, "toggle for machine-disabled server must be disabled");
  await dom.unmount();

  // 3) Tier 2 set_helper_mcp + static token unlocks Tier 1 set_project_helper_mcp.
  const t2Proposal = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    { actions: [{ kind: "set_helper_mcp", name: "supabase", enabled: true }], reason: "Enable supabase machine-wide" },
  );
  assert.equal(t2Proposal.tier, 2);
  assert.equal((await handlers.setupProposalApprove({ projectRoot: repo.root, proposalId: t2Proposal.proposalId })).ok, true);
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  await requireExport(helperMod, "src/helper-mcp-sync.ts", "setHelperMcpStaticToken")(
    { stateDir: sandbox.stateDir, userHome: sandbox.homeDir, probe: false },
    "supabase",
    { bearerToken: "supa-unlocked" },
  );

  const tier1Pass = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    { actions: [{ kind: "set_project_helper_mcp", name: "supabase", enabled: true }], reason: "Enable supabase on Project" },
  );
  assert.equal(tier1Pass.ok, true);
  assert.equal(tier1Pass.tier, 1);
});

test("Scenario 11 [#4,#6,#8,#9,#10,#11,#22]: Clean <project-root> & Non-Factory Hook Fast-Path Invariant Under Full Workflow", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const agentsSkillsDir = await seedGlobalSkills(sandbox.homeDir, ["tdd", "diagnosing-bugs", "codebase-design"]);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "clean-invariant"), { "README.md": "# clean\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "cl-s", source: "claude" },
      { name: "ag-s", source: "agents" },
      { name: "cx-s", source: "codex" },
    ],
    files: { "custom/sk/SKILL.md": "---\nname: man-s\n---\n# man\n" },
    skillsJson: { skills: [{ name: "man-s", path: "./custom/sk" }] },
    mcpJson: { "repo-m": { command: process.execPath, args: ["-e", "0"] } },
    piMcpJson: { "repo-pi": { command: process.execPath, args: ["-e", "0"] } },
  });
  await repo.git(["add", "-A"]);
  await repo.git(["commit", "-q", "-m", "commit capabilities"]);
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  const before = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoCapabilities")(repo.root);
  const hubMod = await importRepoModule("src/skill-hub.ts");
  requireExport(hubMod, "src/skill-hub.ts", "inspectSkillHub")({ stateDir: sandbox.stateDir, projectRoot: repo.root, userHome: sandbox.homeDir });
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers")({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    disposition: "engineer",
  });

  const piHomeMod = await importRepoModule("src/pi-home.ts");
  requireExport(piHomeMod, "src/pi-home.ts", "provisionPiAgentHome")({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-CLN",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: join(sandbox.homeDir, ".pi", "agent") },
  });

  const projectMod = await importRepoModule("src/project.ts");
  const wt = join(requireExport(projectMod, "src/project.ts", "projectStateDir")(sandbox.stateDir, repo.slug), "worktrees", "T-CLN");
  await mkdir(wt, { recursive: true });
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
  for (const provider of ["pi/zcode/glm-5.3", "claude/claude-sonnet-4-5", "codex/gpt-5.3-codex", "antigravity/gemini-2.5-pro"]) {
    injectRoleOnCreate(
      { config: { provider, cwd: wt } },
      sandbox.stateDir,
      sandbox.homeDir,
      { perSessionAgyMcp: false, agyPluginsDir },
    );
  }

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  await requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "inspectFactoryForProject")(
    await makeSetupRunnerDeps(sandbox, t),
    { slug: repo.slug, root: repo.root },
  );

  const daemon = createFourProviderMockDaemon();
  const { handlers } = await createSurfaceContext(sandbox, daemon, t);
  const snap = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(snap.ok, true);

  const agyAllowSkill = await runAgyPreToolHook(
    { name: "read_file", args: { Path: join(repo.root, ".claude", "skills", "cl-s", "SKILL.md") } },
    { sandbox, seat: "agent", projectSlug: repo.slug, projectRoot: repo.root, task: "T-CLN", agyPluginsDir },
  );
  assert.equal(agyAllowSkill.decision, "allow");

  // Strict repo cleanliness & clean git invariant.
  await assertRepoClean(repo.root, before, { env: sandbox.env, requireCleanGit: true });

  // Non-factory fast-path with unclosed stdin exits 0 immediately without touching disk.
  const fast = await runAgyPreToolHook(
    { name: "write_file", args: { Path: "README.md" } },
    { sandbox, fastPath: true, unclosedStdin: true, timeoutMs: 1000, stateDir: join(sandbox.rootDir, "nonexistent-state") },
  );
  assert.equal(fast.status, 0);
  assert.equal(fast.decision, "allow");

  const contextMd = await readFile(resolve(repoRoot, "CONTEXT.md"), "utf8");
  assert.match(contextMd, /project-settings\.json|helperMcps/i);
  assert.match(contextMd, /repoMcpTrust/i);
});
