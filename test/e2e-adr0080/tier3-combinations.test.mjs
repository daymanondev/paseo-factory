/**
 * ADR 0080 E2E Suite — Tier 3: Pairwise Cross-Feature Combinations (`T3-01`..`T3-24`)
 *
 * Opaque-box tests verifying pairwise interactions across all 22 features (#1-#22)
 * in TEST_INFRA.md § Feature Inventory, ADR 0080, and spec.md across all 4 providers
 * (Pi, Claude Code, Codex, Antigravity).
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { access, cp, lstat, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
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
import {
  assertRepoClean,
  assertZeroButtons,
  createE2ESandbox,
  createFourProviderMockDaemon,
  elementOf,
  hasTestId,
  importRepoModule,
  initGitRepo,
  leafOf,
  loadClientModule,
  mountClientDom,
  optionalExport,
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

function makeHubFixture(overrides = {}) {
  return {
    totalInstalled: 1,
    upToDateCount: 1,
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
        harnesses: [],
        roles: ["lead", "peer"],
      },
    ],
    projectPacks: [],
    skillPacksExplicit: false,
    hostCatalog: [],
    roleMatrix: [
      { role: "supervisor", skills: ["tdd"] },
      { role: "lead", skills: ["codebase-design", "domain-modeling", "tdd"] },
      { role: "peer", skills: ["tdd"] },
    ],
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
    skillHub: makeHubFixture(),
    panel: makePanelFixture({ name: basename(projectRoot) }),
    ...overrides,
  };
}

async function seedGlobalSkills(homeDir, names) {
  const skillsDir = join(homeDir, ".agents", "skills");
  for (const name of names) {
    const dir = join(skillsDir, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Global skill ${name}\n---\n# GLOBAL_${name}\n`, "utf8");
  }
  const lock = {
    version: 3,
    skills: Object.fromEntries(
      names.map((name) => [
        name,
        { source: "factory-skills-pack", sourceType: "github", sourceUrl: "https://github.com/example/skills", skillPath: name },
      ]),
    ),
  };
  await writeFile(join(homeDir, ".agents", ".skill-lock.json"), `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  return skillsDir;
}

function extractExtraArgsList(extraArgs) {
  if (Array.isArray(extraArgs)) {
    return extraArgs.map(String);
  }
  if (extraArgs && typeof extraArgs === "object") {
    const out = [];
    for (const [k, v] of Object.entries(extraArgs)) {
      const flag = k.startsWith("--") ? k : `--${k}`;
      if (v === true || v === null) {
        out.push(flag);
      } else if (v !== false && v !== undefined) {
        out.push(flag, String(v));
      }
    }
    return out;
  }
  return [];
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
  const stateChanges = [];
  const handlers = createSurfaceHandlers({
    factory,
    registry,
    stateDir: sandbox.stateDir,
    home: sandbox.paseoHome,
    userHome: sandbox.homeDir,
    usagePaths: { userHome: sandbox.homeDir, stateDir: sandbox.stateDir },
    daemon,
    vaultRunner: makeIsolatedVaultRunner(sandbox),
    onStateChange: (ev) => stateChanges.push(ev),
    listPlugins: async () => ({ ok: true, plugins: [] }),
  });
  return { factory, registry, handlers, stateChanges };
}

test("T3-01 [#1,#2,#3]: Auto-detect + openDesignLink + explicit helperMcps [] override + resetProjectHelperMcps", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "expo-supa"), { "README.md": "# app\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "expo-supa", dependencies: { expo: "~53.0.0", "@supabase/supabase-js": "^2.0.0" } },
    files: { "app.json": JSON.stringify({ expo: { name: "expo-supa" } }) },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      context7: { url: "https://mcp.context7.com/mcp" },
      "expo-mcp": { url: "https://mcp.expo.dev/mcp", staticBearerToken: "expo-tok" },
      supabase: { url: "https://mcp.supabase.com/mcp", staticBearerToken: "supa-tok" },
      "open-design": { command: process.execPath, args: ["-e", "0"] },
      "notion-mcp-server": { url: "https://mcp.notion.com/mcp", staticBearerToken: "notion-tok" },
    },
    { stateDir: sandbox.stateDir },
  );

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const writeProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "writeProjectSettings");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const resetProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "resetProjectHelperMcps");

  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const detectProjectHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "detectProjectHelperMcps");
  const resolveProjectHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");
  const resolveRoleScopedMcpServers = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  // 1) Auto-detect without openDesignLink excludes open-design and notion-mcp-server.
  const initialSettings = readProjectSettings(sandbox.stateDir, repo.slug);
  const detected1 = detectProjectHelperMcps(repo.root, initialSettings);
  assert.ok(detected1.includes("exa"));
  assert.ok(detected1.includes("context7"));
  assert.ok(detected1.includes("expo-mcp"));
  assert.ok(detected1.includes("supabase"));
  assert.equal(detected1.includes("open-design"), false);
  assert.equal(detected1.includes("notion-mcp-server"), false);

  const resolved1 = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    disposition: "engineer",
  }).map((s) => s.name);
  assert.deepEqual(resolved1.sort(), ["context7", "exa", "expo-mcp", "supabase"]);

  // 2) Adding openDesignLink enables open-design for both engineer and scout.
  writeProjectSettings(sandbox.stateDir, repo.slug, {
    ...initialSettings,
    revision: initialSettings.revision + 1,
    openDesignLink: {
      projectId: "od-1",
      projectName: "Mobile UI",
      linkedAt: "2026-12-02T00:00:00Z",
    },
  });
  const detected2 = detectProjectHelperMcps(repo.root, readProjectSettings(sandbox.stateDir, repo.slug));
  assert.ok(detected2.includes("open-design"));
  const scoutOpenDesign = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    disposition: "scout",
  });
  assert.ok("open-design" in scoutOpenDesign);
  assert.equal("supabase" in scoutOpenDesign, false);

  // 3) Explicit empty array [] disables all Project Helper MCPs without falling back to auto-detect.
  setProjectHelperMcps(sandbox.stateDir, repo.slug, []);
  const emptyProject = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    disposition: "engineer",
  });
  assert.deepEqual(emptyProject, []);
  assert.deepEqual(
    resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      disposition: "engineer",
    }),
    {},
  );

  // 4) Explicit opt-in of notion-mcp-server exposes it to engineer, blocks it on reviewer.
  setProjectHelperMcps(sandbox.stateDir, repo.slug, ["notion-mcp-server"]);
  const engNotion = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    disposition: "engineer",
  });
  assert.ok("notion-mcp-server" in engNotion);
  const revNotion = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    disposition: "reviewer",
  });
  assert.equal("notion-mcp-server" in revNotion, false);

  // 5) resetProjectHelperMcps clears explicit helperMcps and restores auto-detect + openDesignLink.
  const resetSettings = resetProjectHelperMcps(sandbox.stateDir, repo.slug);
  assert.equal(resetSettings.helperMcps, undefined);
  const restored = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    disposition: "engineer",
  }).map((s) => s.name);
  assert.deepEqual(restored.sort(), ["context7", "exa", "expo-mcp", "open-design", "supabase"]);
});

test("T3-02 [#1,#2,#3]: Machine-disabled override precedence + targetProviders + supervisor/lead empty isolation", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "py-cli"), { "pyproject.toml": "[project]\nname='cli'\n" }, "init", { env: sandbox.env });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      context7: { url: "https://mcp.context7.com/mcp", overrideEnabled: false },
      "zai-vision": { command: process.execPath, args: ["-e", "0"], targetProviders: ["claude"] },
      firebase: { command: process.execPath, args: ["-e", "0"], overrideEnabled: true },
    },
    { stateDir: sandbox.stateDir },
  );

  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveProjectHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");
  const resolveRoleScopedMcpServers = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  const resolvedNames = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    disposition: "engineer",
  }).map((s) => s.name);
  assert.deepEqual(resolvedNames.sort(), ["exa", "zai-vision"]);

  const piServers = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    provider: "pi",
    disposition: "engineer",
  });
  assert.deepEqual(Object.keys(piServers), ["exa"]);

  const claudeServers = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    provider: "claude",
    disposition: "engineer",
  });
  assert.deepEqual(Object.keys(claudeServers).sort(), ["exa", "zai-vision"]);

  for (const role of ["supervisor", "lead"]) {
    assert.deepEqual(
      resolveRoleScopedMcpServers({
        stateDir: sandbox.stateDir,
        userHome: sandbox.homeDir,
        projectSlug: repo.slug,
        projectRoot: repo.root,
        role,
        provider: "claude",
        disposition: "engineer",
      }),
      {},
    );
  }
});

test("T3-03 [#2,#3]: Disposition least-privilege matrix across Firebase + Web + OpenDesign stack", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "fb-web"), { "README.md": "# web\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "fb-web", dependencies: { firebase: "^11.0.0", vite: "^6.0.0" } },
    files: { "firebase.json": "{}\n", "index.html": "<!doctype html>\n" },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const writeProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "writeProjectSettings");
  writeProjectSettings(sandbox.stateDir, repo.slug, {
    schemaVersion: 1,
    revision: 1,
    openDesignLink: { projectId: "od-web", projectName: "Web App", linkedAt: "2026-12-02T00:00:00Z" },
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

  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const detectProjectHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "detectProjectHelperMcps");
  const resolveRoleScopedMcpServers = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");
  const READ_ONLY_HELPER_MCPS = requireExport(helperMod, "src/helper-mcp-sync.ts", "READ_ONLY_HELPER_MCPS");

  const detected = detectProjectHelperMcps(repo.root, {
    schemaVersion: 1,
    revision: 1,
    openDesignLink: { projectId: "od-web", projectName: "Web App", linkedAt: "2026-12-02T00:00:00Z" },
  });
  for (const name of ["exa", "context7", "zai-vision", "sequential-thinking", "open-design", "firebase", "chrome-devtools-mcp"]) {
    assert.ok(detected.includes(name), `expected ${name} detected`);
  }

  const eng = Object.keys(
    resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      disposition: "engineer",
    }),
  ).sort();
  assert.deepEqual(eng, ["chrome-devtools-mcp", "context7", "exa", "firebase", "open-design", "sequential-thinking", "zai-vision"]);

  for (const disp of ["scout", "architect", "reviewer"]) {
    const keys = Object.keys(
      resolveRoleScopedMcpServers({
        stateDir: sandbox.stateDir,
        userHome: sandbox.homeDir,
        projectSlug: repo.slug,
        projectRoot: repo.root,
        role: "agent",
        disposition: disp,
      }),
    );
    assert.equal(keys.includes("firebase"), false, `${disp} must not see firebase`);
    assert.equal(keys.includes("chrome-devtools-mcp"), false, `${disp} must not see chrome-devtools-mcp`);
    for (const k of keys) {
      assert.ok(READ_ONLY_HELPER_MCPS.has(k), `${disp} received non-read-only server ${k}`);
    }
    assert.deepEqual(keys.sort(), ["context7", "exa", "open-design", "sequential-thinking", "zai-vision"]);
  }
});

test("T3-04 [#1,#4,#6,#7]: Read-only repo skill + .mcp.json/.pi/mcp.json collision + zero <project-root> writes", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "repo-cap"), { "README.md": "# cap\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "alpha", source: "claude" },
      { name: "beta", source: "agents" },
      { name: "gamma", source: "codex" },
    ],
    mcpJson: {
      "shared-srv": { command: process.execPath, args: ["-e", "1"] },
      "only-mcp": { url: "https://only.example.invalid/mcp" },
    },
    piMcpJson: {
      "shared-srv": { command: process.execPath, args: ["-e", "2"] },
    },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  const before = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoCapabilities = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoCapabilities");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const classifyRepoMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
  const resolveRoleScopedMcpServers = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  const cap = discoverRepoCapabilities(repo.root);
  assert.deepEqual(cap.skills.map((s) => s.name).sort(), ["alpha", "beta", "gamma"]);
  const shared = cap.mcpServers.find((m) => m.name === "shared-srv");
  assert.ok(shared);
  assert.equal(shared.sourceFile, ".pi/mcp.json");
  assert.deepEqual(shared.args, ["-e", "2"]);

  const beforeTrust = classifyRepoMcps({ stateDir: sandbox.stateDir, projectSlug: repo.slug, projectRoot: repo.root });
  assert.equal(beforeTrust.find((m) => m.name === "shared-srv")?.trustState, "approval_required");
  assert.equal(beforeTrust.find((m) => m.name === "only-mcp")?.trustState, "approval_required");
  assert.deepEqual(
    resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      disposition: "engineer",
    }),
    {},
  );

  setRepoMcpTrust(sandbox.stateDir, repo.slug, "shared-srv", {
    sha256: shared.sha256,
    sourceFile: ".pi/mcp.json",
  });

  const engMcp = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    disposition: "engineer",
  });
  assert.deepEqual(Object.keys(engMcp), ["shared-srv"]);
  assert.deepEqual(engMcp["shared-srv"].args, ["-e", "2"]);
  assert.equal("only-mcp" in engMcp, false);

  for (const disp of ["scout", "architect", "reviewer"]) {
    assert.deepEqual(
      resolveRoleScopedMcpServers({
        stateDir: sandbox.stateDir,
        userHome: sandbox.homeDir,
        projectSlug: repo.slug,
        projectRoot: repo.root,
        role: "agent",
        disposition: disp,
      }),
      {},
    );
  }

  await assertRepoClean(repo.root, before, { env: sandbox.env });
});

test("T3-05 [#4,#5]: Symlink escape rejection + repo-wins global skill collision + Lead pinned skills", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkills(sandbox.homeDir, ["tdd", "global-only", "codebase-design", "domain-modeling"]);
  const outsideSkill = join(sandbox.rootDir, "outside-skill");
  await mkdir(outsideSkill, { recursive: true });
  await writeFile(join(outsideSkill, "SKILL.md"), "# ESCAPE\n", "utf8");

  const repo = await initGitRepo(join(sandbox.workspaceDir, "skill-escape"), { "README.md": "# skills\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "tdd", source: "claude", content: "---\nname: tdd\n---\n# REPO_TDD\n" }],
    files: {
      "custom-skills/deploy/SKILL.md": "---\nname: deploy\n---\n# deploy\n",
    },
    skillsJson: {
      skills: [
        { name: "deploy", path: "./custom-skills/deploy" },
        { name: "escaped-manifest", path: "../../outside-skill" },
      ],
    },
    symlinks: [
      { linkPath: ".agents/skills/escape-dir", targetPath: "../../outside-skill" },
    ],
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoSkills = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoSkills");
  const hubMod = await importRepoModule("src/skill-hub.ts");
  const resolveRoleSkillsForProject = requireExport(hubMod, "src/skill-hub.ts", "resolveRoleSkillsForProject");
  const inspectSkillHub = requireExport(hubMod, "src/skill-hub.ts", "inspectSkillHub");
  const buildRoleSkillMatrix = requireExport(hubMod, "src/skill-hub.ts", "buildRoleSkillMatrix");

  const repoSkills = discoverRepoSkills(repo.root);
  assert.deepEqual(repoSkills.map((s) => s.name).sort(), ["deploy", "tdd"]);

  const peerSkills = resolveRoleSkillsForProject({
    stateDir: sandbox.stateDir,
    projectRoot: repo.root,
    userHome: sandbox.homeDir,
    role: "peer",
  });
  assert.ok(peerSkills.includes("tdd"));
  assert.ok(peerSkills.includes("deploy"));

  const leadSkills = resolveRoleSkillsForProject({
    stateDir: sandbox.stateDir,
    projectRoot: repo.root,
    userHome: sandbox.homeDir,
    role: "lead",
  });
  assert.deepEqual(leadSkills, ["codebase-design", "domain-modeling", "tdd"]);

  const hub = inspectSkillHub({ stateDir: sandbox.stateDir, projectRoot: repo.root, userHome: sandbox.homeDir });
  const tddEntry = hub.installedSkills.find((s) => s.name === "tdd");
  assert.equal(tddEntry?.origin, "repo");
  assert.equal(tddEntry?.overridesGlobal, true);
  assert.equal(tddEntry?.source, "Repo (.claude/skills/tdd)");

  const globalOnlyEntry = hub.installedSkills.find((s) => s.name === "global-only");
  assert.equal(globalOnlyEntry?.origin, "global");

  const matrix = buildRoleSkillMatrix({ stateDir: sandbox.stateDir, projectRoot: repo.root, userHome: sandbox.homeDir });
  const matrixLead = matrix.find((r) => r.role === "lead")?.skills ?? [];
  const matrixPeer = matrix.find((r) => r.role === "peer")?.skills ?? [];
  assert.deepEqual(matrixLead, ["codebase-design", "domain-modeling", "tdd"]);
  assert.ok(matrixPeer.includes("deploy"));
});

test("T3-06 [#4,#5,#6]: .agents/skills.json manifest formats + .mcp.json canonical SHA-256 stability", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "manifest-sha"), { "README.md": "# m\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    files: {
      "local/sk1/SKILL.md": "---\nname: enabled-sk\n---\n# enabled\n",
      "local/sk2/SKILL.md": "---\nname: disabled-sk\n---\n# disabled\n",
    },
    skillsJson: {
      skills: [
        { name: "enabled-sk", path: "./local/sk1" },
        { name: "disabled-sk", path: "./local/sk2", enabled: false },
      ],
    },
  });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoSkills = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoSkills");
  const computeRepoMcpSha256 = requireExport(repoCapMod, "src/repo-capabilities.ts", "computeRepoMcpSha256");
  const hubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(hubMod, "src/skill-hub.ts", "inspectSkillHub");

  const skills = discoverRepoSkills(repo.root);
  assert.deepEqual(skills.map((s) => s.name), ["enabled-sk"]);

  const hub = inspectSkillHub({ stateDir: sandbox.stateDir, projectRoot: repo.root, userHome: sandbox.homeDir });
  assert.equal(hub.repoSkills.map((s) => s.name).join(","), "enabled-sk");
  assert.equal(hub.installedSkills.find((s) => s.name === "enabled-sk")?.origin, "repo");

  const shaA = computeRepoMcpSha256({
    env: { B: "2", A: "1" },
    args: ["-x", "1"],
    command: "node",
    description: "ignored A",
  });
  const shaB = computeRepoMcpSha256({
    command: "node",
    args: ["-x", "1"],
    env: { A: "1", B: "2" },
    description: "ignored B",
  });
  assert.match(shaA, /^[a-f0-9]{64}$/);
  assert.equal(shaA, shaB);

  const shaArgsOrderChanged = computeRepoMcpSha256({ command: "node", args: ["1", "-x"], env: { A: "1", B: "2" } });
  const shaUrlChanged = computeRepoMcpSha256({ url: "https://a.invalid/mcp", headers: { X: "1" } });
  assert.notEqual(shaArgsOrderChanged, shaA);
  assert.notEqual(shaUrlChanged, shaA);
});

test("T3-07 [#1,#3,#6,#7]: Repo MCP SHA-256 drift invalidation + trust revocation + disposition fence", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "sha-drift"), { "README.md": "# d\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "1"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");
  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const classifyRepoMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
  const resolveRoleScopedMcpServers = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  const sha1 = discoverRepoMcps(repo.root)[0].sha256;
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", { sha256: sha1, sourceFile: ".mcp.json" });

  assert.equal(classifyRepoMcps({ stateDir: sandbox.stateDir, projectSlug: repo.slug, projectRoot: repo.root })[0].trustState, "trusted");
  assert.ok("repo-db" in resolveRoleScopedMcpServers({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, projectSlug: repo.slug, projectRoot: repo.root, role: "agent", disposition: "engineer" }));
  assert.equal("repo-db" in resolveRoleScopedMcpServers({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, projectSlug: repo.slug, projectRoot: repo.root, role: "agent", disposition: "reviewer" }), false);

  // Drift args -> automatic invalidation.
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "2"] } },
  });
  assert.equal(classifyRepoMcps({ stateDir: sandbox.stateDir, projectSlug: repo.slug, projectRoot: repo.root })[0].trustState, "approval_required");
  assert.deepEqual(resolveRoleScopedMcpServers({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, projectSlug: repo.slug, projectRoot: repo.root, role: "agent", disposition: "engineer" }), {});

  // Restore original args -> trusted again, then explicit revocation clears repoMcpTrust.
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "1"] } },
  });
  assert.equal(classifyRepoMcps({ stateDir: sandbox.stateDir, projectSlug: repo.slug, projectRoot: repo.root })[0].trustState, "trusted");

  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", null);
  assert.equal(classifyRepoMcps({ stateDir: sandbox.stateDir, projectSlug: repo.slug, projectRoot: repo.root })[0].trustState, "approval_required");
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).repoMcpTrust, undefined);
});

test("T3-08 [#3,#4,#5,#6,#7,#8]: Pi 1.5.2 provisioning: Project + Disposition MCPs, repo settings.skills & defaultProjectTrust never", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const agentsSkillsDir = await seedGlobalSkills(sandbox.homeDir, ["tdd", "diagnosing-bugs", "codebase-design"]);

  const projA = await initGitRepo(join(sandbox.workspaceDir, "proj-a"), { "README.md": "# a\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(projA.root, {
    packageJson: { name: "proj-a", dependencies: { "@supabase/supabase-js": "^2.0.0", expo: "~53.0.0" } },
    skills: [{ name: "repo-a", source: "claude" }],
    piMcpJson: { "untrusted-pi-srv": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: projA.root });

  const projB = await initGitRepo(join(sandbox.workspaceDir, "proj-b"), { "pyproject.toml": "[project]\nname='b'\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(projB.root, {
    piMcpJson: { "trusted-pi-srv": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: projB.root });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: { url: "https://mcp.supabase.com/mcp", staticBearerToken: "supa-tok" },
      "notion-mcp-server": { url: "https://mcp.notion.com/mcp", staticBearerToken: "not-tok" },
    },
    { stateDir: sandbox.stateDir },
  );

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const trustedSha = discoverRepoMcps(projB.root).find((m) => m.name === "trusted-pi-srv").sha256;
  setRepoMcpTrust(sandbox.stateDir, projB.slug, "trusted-pi-srv", { sha256: trustedSha, sourceFile: ".pi/mcp.json" });

  const snapB = await snapshotRepoTree(projB.root, { env: sandbox.env });
  const piHomeMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piHomeMod, "src/pi-home.ts", "provisionPiAgentHome");

  const sourceAgentDir = join(sandbox.homeDir, ".pi", "agent");
  const homeAEng = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: projA.root, slug: projA.slug },
    task: "T-01",
    disposition: "engineer",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: sourceAgentDir },
  });

  const mcpAEng = JSON.parse(await readFile(join(homeAEng, "mcp.json"), "utf8")).mcpServers;
  assert.ok("exa" in mcpAEng);
  assert.ok("supabase" in mcpAEng);
  assert.equal(mcpAEng.supabase.lifecycle, "lazy");
  assert.ok("paseo_factory" in mcpAEng);
  assert.equal("notion-mcp-server" in mcpAEng, false);
  assert.equal("untrusted-pi-srv" in mcpAEng, false);

  const settingsA = JSON.parse(await readFile(join(homeAEng, "settings.json"), "utf8"));
  assert.equal(settingsA.defaultProjectTrust, "never", "untrusted .pi/mcp.json must pin defaultProjectTrust=never");
  assert.ok(
    settingsA.skills.some((s) => s.includes(join(projA.root, ".claude", "skills", "repo-a"))),
    `expected repo-a path in Pi settings.skills: ${JSON.stringify(settingsA.skills)}`,
  );

  // Scout in projA must drop supabase (both via direct provisionPiAgentHome and end-to-end via injectRoleOnCreate -> factoryEnvFor).
  const homeAScout = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: projA.root, slug: projA.slug },
    task: "T-02",
    disposition: "scout",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: sourceAgentDir },
  });
  const mcpAScout = JSON.parse(await readFile(join(homeAScout, "mcp.json"), "utf8")).mcpServers;
  assert.ok("exa" in mcpAScout);
  assert.equal("supabase" in mcpAScout, false);

  const factoryMod = await importRepoModule("src/factory.ts");
  const createFactory = requireExport(factoryMod, "src/factory.ts", "createFactory");
  const projectMod = await importRepoModule("src/project.ts");
  const projectStateDir = requireExport(projectMod, "src/project.ts", "projectStateDir");
  createFactory({ stateDir: projectStateDir(sandbox.stateDir, projA.slug), eyeCliProbe: () => false }).ledger.append({
    event: "contract_set",
    task: "T-SCOUT",
    workspace: projA.root,
    gate: "true",
    disposition: "scout",
    base: projA.initialSha,
    scope: ["src"],
    description: "Scout task for end-to-end Pi disposition check",
  });
  const wtScout = join(projectStateDir(sandbox.stateDir, projA.slug), "worktrees", "T-SCOUT");
  await mkdir(wtScout, { recursive: true });
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const createdPiScout = injectRoleOnCreate(
    { config: { provider: "pi/zcode/glm-5.3", cwd: wtScout, title: "T-SCOUT" } },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.ok(createdPiScout?.env?.PI_CODING_AGENT_DIR, "expected PI_CODING_AGENT_DIR from injectRoleOnCreate");
  const e2eScoutMcp = JSON.parse(await readFile(join(createdPiScout.env.PI_CODING_AGENT_DIR, "mcp.json"), "utf8")).mcpServers;
  assert.ok("exa" in e2eScoutMcp);
  assert.ok("paseo_factory" in e2eScoutMcp);
  assert.equal("supabase" in e2eScoutMcp, false, "injectRoleOnCreate -> factoryEnvFor must strip supabase for scout");
  assert.equal("notion-mcp-server" in e2eScoutMcp, false);

  // Engineer in projB gets exa + trusted-pi-srv, no supabase, and defaultProjectTrust != "never" (all .pi/mcp.json trusted).
  const homeBEng = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: projB.root, slug: projB.slug },
    task: "T-01",
    disposition: "engineer",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: sourceAgentDir },
  });
  const mcpBEng = JSON.parse(await readFile(join(homeBEng, "mcp.json"), "utf8")).mcpServers;
  assert.ok("exa" in mcpBEng);
  assert.ok("trusted-pi-srv" in mcpBEng);
  assert.equal("supabase" in mcpBEng, false);
  const settingsB = JSON.parse(await readFile(join(homeBEng, "settings.json"), "utf8"));
  assert.equal(settingsB.defaultProjectTrust, "always");

  await assertRepoClean(projB.root, snapB, { env: sandbox.env });
});

test("T3-09 [#3,#4,#5,#7,#9]: Claude Code 2.1.331 isolation: preserved CLAUDE_CONFIG_DIR, scoped --plugin-dir, --setting-sources & --strict-mcp-config", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkills(sandbox.homeDir, ["tdd", "diagnosing-bugs", "codebase-design", "domain-modeling", "unused-global"]);
  await mkdir(join(sandbox.homeDir, ".claude", "skills", "unused-global"), { recursive: true });
  await writeFile(join(sandbox.homeDir, ".claude", "skills", "unused-global", "SKILL.md"), "# unused\n", "utf8");

  const repo = await initGitRepo(join(sandbox.workspaceDir, "claude-iso"), { "README.md": "# c\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "repo-cl", source: "claude" }],
    mcpJson: { "repo-cl-mcp": { command: process.execPath, args: ["-e", "0"] } },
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

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  setProjectHelperMcps(sandbox.stateDir, repo.slug, ["exa", "supabase"]);
  const repoSha = discoverRepoMcps(repo.root)[0].sha256;
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-cl-mcp", { sha256: repoSha, sourceFile: ".mcp.json" });

  // Seed Ledger contracts with engineer & reviewer dispositions inside project state dir.
  const factoryMod = await importRepoModule("src/factory.ts");
  const createFactory = requireExport(factoryMod, "src/factory.ts", "createFactory");
  const projectMod = await importRepoModule("src/project.ts");
  const projectStateDir = requireExport(projectMod, "src/project.ts", "projectStateDir");
  const projFactory = createFactory({ stateDir: projectStateDir(sandbox.stateDir, repo.slug), eyeCliProbe: () => false });
  projFactory.ledger.append({ event: "contract_set", task: "T-ENG", workspace: repo.root, gate: "true", disposition: "engineer", base: repo.initialSha, scope: ["src"], description: "Engineer task" });
  projFactory.ledger.append({ event: "contract_set", task: "T-REV", workspace: repo.root, gate: "true", disposition: "reviewer", base: repo.initialSha, scope: ["src"], description: "Reviewer task" });

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

  const wtEng = join(projectStateDir(sandbox.stateDir, repo.slug), "worktrees", "T-ENG");
  const wtRev = join(projectStateDir(sandbox.stateDir, repo.slug), "worktrees", "T-REV");
  await mkdir(wtEng, { recursive: true });
  await mkdir(wtRev, { recursive: true });

  const engRes = injectRoleOnCreate(
    { config: { provider: "claude/claude-sonnet-4-5", cwd: wtEng } },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.equal(engRes.env.CLAUDE_CONFIG_DIR, undefined, "CLAUDE_CONFIG_DIR must not be overridden");
  assert.ok("paseo_factory" in engRes.config.mcpServers);
  assert.ok("exa" in engRes.config.mcpServers);
  assert.ok("supabase" in engRes.config.mcpServers);
  assert.ok("repo-cl-mcp" in engRes.config.mcpServers);
  assert.match(engRes.config.systemPrompt ?? "", /Project Peer skills allowed:/);

  const extraEng = engRes.config.providerOptions?.extraArgs;
  const extraTokens = extractExtraArgsList(extraEng);
  assert.equal(getExtraArgValue(extraEng, "--setting-sources"), "project,local");
  assert.ok(extraTokens.includes("--strict-mcp-config"), `expected --strict-mcp-config in ${JSON.stringify(extraEng)}`);
  const pluginDir = getExtraArgValue(extraEng, "--plugin-dir");
  assert.ok(typeof pluginDir === "string" && pluginDir.includes(join(sandbox.stateDir, "projects", repo.slug, "claude-plugins")));
  await access(join(pluginDir, ".claude-plugin", "plugin.json"));
  await access(join(pluginDir, "skills", "tdd"));
  await access(join(pluginDir, "skills", "repo-cl"));
  await assert.rejects(() => access(join(pluginDir, "skills", "unused-global")), { code: "ENOENT" });

  // Reviewer drops supabase & repo-cl-mcp.
  const revRes = injectRoleOnCreate(
    { config: { provider: "claude/claude-sonnet-4-5", cwd: wtRev } },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.ok("exa" in revRes.config.mcpServers);
  assert.equal("supabase" in revRes.config.mcpServers, false);
  assert.equal("repo-cl-mcp" in revRes.config.mcpServers, false);

  // Lead gets only paseo_factory + core Lead skills.
  const leadRes = injectRoleOnCreate(
    { config: { provider: "claude/claude-sonnet-4-5", cwd: repo.root, title: "Lead" }, labels: { seat: "lead" } },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.deepEqual(Object.keys(leadRes.config.mcpServers), ["paseo_factory"]);
  const leadPluginDir = getExtraArgValue(leadRes.config.providerOptions?.extraArgs, "--plugin-dir");
  assert.ok(typeof leadPluginDir === "string");
  await access(join(leadPluginDir, "skills", "codebase-design"));
  await assert.rejects(() => access(join(leadPluginDir, "skills", "repo-cl")), { code: "ENOENT" });
});

test("T3-10 [#3,#4,#5,#7,#10]: Codex 0.166.0 isolation: preserved CODEX_HOME, scoped config.mcpServers & skills denylist", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkills(sandbox.homeDir, ["tdd", "diagnosing-bugs", "codebase-design", "ambient-skill"]);
  await mkdir(join(sandbox.homeDir, ".codex", "skills", "ambient-skill"), { recursive: true });
  await writeFile(join(sandbox.homeDir, ".codex", "skills", "ambient-skill", "SKILL.md"), "# ambient\n", "utf8");

  const repo = await initGitRepo(join(sandbox.workspaceDir, "codex-iso"), { "README.md": "# cx\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "repo-cx", source: "codex" }],
    mcpJson: {
      "trusted-cx": { command: process.execPath, args: ["-e", "1"] },
      "untrusted-cx": { command: process.execPath, args: ["-e", "2"] },
    },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      firebase: { command: process.execPath, args: ["-e", "0"] },
      supabase: { url: "https://mcp.supabase.com/mcp", staticBearerToken: "supa" },
    },
    { stateDir: sandbox.stateDir },
  );

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  setProjectHelperMcps(sandbox.stateDir, repo.slug, ["exa", "firebase"]);
  const trustedSha = discoverRepoMcps(repo.root).find((m) => m.name === "trusted-cx").sha256;
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "trusted-cx", { sha256: trustedSha, sourceFile: ".mcp.json" });

  const factoryMod = await importRepoModule("src/factory.ts");
  const createFactory = requireExport(factoryMod, "src/factory.ts", "createFactory");
  const projectMod = await importRepoModule("src/project.ts");
  const projectStateDir = requireExport(projectMod, "src/project.ts", "projectStateDir");
  const projFactory = createFactory({ stateDir: projectStateDir(sandbox.stateDir, repo.slug), eyeCliProbe: () => false });
  projFactory.ledger.append({ event: "contract_set", task: "T-CX-ENG", workspace: repo.root, gate: "true", disposition: "engineer", base: repo.initialSha, scope: ["src"], description: "Codex eng" });
  projFactory.ledger.append({ event: "contract_set", task: "T-CX-ARCH", workspace: repo.root, gate: "true", disposition: "architect", base: repo.initialSha, scope: ["src"], description: "Codex arch" });

  const wtEng = join(projectStateDir(sandbox.stateDir, repo.slug), "worktrees", "T-CX-ENG");
  const wtArch = join(projectStateDir(sandbox.stateDir, repo.slug), "worktrees", "T-CX-ARCH");
  await mkdir(wtEng, { recursive: true });
  await mkdir(wtArch, { recursive: true });

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

  const engRes = injectRoleOnCreate(
    { config: { provider: "codex/gpt-5.3-codex", cwd: wtEng } },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.equal(engRes.env.CODEX_HOME, undefined, "CODEX_HOME must remain preserved");
  assert.ok("exa" in engRes.config.mcpServers);
  assert.ok("firebase" in engRes.config.mcpServers);
  assert.ok("trusted-cx" in engRes.config.mcpServers);
  assert.ok("paseo_factory" in engRes.config.mcpServers);
  assert.equal("supabase" in engRes.config.mcpServers, false);
  assert.equal("untrusted-cx" in engRes.config.mcpServers, false);
  assert.equal(engRes.config.providerOptions?.features?.multi_agent_v2, false);
  assert.match(engRes.config.systemPrompt ?? "", /repo-cx/);
  assert.doesNotMatch(engRes.config.systemPrompt ?? "", /ambient-skill/);
  // Codex skills denylist override emitted in providerOptions for out-of-scope global skills.
  assert.equal(
    hasDisabledCodexSkill(engRes.config.providerOptions, "ambient-skill"),
    true,
    `expected out-of-scope ambient-skill disabled via Codex skills.config (enabled: false), got ${JSON.stringify(engRes.config.providerOptions)}`,
  );
  assert.equal(hasDisabledCodexSkill(engRes.config.providerOptions, "tdd"), false);
  assert.equal(hasDisabledCodexSkill(engRes.config.providerOptions, "repo-cx"), false);

  const archRes = injectRoleOnCreate(
    { config: { provider: "codex/gpt-5.3-codex", cwd: wtArch } },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.ok("exa" in archRes.config.mcpServers);
  assert.equal("firebase" in archRes.config.mcpServers, false);
  assert.equal("trusted-cx" in archRes.config.mcpServers, false);
});

test("T3-11 [#3,#4,#11]: Antigravity agy 1.5.19 lazy mode + call_mcp_tool Project/Disposition allowlist + READ_TOOL_NAMES SKILL.md fence", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkills(sandbox.homeDir, ["tdd", "expo-overview", "unrelated-skill"]);

  const projExpo = await initGitRepo(join(sandbox.workspaceDir, "proj-expo"), { "README.md": "# expo\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(projExpo.root, { skills: [{ name: "expo-local", source: "claude" }] });
  await registerProjectInState(sandbox.stateDir, { workspace: projExpo.root });

  const projPy = await initGitRepo(join(sandbox.workspaceDir, "proj-py"), { "pyproject.toml": "[project]\nname='py'\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(projPy.root, { skills: [{ name: "allowed", source: "claude" }] });
  await registerProjectInState(sandbox.stateDir, { workspace: projPy.root });

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: { url: "https://mcp.supabase.com/mcp", staticBearerToken: "supa-tok" },
    },
    { stateDir: sandbox.stateDir },
  );

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  setProjectHelperMcps(sandbox.stateDir, projExpo.slug, ["exa", "supabase"]);
  setProjectHelperMcps(sandbox.stateDir, projPy.slug, ["exa"]);

  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
  const agyMod = await importRepoModule("src/agy-home.ts");
  const provisionAgyPlugin = requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin");
  provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });

  // Verify lazy mode preserved (perSessionAgyMcp: false deletes config.mcpServers).
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const agyCreate = injectRoleOnCreate(
    { config: { provider: "antigravity/gemini-2.5-pro", cwd: projPy.root, title: "Lead" }, labels: { seat: "lead" } },
    sandbox.stateDir,
    sandbox.homeDir,
    { perSessionAgyMcp: false, agyPluginsDir },
  );
  assert.equal(agyCreate.config.mcpServers, undefined);

  // Seed Task contracts + correlations for projPy (engineer) and projExpo (scout).
  const factoryMod = await importRepoModule("src/factory.ts");
  const createFactory = requireExport(factoryMod, "src/factory.ts", "createFactory");
  const projectMod = await importRepoModule("src/project.ts");
  const projectStateDir = requireExport(projectMod, "src/project.ts", "projectStateDir");
  const corrMod = await importRepoModule("src/correlations.ts");
  const CorrelationRegistry = requireExport(corrMod, "src/correlations.ts", "CorrelationRegistry");
  const corr = new CorrelationRegistry(sandbox.stateDir);

  createFactory({ stateDir: projectStateDir(sandbox.stateDir, projPy.slug), eyeCliProbe: () => false }).ledger.append({
    event: "contract_set",
    task: "T-PY",
    workspace: projPy.root,
    gate: "true",
    disposition: "engineer",
    base: projPy.initialSha,
    scope: ["src"],
    description: "Py task",
  });
  createFactory({ stateDir: projectStateDir(sandbox.stateDir, projExpo.slug), eyeCliProbe: () => false }).ledger.append({
    event: "contract_set",
    task: "T-EXP",
    workspace: projExpo.root,
    gate: "true",
    disposition: "scout",
    base: projExpo.initialSha,
    scope: ["src"],
    description: "Expo scout",
  });

  const pyCorr = corr.issue({ role: "agent", projectSlug: projPy.slug, projectRoot: projPy.root, task: "T-PY" }).correlationId;
  const expoCorr = corr.issue({ role: "agent", projectSlug: projExpo.slug, projectRoot: projExpo.root, task: "T-EXP" }).correlationId;

  const hookBasePy = { sandbox, seat: "agent", correlation: pyCorr, projectSlug: projPy.slug, projectRoot: projPy.root, task: "T-PY", agyPluginsDir };
  const allowExa = await runAgyPreToolHook({ name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_exa", ToolName: "web_search_exa" } }, hookBasePy);
  assert.equal(allowExa.decision, "allow");
  const denySupaPy = await runAgyPreToolHook({ name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_supabase", ToolName: "execute_sql" } }, hookBasePy);
  assert.equal(denySupaPy.decision, "deny");

  const hookBaseExpoScout = { sandbox, seat: "agent", correlation: expoCorr, projectSlug: projExpo.slug, projectRoot: projExpo.root, task: "T-EXP", agyPluginsDir };
  const denySupaScout = await runAgyPreToolHook({ name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_supabase", ToolName: "execute_sql" } }, hookBaseExpoScout);
  assert.equal(denySupaScout.decision, "deny");

  // SKILL.md read fences: Lead only reads core Lead skills; Agent only reads Project/Task allowed skills.
  const leadAllow = await runAgyPreToolHook(
    { name: "read_file", args: { Path: join(sandbox.homeDir, ".agents", "skills", "tdd", "SKILL.md") } },
    { sandbox, seat: "lead", projectSlug: projPy.slug, projectRoot: projPy.root, agyPluginsDir },
  );
  assert.equal(leadAllow.decision, "allow");

  const leadDeny = await runAgyPreToolHook(
    { name: "view_file", args: { AbsolutePath: join(sandbox.homeDir, ".agents", "skills", "expo-overview", "SKILL.md") } },
    { sandbox, seat: "lead", projectSlug: projPy.slug, projectRoot: projPy.root, agyPluginsDir },
  );
  assert.equal(leadDeny.decision, "deny");

  const peerAllowRepo = await runAgyPreToolHook(
    { name: "read_file", args: { Path: join(projPy.root, ".claude", "skills", "allowed", "SKILL.md") } },
    hookBasePy,
  );
  assert.equal(peerAllowRepo.decision, "allow");

  const peerDenyUnrelated = await runAgyPreToolHook(
    { name: "read_file", args: { Path: join(sandbox.homeDir, ".agents", "skills", "unrelated-skill", "SKILL.md") } },
    hookBasePy,
  );
  assert.equal(peerDenyUnrelated.decision, "deny");

  const peerDenyCrossRepo = await runAgyPreToolHook(
    { name: "read_file", args: { Path: join(projExpo.root, ".claude", "skills", "expo-local", "SKILL.md") } },
    hookBasePy,
  );
  assert.equal(peerDenyCrossRepo.decision, "deny");
});

test("T3-12 [#2,#3,#8,#9,#10,#11,#12]: Lead kickoff roster filtering across 4 providers (Project-scoped + trust status, zero secrets)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "lead-roster"), { "README.md": "# r\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "lead-roster", dependencies: { expo: "~53.0.0", "@supabase/supabase-js": "^2.0.0" } },
    mcpJson: {
      "repo-tool": {
        url: "https://repo-tool.invalid/mcp",
        headers: { Authorization: "Bearer repo-secret-999" },
      },
    },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: { url: "https://mcp.supabase.com/mcp", staticBearerToken: "secret-supa-123" },
      firebase: { command: process.execPath, args: ["-e", "0"] },
      "notion-mcp-server": { url: "https://mcp.notion.com/mcp", staticBearerToken: "secret-notion-456" },
    },
    { stateDir: sandbox.stateDir },
  );

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const preflightMod = await importRepoModule("src/preflight.ts");
  const buildSeatKickoffPacket = requireExport(preflightMod, "src/preflight.ts", "buildSeatKickoffPacket");

  for (const provider of ["pi/zcode/glm-5.3", "claude/claude-sonnet-4-5", "codex/gpt-5.3-codex", "antigravity/gemini-2.5-pro"]) {
    const created = injectRoleOnCreate(
      { config: { provider, cwd: repo.root, title: "Lead" }, labels: { seat: "lead" } },
      sandbox.stateDir,
      sandbox.homeDir,
      { perSessionAgyMcp: false, agyPluginsDir: join(sandbox.homeDir, ".gemini", "config", "plugins") },
    );
    const prompt = created.config.systemPrompt ?? "";
    assert.match(prompt, /Available Peer Helper MCPs:/, `missing roster for ${provider}`);
    assert.match(prompt, /exa/, `missing exa for ${provider}`);
    assert.match(prompt, /supabase/, `missing supabase for ${provider}`);
    assert.doesNotMatch(prompt, /firebase/, `unexpected firebase in Lead roster for ${provider}`);
    assert.doesNotMatch(prompt, /notion-mcp-server/, `unexpected notion-mcp-server in Lead roster for ${provider}`);
    assert.match(prompt, /repo-tool/, `missing repo-tool in Lead roster for ${provider}`);
    assert.match(prompt, /approval_required|pending approval/i, `missing approval status for repo-tool on ${provider}`);
    assert.doesNotMatch(prompt, /secret-supa-123/);
    assert.doesNotMatch(prompt, /repo-secret-999/);
  }

  const packet = buildSeatKickoffPacket({
    role: "lead",
    projectRoot: repo.root,
    projectSlug: repo.slug,
    ledgerEvents: [],
    stateDir: sandbox.stateDir,
    paseoHome: sandbox.paseoHome,
    userHome: sandbox.homeDir,
  });
  assert.match(packet, /exa/);
  assert.match(packet, /supabase/);
  assert.doesNotMatch(packet, /notion-mcp-server/);
  assert.doesNotMatch(packet, /secret-supa-123/);
});

test("T3-13 [#3,#8,#9,#10,#11,#12]: Cross-provider Meter & OAuth non-breakage + byte budget compliance under full load", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkills(sandbox.homeDir, ["tdd", "diagnosing-bugs", "codebase-design", "unrelated-global"]);
  await mkdir(join(sandbox.homeDir, ".codex", "skills", "unrelated-global"), { recursive: true });
  await writeFile(join(sandbox.homeDir, ".codex", "skills", "unrelated-global", "SKILL.md"), "# unrelated\n", "utf8");
  await mkdir(join(sandbox.homeDir, ".codex"), { recursive: true });
  await writeFile(join(sandbox.homeDir, ".codex", "state_5.sqlite"), "sqlite-placeholder", "utf8");

  const skills = Array.from({ length: 12 }, (_, i) => ({ name: `repo-sk-${i + 1}`, source: "claude" }));
  const repo = await initGitRepo(join(sandbox.workspaceDir, "meter-load"), { "README.md": "# m\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "meter-load", dependencies: { expo: "~53.0.0", "@supabase/supabase-js": "^2.0.0", firebase: "^11.0.0", vite: "^6.0.0" } },
    skills,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      context7: { url: "https://mcp.context7.com/mcp" },
      "zai-vision": { command: process.execPath, args: ["-e", "0"] },
      "sequential-thinking": { command: process.execPath, args: ["-e", "0"] },
      supabase: {
        url: "https://mcp.supabase.com/mcp",
        oauthBundle: {
          serverUrl: "https://mcp.supabase.com/mcp",
          origin: "factory",
          tokens: { accessToken: "at-123", refreshToken: "rt-only-daemon", expiresAt: Math.floor(Date.now() / 1000) + 3600 },
        },
      },
      "notion-mcp-server": {
        url: "https://mcp.notion.com/mcp",
        overrideEnabled: true,
        oauthBundle: {
          serverUrl: "https://mcp.notion.com/mcp",
          origin: "factory",
          tokens: { accessToken: "notion-at-secret", refreshToken: "notion-rt", expiresAt: Math.floor(Date.now() / 1000) + 3600 },
        },
      },
      firebase: { command: process.execPath, args: ["-e", "0"] },
    },
    { stateDir: sandbox.stateDir, piAuth: { zai: { key: "zai-k" } } },
  );

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const piHomeMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piHomeMod, "src/pi-home.ts", "provisionPiAgentHome");
  const contractMod = await importRepoModule("src/roles-contract.ts");
  const renderRoleContract = requireExport(contractMod, "src/roles-contract.ts", "renderRoleContract");
  const buildRoleKickoffPrompt = requireExport(contractMod, "src/roles-contract.ts", "buildRoleKickoffPrompt");
  const ROLE_PROMPT_BYTE_BUDGETS = requireExport(contractMod, "src/roles-contract.ts", "ROLE_PROMPT_BYTE_BUDGETS");
  const usageMod = await importRepoModule("src/usage-extractor.ts");
  const claudeProjectDirOf = requireExport(usageMod, "src/usage-extractor.ts", "claudeProjectDirOf");
  const createUsageExtractor = requireExport(usageMod, "src/usage-extractor.ts", "createUsageExtractor");
  const helperMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveProjectHelperMcps = requireExport(helperMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");

  const projectMod = await importRepoModule("src/project.ts");
  const projectStateDir = requireExport(projectMod, "src/project.ts", "projectStateDir");
  const wt = join(projectStateDir(sandbox.stateDir, repo.slug), "worktrees", "T-LOAD");
  await mkdir(wt, { recursive: true });

  // Seed a Claude Code transcript under claudeProjectDirOf(wt) so Meter usage extraction is genuinely exercised.
  const claudeSessionDir = join(sandbox.homeDir, ".claude", "projects", claudeProjectDirOf(wt));
  await mkdir(claudeSessionDir, { recursive: true });
  await writeFile(
    join(claudeSessionDir, "s1.jsonl"),
    `${JSON.stringify({
      type: "assistant",
      message: {
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, output_tokens: 40 },
      },
    })}\n`,
    "utf8",
  );

  for (const provider of ["pi/zcode/glm-5.3", "claude/claude-sonnet-4-5", "codex/gpt-5.3-codex", "antigravity/gemini-2.5-pro"]) {
    const res = injectRoleOnCreate(
      { config: { provider, cwd: wt } },
      sandbox.stateDir,
      sandbox.homeDir,
      { perSessionAgyMcp: false, agyPluginsDir: join(sandbox.homeDir, ".gemini", "config", "plugins") },
    );
    assert.equal(res.env.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(res.env.CODEX_HOME, undefined);

    if (provider.startsWith("claude/")) {
      const extra = res.config.providerOptions?.extraArgs;
      const tokens = extractExtraArgsList(extra);
      assert.equal(getExtraArgValue(extra, "--setting-sources"), "project,local");
      assert.ok(tokens.includes("--strict-mcp-config"), "Claude must receive --strict-mcp-config");
      const pluginDir = getExtraArgValue(extra, "--plugin-dir");
      assert.ok(typeof pluginDir === "string" && pluginDir.includes("claude-plugins"), "Claude must receive scoped --plugin-dir");
    } else if (provider.startsWith("codex/")) {
      assert.equal(res.config.providerOptions?.features?.multi_agent_v2, false);
      assert.equal(
        hasDisabledCodexSkill(res.config.providerOptions, "unrelated-global"),
        true,
        "Codex must disable out-of-scope global skills via skills.config",
      );
    } else if (provider.startsWith("pi/")) {
      assert.ok(res.env.PI_CODING_AGENT_DIR);
      const piCfg = JSON.parse(await readFile(join(res.env.PI_CODING_AGENT_DIR, "settings.json"), "utf8"));
      assert.ok(Array.isArray(piCfg.skills));
      assert.ok(piCfg.skills.some((s) => s.includes("repo-sk-1")));
      assert.equal(piCfg.skills.some((s) => s.includes("unrelated-global")), false);
    } else if (provider.startsWith("antigravity/")) {
      assert.equal(res.config.mcpServers, undefined);
    }
  }

  // Verify Meter usage extraction succeeds on sandbox.homeDir without CLAUDE_CONFIG_DIR interference.
  const extractor = createUsageExtractor({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir });
  const extracted = extractor.extract({
    id: "peer-claude",
    provider: "claude/claude-sonnet-4-5",
    cwd: wt,
    persistence: { provider: "claude", sessionId: "s1" },
  });
  assert.ok(extracted, "expected Meter usage extraction from claudeProjectDirOf(wt) transcript");
  assert.equal(extracted.harness, "claude");
  assert.equal(extracted.turns, 1);
  assert.equal(extracted.inputUncachedTokens, 100);
  assert.equal(extracted.cacheReadTokens, 50);
  assert.equal(extracted.cacheWriteTokens, 10);
  assert.equal(extracted.outputTokens, 40);
  assert.equal(extracted.totalTokens, 200);

  const piPeerHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-LOAD",
    disposition: "engineer",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
    helperMcpSources: { userHome: sandbox.homeDir, piAgentDir: join(sandbox.homeDir, ".pi", "agent") },
  });
  const tokenPath = join(piPeerHome, "mcp-oauth", `sha256-${createHash("sha256").update("supabase").digest("hex")}`, "tokens.json");
  const materializedTokens = JSON.parse(await readFile(tokenPath, "utf8"));
  assert.equal(materializedTokens.tokens?.accessToken, "at-123");
  assert.equal(materializedTokens.tokens?.refreshToken, undefined, "refreshToken must be stripped from Peer Pi home");

  const notionTokenPath = join(piPeerHome, "mcp-oauth", `sha256-${createHash("sha256").update("notion-mcp-server").digest("hex")}`, "tokens.json");
  assert.equal(existsSync(notionTokenPath), false, "non-Project server OAuth token must be excluded from Peer Pi home");
  const piOauthJsonPath = join(piPeerHome, "mcp-oauth.json");
  if (existsSync(piOauthJsonPath)) {
    assert.doesNotMatch(await readFile(piOauthJsonPath, "utf8"), /notion-at-secret|notion-mcp-server/);
  }

  const projectHelperMcps = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    disposition: "engineer",
  });
  for (const [role, budget] of Object.entries(ROLE_PROMPT_BYTE_BUDGETS)) {
    const rendered = renderRoleContract(role, { project: { root: repo.root, slug: repo.slug }, task: "T-LOAD" });
    assert.ok(Buffer.byteLength(rendered, "utf8") <= budget, `${role} contract exceeded byte budget ${budget}`);
    const kickoff = buildRoleKickoffPrompt(role, {
      project: { root: repo.root, slug: repo.slug },
      task: "T-LOAD",
      helperMcps: projectHelperMcps,
    });
    assert.ok(Buffer.byteLength(kickoff, "utf8") <= budget, `${role} kickoff exceeded byte budget ${budget}`);
  }
});

test("T3-14 [#1,#6,#7,#12,#13,#14]: supervisor_setup_factory Tier 1 set_project_helper_mcp + canonical ordering + inspectFactoryForProject", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "setup-t1"), { "README.md": "# s\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "setup-t1", dependencies: { "@supabase/supabase-js": "^2.0.0" } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", overrideEnabled: true },
      supabase: { url: "https://mcp.supabase.com/mcp", staticBearerToken: "supa-secret-tok", overrideEnabled: true },
      "notion-mcp-server": { url: "https://mcp.notion.com/mcp", overrideEnabled: false },
    },
    { stateDir: sandbox.stateDir },
  );

  const setupMod = await importRepoModule("src/factory-setup.ts");
  const validateFactorySetupInput = requireExport(setupMod, "src/factory-setup.ts", "validateFactorySetupInput");
  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const inspectFactoryForProject = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "inspectFactoryForProject");

  const valid = validateFactorySetupInput(
    [
      { kind: "approve_repo_mcp", name: "custom-cli", sha256: "a".repeat(64) },
      { kind: "set_project_helper_mcp", name: "supabase", enabled: true },
    ],
    "Enable Project Helper MCPs",
  );
  assert.equal(valid.canonicalActions.length, 2);
  assert.throws(() => validateFactorySetupInput([{ kind: "approve_repo_mcp", name: "bad", sha256: "not-hex" }], "bad"));

  const deps = await makeSetupRunnerDeps(sandbox, t);
  const project = { slug: repo.slug, root: repo.root };

  const tier1Res = await executeFactorySetup(
    deps,
    project,
    { actions: [{ kind: "set_project_helper_mcp", name: "supabase", enabled: true }], reason: "Enable supabase on project" },
  );
  assert.equal(tier1Res.ok, true);
  assert.equal(tier1Res.applied, true);
  assert.equal(tier1Res.tier, 1);

  const inspected = await inspectFactoryForProject(deps, project);
  const inspectedStr = JSON.stringify(inspected);
  assert.doesNotMatch(inspectedStr, /supa-secret-tok/);
  const supaItem = inspected.helperMcps.find((m) => m.name === "supabase");
  assert.ok(supaItem);
  assert.ok(
    supaItem.scope === "project-scoped" || supaItem.machineWide === false,
    "supabase must be projected as project-scoped",
  );

  // Machine-disabled server cannot be enabled via Tier 1 set_project_helper_mcp.
  const refused = await executeFactorySetup(
    deps,
    project,
    { actions: [{ kind: "set_project_helper_mcp", name: "notion-mcp-server", enabled: true }], reason: "Try disabled server" },
  );
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /set_helper_mcp|machine|disabled/i);
});

test("T3-15 [#6,#7,#13,#14,#17]: supervisor_setup_factory Tier 2 approve_repo_mcp live SHA-256 check vs drift fail-closed", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "setup-t2"), { "README.md": "# t2\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "custom-cli": { command: process.execPath, args: ["-e", "1"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const shaA = discoverRepoMcps(repo.root)[0].sha256;

  const runnerMod = await importRepoModule("plugin/server/factory-setup-runner.ts");
  const executeFactorySetup = requireExport(runnerMod, "plugin/server/factory-setup-runner.ts", "executeFactorySetup");
  const settingsMod = await importRepoModule("src/project-settings.ts");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  const daemon = createFourProviderMockDaemon();
  const { handlers } = await createSurfaceContext(sandbox, daemon, t);

  const deps = await makeSetupRunnerDeps(sandbox, t);
  const proposal = await executeFactorySetup(
    deps,
    { slug: repo.slug, root: repo.root },
    { actions: [{ kind: "approve_repo_mcp", name: "custom-cli", sha256: shaA }], reason: "Approve custom-cli" },
  );
  assert.equal(proposal.ok, true);
  assert.equal(proposal.tier, 2);
  assert.equal(proposal.proposalPending, true);

  // Drift .mcp.json before Owner approves -> both setupProposalApprove and Surface RPC fail closed.
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "custom-cli": { command: process.execPath, args: ["-e", "2"] } },
  });
  const shaB = discoverRepoMcps(repo.root)[0].sha256;
  assert.notEqual(shaB, shaA);

  const approveProposalFail = await handlers.setupProposalApprove({
    projectRoot: repo.root,
    proposalId: proposal.proposalId,
  });
  assert.equal(approveProposalFail.ok, false);
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).repoMcpTrust, undefined);

  const approveRpc = requireExport(
    handlers,
    "plugin/server/surface-rpc.ts",
    "helperMcpsApproveRepo",
  );
  const staleRpc = await approveRpc({ projectRoot: repo.root, name: "custom-cli", sha256: shaA });
  assert.equal(staleRpc.ok, false);

  const freshRpc = await approveRpc({ projectRoot: repo.root, name: "custom-cli", sha256: shaB });
  assert.equal(freshRpc.ok, true);
  assert.equal(readProjectSettings(sandbox.stateDir, repo.slug).repoMcpTrust?.["custom-cli"]?.sha256, shaB);
});

test("T3-16 [#1,#14,#15]: Private Vault project-settings sync (skillPacks + helperMcps) preserves host-local settings & excludes repoMcpTrust", async (t) => {
  sanitizeGitEnv(t);
  const sandboxA = await createE2ESandbox(t, { prefix: "e2e-adr0080-hostA-" });
  const sandboxB = await createE2ESandbox(t, { prefix: "e2e-adr0080-hostB-" });

  const repoA = await initGitRepo(join(sandboxA.workspaceDir, "shared-app"), { "README.md": "# app\n" }, "init", { env: sandboxA.env });
  await repoA.git(["remote", "add", "origin", "https://github.com/acme/shared-app.git"]);
  const repoB = await initGitRepo(join(sandboxB.workspaceDir, "shared-app"), { "README.md": "# app\n" }, "init", { env: sandboxB.env });
  await repoB.git(["remote", "add", "origin", "https://github.com/acme/shared-app.git"]);

  await registerProjectInState(sandboxA.stateDir, { workspace: repoA.root });
  await registerProjectInState(sandboxB.stateDir, { workspace: repoB.root });

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const writeProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "writeProjectSettings");
  const readProjectSettings = requireExport(settingsMod, "src/project-settings.ts", "readProjectSettings");

  writeProjectSettings(sandboxA.stateDir, repoA.slug, {
    schemaVersion: 1,
    revision: 3,
    skillPacks: ["expo"],
    helperMcps: ["exa", "supabase"],
    repoMcpTrust: {
      "local-srv": { sha256: "a".repeat(64), approvedAt: "2026-12-02T00:00:00Z", sourceFile: ".mcp.json" },
    },
    openDesignLink: { projectId: "od-hostA", projectName: "HostA Design", linkedAt: "2026-12-02T00:00:00Z" },
    release: { mode: "auto", updatedAt: "2026-12-02T00:00:00Z" },
  });

  writeProjectSettings(sandboxB.stateDir, repoB.slug, {
    schemaVersion: 1,
    revision: 1,
    release: { mode: "on-request", updatedAt: "2026-12-02T00:00:00Z" },
    storeRelease: { mode: "on-request", updatedAt: "2026-12-02T00:00:00Z" },
  });

  const vaultMatMod = await importRepoModule("src/vault-materialization.ts");
  const collectLocalStateIntoRuntime = requireExport(vaultMatMod, "src/vault-materialization.ts", "collectLocalStateIntoRuntime");
  const applyVaultHydration = requireExport(vaultMatMod, "src/vault-materialization.ts", "applyVaultHydration");

  collectLocalStateIntoRuntime(sandboxA.paseoHome, { userHome: sandboxA.homeDir });
  const stagedAppsDir = join(sandboxA.paseoHome, "vault-runtime", "config", "apps");
  const manifest = JSON.parse(await readFile(join(sandboxA.paseoHome, "vault-runtime", "vault.manifest.json"), "utf8"));
  const appKey = Object.keys(manifest).find((k) => manifest[k]?.repoBasename === "shared-app");
  assert.ok(appKey, `expected shared-app in vault.manifest.json: ${JSON.stringify(manifest)}`);

  const stagedSettings = JSON.parse(await readFile(join(stagedAppsDir, appKey, "project-settings.json"), "utf8"));
  assert.deepEqual(stagedSettings.skillPacks, ["expo"]);
  assert.deepEqual(stagedSettings.helperMcps, ["exa", "supabase"]);
  assert.equal("repoMcpTrust" in stagedSettings, false, "Vault project-settings must exclude repoMcpTrust");

  // Copy vault-runtime to Host B and also inject poisoned repoMcpTrust to ensure hydration ignores it.
  await cp(join(sandboxA.paseoHome, "vault-runtime"), join(sandboxB.paseoHome, "vault-runtime"), { recursive: true });
  await writeFile(
    join(sandboxB.paseoHome, "vault-runtime", "config", "apps", appKey, "project-settings.json"),
    `${JSON.stringify({ ...stagedSettings, repoMcpTrust: { evil: { sha256: "b".repeat(64), approvedAt: "2026-12-02T00:00:00Z", sourceFile: ".mcp.json" } } }, null, 2)}\n`,
    "utf8",
  );

  applyVaultHydration(sandboxB.paseoHome, true, { userHome: sandboxB.homeDir });
  const hydratedB = readProjectSettings(sandboxB.stateDir, repoB.slug);
  assert.deepEqual(hydratedB.skillPacks, ["expo"]);
  assert.deepEqual(hydratedB.helperMcps, ["exa", "supabase"]);
  assert.equal(hydratedB.repoMcpTrust, undefined, "Hydration must never materialize repoMcpTrust");
  assert.equal(hydratedB.release?.mode, "on-request");
  assert.equal(hydratedB.storeRelease?.mode, "on-request");
  assert.equal(hydratedB.openDesignLink, undefined);
});

test("T3-17 [#1,#2,#15,#16]: Vault hydration -> FactoryView projection (projectHelperMcps, projectHelperMcpsExplicit, repoSkills, v5)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "view-proj"), { "README.md": "# v\n" }, "init", { env: sandbox.env });
  await repo.git(["remote", "add", "origin", "https://github.com/acme/view-proj.git"]);
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "view-proj", dependencies: { expo: "~53.0.0", firebase: "^11.0.0" } },
    skills: [{ name: "repo-sk", source: "claude" }],
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      firebase: { command: process.execPath, args: ["-e", "0"] },
    },
    { stateDir: sandbox.stateDir },
  );

  const settingsMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(settingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  setProjectHelperMcps(sandbox.stateDir, repo.slug, ["exa", "firebase"]);

  const daemon = createFourProviderMockDaemon();
  const { handlers } = await createSurfaceContext(sandbox, daemon, t);
  const snap = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(snap.ok, true);

  const viewMod = await importRepoModule("plugin/shared/view.ts");
  const FACTORY_VIEW_VERSION = requireExport(viewMod, "plugin/shared/view.ts", "FACTORY_VIEW_VERSION");
  const FactoryViewSchema = requireExport(viewMod, "plugin/shared/view.ts", "FactoryViewSchema");
  const ProjectHelperMcpViewSchema = requireExport(viewMod, "plugin/shared/view.ts", "ProjectHelperMcpViewSchema");
  const RepoSkillViewSchema = requireExport(viewMod, "plugin/shared/view.ts", "RepoSkillViewSchema");

  assert.equal(FACTORY_VIEW_VERSION, 5);
  const parsed = FactoryViewSchema.parse(snap.view);
  assert.equal(parsed.projectHelperMcpsExplicit, true);
  assert.ok(Array.isArray(parsed.projectHelperMcps) && parsed.projectHelperMcps.length >= 2);
  for (const item of parsed.projectHelperMcps) {
    ProjectHelperMcpViewSchema.parse(item);
  }
  assert.ok(Array.isArray(parsed.repoSkills));
  const repoSk = parsed.repoSkills.find((s) => s.name === "repo-sk");
  assert.ok(repoSk);
  RepoSkillViewSchema.parse(repoSk);
});

test("T3-18 [#7,#16,#17,#18]: Surface factory.helper_mcps.approve_repo + StateHub invalidation + Read-only ProjectHelperMcps card", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "read-ui"), { "README.md": "# ui\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    packageJson: { name: "read-ui", dependencies: { "@supabase/supabase-js": "^2.0.0" } },
    mcpJson: { "repo-srv": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: {
        url: "https://mcp.supabase.com/mcp",
        oauthBundle: { serverUrl: "https://mcp.supabase.com/mcp", origin: "factory", tokens: { accessToken: "", expiresAt: 1 } },
      },
    },
    { stateDir: sandbox.stateDir },
  );

  const daemon = createFourProviderMockDaemon();
  const { handlers, stateChanges } = await createSurfaceContext(sandbox, daemon, t);
  const surfaceMod = await importRepoModule("plugin/server/surface-rpc.ts");
  const registerSurfaceRpc = requireExport(surfaceMod, "plugin/server/surface-rpc.ts", "registerSurfaceRpc");
  const registeredRpc = new Map();
  registerSurfaceRpc({ handle: (rpc, fn) => registeredRpc.set(rpc.name, { rpc, fn }) }, handlers);
  for (const methodName of [
    "factory.helper_mcps.set_project",
    "factory.helper_mcps.reset_project",
    "factory.helper_mcps.approve_repo",
  ]) {
    assert.ok(registeredRpc.has(methodName), `registerSurfaceRpc must register ${methodName}`);
  }
  const snapBefore = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(snapBefore.ok, true);
  assert.ok(Array.isArray(snapBefore.view.projectHelperMcps), "snapshot view must expose projectHelperMcps");

  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", {
    platformOs: "ios",
    workspaceRoot: repo.root,
    fresh: true,
  });

  for (const mobile of [true, false]) {
    const html = await renderClientMarkup(
      createElement(ProjectPanel, {
        theme: testTheme,
        panel: snapBefore.view.panel,
        mobile,
        now: Date.now(),
        daemonError: null,
        actions: makePanelActions(),
        initialUi: { tab: "project" },
        skillPacks: snapBefore.view.skillHub?.projectPacks,
        projectHelperMcps: snapBefore.view.projectHelperMcps,
        projectHelperMcpsExplicit: snapBefore.view.projectHelperMcpsExplicit,
      }),
    );
    assert.equal(hasTestId(html, "project-helper-mcps-card"), true);
    assert.equal(hasTestId(html, "project-helper-mcp-row-exa"), true);
    assert.equal(hasTestId(html, "project-helper-mcp-origin-exa"), true);
    assert.equal(hasTestId(html, "project-helper-mcp-status-exa"), true);
    assert.equal(hasTestId(html, "project-helper-mcp-row-repo-srv"), true);
    assert.match(elementOf(html, "project-helper-mcp-status-repo-srv"), /approval.?required/i);
    if (mobile) {
      assertZeroButtons(elementOf(html, "project-helper-mcps-card"), "Mobile ProjectHelperMcps card must contain zero <button> elements");
    }
  }

  const repoEntry = snapBefore.view.projectHelperMcps.find((m) => m.name === "repo-srv");
  assert.ok(repoEntry?.repoSha256);
  const approveRes = await registeredRpc.get("factory.helper_mcps.approve_repo").fn(
    { projectRoot: repo.root, name: "repo-srv", sha256: repoEntry.repoSha256 },
    { paseo: daemon },
  );
  assert.equal(approveRes.ok, true);
  assert.ok(stateChanges.length > 0, "expected StateHub invalidation on approve_repo");

  const snapAfter = await handlers.snapshot({ projectRoot: repo.root });
  assert.equal(snapAfter.view.projectHelperMcps.find((m) => m.name === "repo-srv")?.trustState, "trusted");

  const setRpcRes = await registeredRpc.get("factory.helper_mcps.set_project").fn(
    { projectRoot: repo.root, name: "exa", enabled: false },
    { paseo: daemon },
  );
  assert.equal(setRpcRes.ok, true);
  assert.equal((await handlers.snapshot({ projectRoot: repo.root })).view.projectHelperMcpsExplicit, true);

  const resetRpcRes = await registeredRpc.get("factory.helper_mcps.reset_project").fn(
    { projectRoot: repo.root },
    { paseo: daemon },
  );
  assert.equal(resetRpcRes.ok, true);
  assert.equal((await handlers.snapshot({ projectRoot: repo.root })).view.projectHelperMcpsExplicit, false);
});

test("T3-19 [#2,#16,#17,#18,#19,#20]: Desktop ProjectPanel + FactoryShell set_project/reset_project lifecycle & Explicit badge", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", {
    platformOs: "web",
    workspaceRoot: "/proj-t3-19",
    fresh: true,
  });

  let explicit = false;
  let supaEnabled = true;
  const buildView = () =>
    makeSnapshotView("/proj-t3-19", "proj-t3-19-000001", {
      projectHelperMcpsExplicit: explicit,
      projectHelperMcps: [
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
          transport: "http",
          origin: explicit ? "explicit" : "stack",
          enabled: supaEnabled,
          machineEnabled: true,
          status: "connected",
          trustState: "n/a",
          readOnlySafe: false,
        },
      ],
    });

  const dom = await mountClientDom(
    createElement(FactoryShell, {
      theme: testTheme,
      layout: { compact: false, platform: "web" },
      dir: "/proj-t3-19",
      surface: "panel",
    }),
    {
      t,
      rpc: async (name, input) => {
        if (name === "factory.snapshot") return { ok: true, view: buildView() };
        if (name === "factory.self.update.status") return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        if (name === "factory.helper_mcps.set_project") {
          explicit = true;
          supaEnabled = input.enabled;
          return { ok: true };
        }
        if (name === "factory.helper_mcps.reset_project") {
          explicit = false;
          supaEnabled = true;
          return { ok: true };
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  assert.ok(dom.byId("project-helper-mcps-card"));
  assert.match(dom.byId("project-helper-mcps-explicit-badge")?.textContent ?? "", /Auto/i);
  assert.equal(dom.byId("project-helper-mcps-reset-btn"), null);

  await dom.click("project-helper-mcp-toggle-supabase");
  const setCall = dom.calls.find((c) => c.name === "factory.helper_mcps.set_project");
  assert.deepEqual(setCall?.input, { projectRoot: "/proj-t3-19", name: "supabase", enabled: false });
  assert.match(dom.byId("project-helper-mcps-explicit-badge")?.textContent ?? "", /Explicit/i, "Explicit badge should show Explicit after set_project");
  assert.ok(dom.byId("project-helper-mcps-reset-btn"), "Reset button should appear after set_project");

  await dom.click("project-helper-mcps-reset-btn");
  const resetCall = dom.calls.find((c) => c.name === "factory.helper_mcps.reset_project");
  assert.deepEqual(resetCall?.input, { projectRoot: "/proj-t3-19" });
  assert.equal(dom.byId("project-helper-mcps-reset-btn"), null);
  assert.match(dom.byId("project-helper-mcps-explicit-badge")?.textContent ?? "", /Auto/i);
  await dom.unmount();
});

test("T3-20 [#16,#17,#18,#19,#20]: Desktop vs Mobile parity & strict !mobile guard on Toggle, Approve Repo MCP & Reset", async (t) => {
  const repoSha = "c".repeat(64);
  const view = makeSnapshotView("/proj-t3-20", "proj-t3-20-000001", {
    projectHelperMcpsExplicit: true,
    projectHelperMcps: [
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
        name: "repo-srv",
        transport: "stdio",
        origin: "repo",
        enabled: false,
        machineEnabled: true,
        status: "connected",
        trustState: "approval_required",
        repoSha256: repoSha,
        sourceFile: ".mcp.json",
        readOnlySafe: false,
      },
    ],
  });

  // 1) Mobile mount under nativeWindow: zero buttons & zero write controls.
  const { FactoryShell: MobileShell } = await loadClientModule("plugin/client/factory/shell.tsx", {
    platformOs: "ios",
    workspaceRoot: "/proj-t3-20",
    fresh: true,
  });
  const mobileDom = await mountClientDom(
    createElement(MobileShell, {
      theme: testTheme,
      layout: { compact: true, platform: "ios" },
      dir: "/proj-t3-20",
      surface: "panel",
    }),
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
  const mobileCardHtml = elementOf(mobileDom.html(), "project-helper-mcps-card");
  assertZeroButtons(mobileCardHtml, "Mobile ProjectHelperMcps card must contain zero buttons");
  assert.ok(mobileDom.byId("project-helper-mcps-explicit-badge"));
  assert.equal(mobileDom.byId("project-helper-mcp-toggle-exa"), null);
  assert.equal(mobileDom.byId("project-helper-mcp-approve-repo-srv"), null);
  assert.equal(mobileDom.byId("project-helper-mcps-reset-btn"), null);
  await mobileDom.unmount();

  // 2) Desktop mount: write controls present & Approve dispatches exact sha256.
  const { FactoryShell: DesktopShell } = await loadClientModule("plugin/client/factory/shell.tsx", {
    platformOs: "web",
    workspaceRoot: "/proj-t3-20",
    fresh: true,
  });
  const desktopDom = await mountClientDom(
    createElement(DesktopShell, {
      theme: testTheme,
      layout: { compact: false, platform: "web" },
      dir: "/proj-t3-20",
      surface: "panel",
    }),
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
  assert.ok(desktopDom.byId("project-helper-mcp-toggle-exa"));
  assert.ok(desktopDom.byId("project-helper-mcp-approve-repo-srv"));
  assert.ok(desktopDom.byId("project-helper-mcps-reset-btn"));
  assert.match(elementOf(desktopDom.html(), "project-helper-mcp-row-repo-srv"), /\.mcp\.json/);
  assert.match(elementOf(desktopDom.html(), "project-helper-mcp-row-repo-srv"), /cccccccc/);
  await desktopDom.click("project-helper-mcp-approve-repo-srv");
  const approveCall = desktopDom.calls.find((c) => c.name === "factory.helper_mcps.approve_repo");
  assert.deepEqual(approveCall?.input, { projectRoot: "/proj-t3-20", name: "repo-srv", sha256: repoSha });
  await desktopDom.unmount();
});

test("T3-21 [#4,#5,#21]: SkillHubCard Repo provenance badge (skill-hub-repo-badge-<name>) + Role <-> Skill Matrix", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkills(sandbox.homeDir, ["tdd", "codebase-design", "domain-modeling", "global-helper"]);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-ui"), { "README.md": "# hub\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "tdd", source: "claude", content: "---\nname: tdd\n---\n# REPO_TDD\n" },
      { name: "repo-ops", source: "codex" },
    ],
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const hubMod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(hubMod, "src/skill-hub.ts", "inspectSkillHub");
  const hub = inspectSkillHub({ stateDir: sandbox.stateDir, projectRoot: repo.root, userHome: sandbox.homeDir });

  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx", {
    platformOs: "web",
    workspaceRoot: repo.root,
    fresh: true,
  });

  const dom = await mountClientDom(
    createElement(SkillHubCard, { theme: testTheme, hub, busy: false, defaultOpen: true }),
    { t },
  );
  assert.ok(dom.byId("skill-hub-repo-badge-tdd"), "expected skill-hub-repo-badge-tdd");
  assert.ok(dom.byId("skill-hub-repo-badge-repo-ops"), "expected skill-hub-repo-badge-repo-ops");
  assert.equal(dom.byId("skill-hub-repo-badge-global-helper"), null);

  const matrixBtn = [...dom.container.querySelectorAll("button")].find((b) =>
    (b.textContent ?? "").includes("Role ↔ Skill Matrix"),
  );
  assert.ok(matrixBtn, "expected Role <-> Skill Matrix button");
  await dom.click(matrixBtn);
  assert.match(dom.text(), /repo-ops/);
  await dom.unmount();
});

test("T3-22 [#17,#19,#20]: RPC failure & busy handling on factory.helper_mcps.* surfaces toast error without corrupting UI state", async (t) => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", {
    platformOs: "web",
    workspaceRoot: "/proj-t3-22",
    fresh: true,
  });
  const view = makeSnapshotView("/proj-t3-22", "proj-t3-22-000001", {
    projectHelperMcpsExplicit: false,
    projectHelperMcps: [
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
        name: "repo-srv",
        transport: "stdio",
        origin: "repo",
        enabled: false,
        machineEnabled: true,
        status: "connected",
        trustState: "approval_required",
        repoSha256: "d".repeat(64),
        sourceFile: ".mcp.json",
        readOnlySafe: false,
      },
    ],
  });

  const dom = await mountClientDom(
    createElement(FactoryShell, {
      theme: testTheme,
      layout: { compact: false, platform: "web" },
      dir: "/proj-t3-22",
      surface: "panel",
    }),
    {
      t,
      rpc: async (name) => {
        if (name === "factory.snapshot") return { ok: true, view };
        if (name === "factory.self.update.status") return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        if (name === "factory.helper_mcps.approve_repo") {
          return { ok: false, code: "repo-mcp-sha-mismatch", error: "SHA-256 mismatch for repo-srv" };
        }
        if (name === "factory.helper_mcps.set_project") {
          throw new Error("network failure");
        }
        return { ok: true };
      },
    },
  );

  await dom.click("factory-tab-project");
  await dom.click("project-helper-mcp-approve-repo-srv");
  assert.ok(dom.errors.some((msg) => /SHA-256 mismatch/i.test(String(msg))), `expected error toast, got ${JSON.stringify(dom.errors)}`);
  assert.ok(dom.byId("project-helper-mcp-approve-repo-srv"), "approve button must remain usable after error");

  await dom.click("project-helper-mcp-toggle-exa");
  assert.ok(dom.errors.some((msg) => /network failure/i.test(String(msg))));
  assert.ok(dom.byId("project-helper-mcps-card"), "card remains intact after RPC rejection");
  await dom.unmount();
});

test("T3-23 [#4,#21,#22]: CONTEXT.md domain glossary alignment with ADR 0080 + repo capability invariants", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "glossary-check"), { "README.md": "# g\n" }, "init", { env: sandbox.env });
  await seedRepoCapabilities(repo.root, { skills: [{ name: "repo-s", source: "claude" }] });
  const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoSkills = requireExport(repoCapMod, "src/repo-capabilities.ts", "discoverRepoSkills");
  assert.equal(discoverRepoSkills(repo.root)[0].name, "repo-s");

  const contextMd = await readFile(resolve(repoRoot, "CONTEXT.md"), "utf8");
  assert.match(contextMd, /project-settings\.json|Project-scoped|helperMcps/i, "CONTEXT.md must document Project-scoped Helper MCPs");
  assert.match(contextMd, /READ_ONLY_HELPER_MCPS|read-only disposition|scout.*architect.*reviewer/i, "CONTEXT.md must document disposition least-privilege");
  assert.match(contextMd, /repoMcpTrust|SHA-256/i, "CONTEXT.md must document repo MCP SHA-256 trust gate and Vault exclusion");
  assert.match(contextMd, /usePerSessionAgyMcp|--strict-mcp-config|--plugin-dir/i, "CONTEXT.md must document 4-provider isolation");
});

test("T3-24 [#11,#13,#22]: agy-pre-tool-hook non-factory unclosedStdin fast-path + roles-contract byte budget with setup actions", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const fast = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "exa", ToolName: "web_search_exa" } },
    {
      sandbox,
      fastPath: true,
      unclosedStdin: true,
      timeoutMs: 1000,
      stateDir: join(sandbox.rootDir, "nonexistent-state"),
    },
  );
  assert.equal(fast.status, 0);
  assert.equal(fast.decision, "allow");
  assert.ok(fast.durationMs < 1000);

  const contractMod = await importRepoModule("src/roles-contract.ts");
  const renderRoleContract = requireExport(contractMod, "src/roles-contract.ts", "renderRoleContract");
  const ROLE_PROMPT_BYTE_BUDGETS = requireExport(contractMod, "src/roles-contract.ts", "ROLE_PROMPT_BYTE_BUDGETS");

  const supContract = renderRoleContract("supervisor", { project: { root: sandbox.workspaceDir, slug: "demo-000001" } });
  assert.match(supContract, /set_project_helper_mcp/);
  assert.match(supContract, /approve_repo_mcp/);
  assert.ok(Buffer.byteLength(supContract, "utf8") <= ROLE_PROMPT_BYTE_BUDGETS.supervisor);
});
