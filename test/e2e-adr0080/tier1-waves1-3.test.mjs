import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import {
  assertRepoClean,
  createE2ESandbox,
  importRepoModule,
  initGitRepo,
  registerProjectInState,
  repoRoot,
  requireExport,
  runAgyPreToolHook,
  runNodeCli,
  seedLedgerEvents,
  seedRepoCapabilities,
  seedUserHelperMcps,
  snapshotRepoTree,
} from "./helpers.mjs";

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
    for (const [key, descriptor] of guard.descriptors.entries()) {
      if (descriptor === undefined) {
        delete process.env[key];
      } else {
        Object.defineProperty(process.env, key, descriptor);
      }
    }
    delete globalThis[GIT_ENV_GUARD_SYM];
  }
});

// ---------------------------------------------------------------------------
// Local Opaque-Box Test Helpers (Sandbox-only, Zero Implementation Coupling)
// ---------------------------------------------------------------------------

async function sha256File(filePath) {
  const buf = await readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

async function seedGlobalSkill(homeDir, name, options = {}) {
  const content =
    options.content ??
    `---\nname: ${name}\ndescription: Global skill ${name}\n---\n# ${name}\n`;
  const roots = options.roots ?? ["agents"];
  const written = {};
  for (const root of roots) {
    const dir =
      root === "agents"
        ? join(homeDir, ".agents", "skills", name)
        : root === "codex"
          ? join(homeDir, ".codex", "skills", name)
          : root === "claude"
            ? join(homeDir, ".claude", "skills", name)
            : join(homeDir, ".gemini", "config", "skills", name);
    await mkdir(dir, { recursive: true });
    const skillMd = join(dir, "SKILL.md");
    await writeFile(skillMd, content, "utf8");
    written[root] = { dir, skillMd };
  }
  if (options.lockSource) {
    const lockPath = join(homeDir, ".agents", ".skill-lock.json");
    await mkdir(join(homeDir, ".agents"), { recursive: true });
    let lock = { version: 3, skills: {} };
    try {
      lock = JSON.parse(await readFile(lockPath, "utf8"));
      if (!lock.skills) lock.skills = {};
    } catch {
      // fresh lock
    }
    lock.skills[name] = {
      source: options.lockSource,
      sourceUrl: options.sourceUrl ?? `https://example.invalid/${options.lockSource}`,
      repoCommitSha: options.repoCommitSha ?? "abc123",
    };
    await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  }
  return written;
}

async function makeTaskWorktree(stateDir, slug, task) {
  const worktreeDir = join(stateDir, "projects", slug, "worktrees", task);
  await mkdir(worktreeDir, { recursive: true });
  return worktreeDir;
}

function readClaudeExtraArgs(extraArgs) {
  const flags = new Map();
  if (Array.isArray(extraArgs)) {
    for (let i = 0; i < extraArgs.length; i++) {
      const token = String(extraArgs[i]);
      if (!token.startsWith("--")) continue;
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags.set(token.slice(2, eq), token.slice(eq + 1));
      } else {
        const key = token.slice(2);
        const next = extraArgs[i + 1];
        if (next !== undefined && !String(next).startsWith("--")) {
          flags.set(key, String(next));
          i += 1;
        } else {
          flags.set(key, null);
        }
      }
    }
  } else if (extraArgs && typeof extraArgs === "object") {
    for (const [rawKey, val] of Object.entries(extraArgs)) {
      const key = rawKey.replace(/^--/, "");
      flags.set(key, val);
    }
  }
  return flags;
}

function readCodexDisabledSkills(providerOptions) {
  const disabled = [];
  const candidates = [
    providerOptions?.skills?.config,
    providerOptions?.config?.skills?.config,
  ];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry && typeof entry === "object" && entry.enabled === false) {
        disabled.push({
          path: typeof entry.path === "string" ? entry.path : undefined,
          name: typeof entry.name === "string" ? entry.name : undefined,
          enabled: entry.enabled,
        });
      }
    }
  }
  const extra = providerOptions?.extraArgs;
  const tokens = Array.isArray(extra)
    ? extra
    : extra && typeof extra === "object"
      ? Object.entries(extra).flatMap(([k, v]) => (v === null ? [k] : [k, String(v)]))
      : [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = String(tokens[i]);
    const val = tok === "-c" || tok === "--config" ? String(tokens[i + 1] ?? "") : tok;
    if (val.includes("skills.config") && val.includes("enabled") && val.includes("false")) {
      disabled.push({ raw: val, enabled: false });
    }
  }
  return disabled;
}

async function seedAgyMcpConfig(pluginsDir, stateDir, helperNames = []) {
  const pluginDir = join(pluginsDir, "paseo-factory");
  await mkdir(pluginDir, { recursive: true });
  const mcpServers = {
    paseo_factory: {
      command: process.execPath,
      args: [join(stateDir, "bin", "bridge.mjs"), "--state-dir", stateDir],
    },
  };
  for (const name of helperNames) {
    const key = `helper_${name.replace(/[^A-Za-z0-9_-]/g, "_")}`;
    mcpServers[key] = {
      command: process.execPath,
      args: ["-e", "0"],
    };
  }
  await writeFile(
    join(pluginDir, "mcp_config.json"),
    `${JSON.stringify({ mcpServers }, null, 2)}\n`,
    "utf8",
  );
  return pluginDir;
}

// ===========================================================================
// Feature #1: ProjectSettings Schema Extension (6 Tier 1 Tests)
// ===========================================================================

test("F1-T1-01: Default absent project-settings.json & backward compatibility with legacy fields", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const psMod = await importRepoModule("src/project-settings.ts");
  const readProjectSettings = requireExport(psMod, "src/project-settings.ts", "readProjectSettings");
  const projectSettingsPath = requireExport(psMod, "src/project-settings.ts", "projectSettingsPath");
  const projectSettingsAreValid = requireExport(psMod, "src/project-settings.ts", "projectSettingsAreValid");

  const slug = "demo-123456";
  const initial = readProjectSettings(sandbox.stateDir, slug);
  assert.deepEqual(initial, { schemaVersion: 1, revision: 0 });
  assert.equal(initial.helperMcps, undefined);
  assert.equal(initial.repoMcpTrust, undefined);

  const settingsFile = projectSettingsPath(sandbox.stateDir, slug);
  await mkdir(join(sandbox.stateDir, "projects", slug), { recursive: true });
  const legacy = {
    schemaVersion: 1,
    revision: 3,
    skillPacks: ["expo"],
    release: { mode: "on-request", updatedAt: "2026-12-01T00:00:00Z" },
  };
  await writeFile(settingsFile, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");

  assert.equal(projectSettingsAreValid(legacy), true);
  const loaded = readProjectSettings(sandbox.stateDir, slug);
  assert.equal(loaded.revision, 3);
  assert.deepEqual(loaded.skillPacks, ["expo"]);
  assert.equal(loaded.helperMcps, undefined);
  assert.equal(loaded.repoMcpTrust, undefined);
});

test("F1-T1-02: setProjectHelperMcps persists trimmed, deduplicated list, increments revision, and preserves sibling settings", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const psMod = await importRepoModule("src/project-settings.ts");
  const setProjectSkillPacks = requireExport(psMod, "src/project-settings.ts", "setProjectSkillPacks");
  const setProjectHelperMcps = requireExport(psMod, "src/project-settings.ts", "setProjectHelperMcps");
  const readProjectSettings = requireExport(psMod, "src/project-settings.ts", "readProjectSettings");

  const slug = "demo-234567";
  setProjectSkillPacks(sandbox.stateDir, slug, ["expo"]);
  const updated = setProjectHelperMcps(sandbox.stateDir, slug, [" exa ", "supabase", "exa"]);

  assert.equal(updated.revision, 2);
  assert.deepEqual(updated.helperMcps, ["exa", "supabase"]);
  assert.deepEqual(updated.skillPacks, ["expo"]);

  const reloaded = readProjectSettings(sandbox.stateDir, slug);
  assert.equal(reloaded.revision, 2);
  assert.deepEqual(reloaded.helperMcps, ["exa", "supabase"]);
  assert.deepEqual(reloaded.skillPacks, ["expo"]);
});

test("F1-T1-03: Explicit empty helperMcps: [] persists distinctly from undefined", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const psMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(psMod, "src/project-settings.ts", "setProjectHelperMcps");
  const readProjectSettings = requireExport(psMod, "src/project-settings.ts", "readProjectSettings");
  const projectSettingsPath = requireExport(psMod, "src/project-settings.ts", "projectSettingsPath");

  const slug = "demo-345678";
  setProjectHelperMcps(sandbox.stateDir, slug, []);

  const reloaded = readProjectSettings(sandbox.stateDir, slug);
  assert.equal(Array.isArray(reloaded.helperMcps), true);
  assert.deepEqual(reloaded.helperMcps, []);
  assert.equal(reloaded.revision, 1);

  const rawJson = JSON.parse(await readFile(projectSettingsPath(sandbox.stateDir, slug), "utf8"));
  assert.equal(Object.hasOwn(rawJson, "helperMcps"), true);
  assert.deepEqual(rawJson.helperMcps, []);
});

test("F1-T1-04: resetProjectHelperMcps clears helperMcps back to undefined while keeping repoMcpTrust & skillPacks", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const psMod = await importRepoModule("src/project-settings.ts");
  const setProjectSkillPacks = requireExport(psMod, "src/project-settings.ts", "setProjectSkillPacks");
  const setProjectHelperMcps = requireExport(psMod, "src/project-settings.ts", "setProjectHelperMcps");
  const resetProjectHelperMcps = requireExport(psMod, "src/project-settings.ts", "resetProjectHelperMcps");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const readProjectSettings = requireExport(psMod, "src/project-settings.ts", "readProjectSettings");
  const projectSettingsPath = requireExport(psMod, "src/project-settings.ts", "projectSettingsPath");

  const slug = "demo-456789";
  setProjectSkillPacks(sandbox.stateDir, slug, ["firebase"]);
  setProjectHelperMcps(sandbox.stateDir, slug, ["exa"]);
  const afterTrust = setRepoMcpTrust(sandbox.stateDir, slug, "my-srv", {
    sha256: "a".repeat(64),
    sourceFile: ".mcp.json",
    approvedAt: "2026-12-02T00:00:00Z",
  });

  const reset = resetProjectHelperMcps(sandbox.stateDir, slug);
  assert.equal(reset.helperMcps, undefined);
  assert.equal(reset.revision, afterTrust.revision + 1);

  const reloaded = readProjectSettings(sandbox.stateDir, slug);
  assert.equal(reloaded.helperMcps, undefined);
  assert.deepEqual(reloaded.skillPacks, ["firebase"]);
  assert.deepEqual(reloaded.repoMcpTrust?.["my-srv"], {
    sha256: "a".repeat(64),
    sourceFile: ".mcp.json",
    approvedAt: "2026-12-02T00:00:00Z",
  });

  const rawJson = JSON.parse(await readFile(projectSettingsPath(sandbox.stateDir, slug), "utf8"));
  assert.equal(Object.hasOwn(rawJson, "helperMcps"), false);
});

test("F1-T1-05: setRepoMcpTrust records normalized sha256, sourceFile, and approvedAt", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const readProjectSettings = requireExport(psMod, "src/project-settings.ts", "readProjectSettings");

  const slug = "demo-567890";
  const digestUpper = "ABCDEF" + "0".repeat(58);
  const expectedDigest = "abcdef" + "0".repeat(58);

  const updated = setRepoMcpTrust(
    sandbox.stateDir,
    slug,
    "local-db",
    { sha256: digestUpper, sourceFile: ".mcp.json" },
    () => "2026-12-02T10:00:00.000Z",
  );

  assert.equal(updated.revision, 1);
  assert.deepEqual(updated.repoMcpTrust?.["local-db"], {
    sha256: expectedDigest,
    sourceFile: ".mcp.json",
    approvedAt: "2026-12-02T10:00:00.000Z",
  });

  const reloaded = readProjectSettings(sandbox.stateDir, slug);
  assert.deepEqual(reloaded.repoMcpTrust?.["local-db"], updated.repoMcpTrust?.["local-db"]);
});

test("F1-T1-06: setRepoMcpTrust(..., null) revokes single entry and removes repoMcpTrust when last entry cleared", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const readProjectSettings = requireExport(psMod, "src/project-settings.ts", "readProjectSettings");
  const projectSettingsPath = requireExport(psMod, "src/project-settings.ts", "projectSettingsPath");

  const slug = "demo-678901";
  setRepoMcpTrust(sandbox.stateDir, slug, "srv-a", {
    sha256: "1".repeat(64),
    sourceFile: ".mcp.json",
    approvedAt: "2026-12-02T00:00:00Z",
  });
  setRepoMcpTrust(sandbox.stateDir, slug, "srv-b", {
    sha256: "2".repeat(64),
    sourceFile: ".pi/mcp.json",
    approvedAt: "2026-12-02T00:00:00Z",
  });

  setRepoMcpTrust(sandbox.stateDir, slug, "srv-a", null);
  const mid = readProjectSettings(sandbox.stateDir, slug);
  assert.equal(mid.repoMcpTrust?.["srv-a"], undefined);
  assert.equal(mid.repoMcpTrust?.["srv-b"]?.sha256, "2".repeat(64));

  setRepoMcpTrust(sandbox.stateDir, slug, "srv-b", null);
  const final = readProjectSettings(sandbox.stateDir, slug);
  assert.equal(final.repoMcpTrust, undefined);

  const rawJson = JSON.parse(await readFile(projectSettingsPath(sandbox.stateDir, slug), "utf8"));
  assert.equal(Object.hasOwn(rawJson, "repoMcpTrust"), false);
});

// ===========================================================================
// Feature #2: Two-Group Project Helper MCP Auto-Detect (6 Tier 1 Tests)
// ===========================================================================

test("F2-T1-01: Blank repository detects strictly the 4 Universal servers (no stack MCPs, no open-design)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "blank-repo"), { "README.md": "# blank\n" }, "init", {
    env: sandbox.env,
  });
  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const mod = await importRepoModule("src/helper-mcp-sync.ts");
  const detectProjectHelperMcps = requireExport(mod, "src/helper-mcp-sync.ts", "detectProjectHelperMcps");

  const detectedDefault = detectProjectHelperMcps(repo.root);
  const detectedWithSettings = detectProjectHelperMcps(repo.root, { schemaVersion: 1, revision: 0 });

  assert.deepEqual([...detectedDefault].sort(), ["context7", "exa", "sequential-thinking", "zai-vision"]);
  assert.deepEqual([...detectedWithSettings].sort(), ["context7", "exa", "sequential-thinking", "zai-vision"]);
  await assertRepoClean(repo.root, snap, { env: sandbox.env });
});

test("F2-T1-02: Conditional open-design included iff projectSettings.openDesignLink is present", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "design-repo"), { "README.md": "# design\n" }, "init", {
    env: sandbox.env,
  });
  const mod = await importRepoModule("src/helper-mcp-sync.ts");
  const detectProjectHelperMcps = requireExport(mod, "src/helper-mcp-sync.ts", "detectProjectHelperMcps");

  const withoutLink = detectProjectHelperMcps(repo.root, { schemaVersion: 1, revision: 1 });
  assert.equal(withoutLink.includes("open-design"), false);

  const withLink = detectProjectHelperMcps(repo.root, {
    schemaVersion: 1,
    revision: 1,
    openDesignLink: {
      projectId: "od-1",
      projectName: "App",
      sourceUpdatedAt: 1,
      syncedAt: "2026-12-02T00:00:00Z",
      digest: "abc",
      screenCount: 2,
      files: ["design/index.html"],
    },
  });
  assert.deepEqual(
    [...withLink].sort(),
    ["context7", "exa", "open-design", "sequential-thinking", "zai-vision"],
  );
});

test("F2-T1-03: Expo/React Native repo signals detect expo-mcp", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const mod = await importRepoModule("src/helper-mcp-sync.ts");
  const detectProjectHelperMcps = requireExport(mod, "src/helper-mcp-sync.ts", "detectProjectHelperMcps");

  const variants = [
    { name: "expo-app-json", files: { "app.json": JSON.stringify({ expo: { name: "app" } }) } },
    { name: "expo-eas-json", files: { "eas.json": "{}\n" } },
    { name: "expo-rn-pkg", files: { "package.json": JSON.stringify({ dependencies: { "react-native": "0.76.0" } }) } },
    { name: "expo-app-config", files: { "app.config.ts": "export default { name: 'app' };\n" } },
  ];

  for (const variant of variants) {
    const repo = await initGitRepo(join(sandbox.workspaceDir, variant.name), variant.files, "init", {
      env: sandbox.env,
    });
    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const detected = detectProjectHelperMcps(repo.root);
    assert.equal(detected.includes("expo-mcp"), true, `${variant.name} should detect expo-mcp`);
    assert.equal(detected.includes("chrome-devtools-mcp"), false, `${variant.name} should not detect chrome-devtools-mcp`);
    assert.equal(detected.includes("exa"), true);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });
  }
});

test("F2-T1-04: Supabase signals (supabase/ dir or @supabase/* dependency) detect supabase", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const mod = await importRepoModule("src/helper-mcp-sync.ts");
  const detectProjectHelperMcps = requireExport(mod, "src/helper-mcp-sync.ts", "detectProjectHelperMcps");

  const repoA = await initGitRepo(
    join(sandbox.workspaceDir, "supa-dir"),
    { "supabase/config.toml": "project_id = 'demo'\n" },
    "init",
    { env: sandbox.env },
  );
  const repoB = await initGitRepo(
    join(sandbox.workspaceDir, "supa-pkg"),
    { "package.json": JSON.stringify({ devDependencies: { "@supabase/supabase-js": "^2.0.0" } }) },
    "init",
    { env: sandbox.env },
  );

  for (const repo of [repoA, repoB]) {
    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const detected = detectProjectHelperMcps(repo.root);
    assert.equal(detected.includes("supabase"), true);
    assert.equal(detected.includes("firebase"), false);
    assert.equal(detected.includes("expo-mcp"), false);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });
  }
});

test("F2-T1-05: Firebase signals (firebase.json, .firebaserc, firestore.rules, or firebase deps) detect firebase", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const mod = await importRepoModule("src/helper-mcp-sync.ts");
  const detectProjectHelperMcps = requireExport(mod, "src/helper-mcp-sync.ts", "detectProjectHelperMcps");

  const variants = [
    { name: "fb-json", files: { "firebase.json": "{}\n" } },
    { name: "fb-rules", files: { "firestore.rules": "rules_version = '2';\n" } },
    {
      name: "fb-rn-dep",
      files: { "package.json": JSON.stringify({ peerDependencies: { "@react-native-firebase/app": "^21.0.0" } }) },
    },
  ];

  for (const variant of variants) {
    const repo = await initGitRepo(join(sandbox.workspaceDir, variant.name), variant.files, "init", {
      env: sandbox.env,
    });
    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const detected = detectProjectHelperMcps(repo.root);
    assert.equal(detected.includes("firebase"), true, `${variant.name} should detect firebase`);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });
  }
});

test("F2-T1-06: Web/browser signals (index.html, next, vite, react-dom, playwright) detect chrome-devtools-mcp", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const mod = await importRepoModule("src/helper-mcp-sync.ts");
  const detectProjectHelperMcps = requireExport(mod, "src/helper-mcp-sync.ts", "detectProjectHelperMcps");

  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "web-repo"),
    {
      "package.json": JSON.stringify({ dependencies: { next: "15.0.0", "react-dom": "19.0.0" } }),
      "index.html": "<!doctype html><html></html>\n",
    },
    "init",
    { env: sandbox.env },
  );
  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const detected = detectProjectHelperMcps(repo.root);
  assert.equal(detected.includes("chrome-devtools-mcp"), true);
  assert.equal(detected.filter((x) => x === "chrome-devtools-mcp").length, 1);
  await assertRepoClean(repo.root, snap, { env: sandbox.env });
});

// ===========================================================================
// Feature #3: Project Resolution & Disposition Least-Privilege (6 Tier 1 Tests)
// ===========================================================================

test("F3-T1-01: Multi-project zero-bleed isolation (expo-supabase vs python-cli)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"] },
      context7: { url: "https://mcp.context7.com/mcp", sources: ["pi"] },
      "expo-mcp": { url: "https://mcp.expo.dev/mcp", sources: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"] },
      "notion-mcp-server": { url: "https://mcp.notion.com/mcp", sources: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );

  const repoA = await initGitRepo(
    join(sandbox.workspaceDir, "expo-supa"),
    {
      "package.json": JSON.stringify({ dependencies: { expo: "52.0.0", "@supabase/supabase-js": "^2.0.0" } }),
      "app.json": JSON.stringify({ expo: { name: "mobile" } }),
    },
    "init",
    { env: sandbox.env },
  );
  const repoB = await initGitRepo(
    join(sandbox.workspaceDir, "python-cli"),
    { "pyproject.toml": "[project]\nname = 'cli'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repoA.root, slug: repoA.slug });
  await registerProjectInState(sandbox.stateDir, { workspace: repoB.root, slug: repoB.slug });

  const snapA = await snapshotRepoTree(repoA.root, { env: sandbox.env });
  const snapB = await snapshotRepoTree(repoB.root, { env: sandbox.env });

  const mod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveProjectHelperMcps = requireExport(mod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");

  const resolvedA = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repoA.slug,
    projectRoot: repoA.root,
  }).map((s) => s.name);
  const resolvedB = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repoB.slug,
    projectRoot: repoB.root,
  }).map((s) => s.name);

  assert.deepEqual(resolvedA.sort(), ["context7", "exa", "expo-mcp", "supabase"]);
  assert.deepEqual(resolvedB.sort(), ["context7", "exa"]);
  await assertRepoClean(repoA.root, snapA, { env: sandbox.env });
  await assertRepoClean(repoB.root, snapB, { env: sandbox.env });
});

test("F3-T1-02: Explicit helperMcps override enables opt-in server (notion-mcp-server) and drops auto-detected stack MCP", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"] },
      "notion-mcp-server": { url: "https://mcp.notion.com/mcp", sources: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "supa-override"),
    { "supabase/config.toml": "project_id = 'x'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const psMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(psMod, "src/project-settings.ts", "setProjectHelperMcps");
  const hMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveProjectHelperMcps = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");

  setProjectHelperMcps(sandbox.stateDir, repo.slug, ["exa", "notion-mcp-server"]);
  const resolved = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
  }).map((s) => s.name);

  assert.deepEqual(resolved.sort(), ["exa", "notion-mcp-server"]);
});

test("F3-T1-03: Explicit helperMcps: [] turns off all Helper MCPs for Project; resetProjectHelperMcps restores auto-detect", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "supa-empty"),
    { "supabase/config.toml": "project_id = 'x'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const psMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(psMod, "src/project-settings.ts", "setProjectHelperMcps");
  const resetProjectHelperMcps = requireExport(psMod, "src/project-settings.ts", "resetProjectHelperMcps");
  const hMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveProjectHelperMcps = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");
  const resolveRoleScopedMcpServers = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  setProjectHelperMcps(sandbox.stateDir, repo.slug, []);
  assert.deepEqual(
    resolveProjectHelperMcps({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
    }),
    [],
  );
  assert.deepEqual(
    resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
    }),
    {},
  );

  resetProjectHelperMcps(sandbox.stateDir, repo.slug);
  const restored = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
  }).map((s) => s.name);
  assert.deepEqual(restored.sort(), ["exa", "supabase"]);
});

test("F3-T1-04: Machine-disabled override or non-Pi source only blocks Project even if listed in projectSettings.helperMcps", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"], overrideEnabled: false },
      "notion-mcp-server": { url: "https://mcp.notion.com/mcp", sources: ["claude"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(join(sandbox.workspaceDir, "disabled-guard"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const psMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(psMod, "src/project-settings.ts", "setProjectHelperMcps");
  const hMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveProjectHelperMcps = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");

  setProjectHelperMcps(sandbox.stateDir, repo.slug, ["exa", "supabase", "notion-mcp-server"]);
  const resolved = resolveProjectHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
  }).map((s) => s.name);

  assert.deepEqual(resolved, ["exa"]);
});

test("F3-T1-05: Disposition least-privilege matrix (engineer/omitted vs scout, architect, reviewer)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const allTen = [
    "exa",
    "context7",
    "zai-vision",
    "sequential-thinking",
    "open-design",
    "supabase",
    "firebase",
    "expo-mcp",
    "chrome-devtools-mcp",
    "notion-mcp-server",
  ];
  await seedUserHelperMcps(
    sandbox.homeDir,
    Object.fromEntries(
      allTen.map((name) => [
        name,
        { url: `https://mcp.example.invalid/${name}`, sources: ["pi"], targetProviders: ["pi", "claude", "codex"] },
      ]),
    ),
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(join(sandbox.workspaceDir, "disp-repo"), { "README.md": "disp\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const psMod = await importRepoModule("src/project-settings.ts");
  const setProjectHelperMcps = requireExport(psMod, "src/project-settings.ts", "setProjectHelperMcps");
  const hMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveProjectHelperMcps = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");
  const resolveRoleScopedMcpServers = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  setProjectHelperMcps(sandbox.stateDir, repo.slug, allTen);

  for (const disposition of [undefined, "engineer"]) {
    const resolved = resolveProjectHelperMcps({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      disposition,
    }).map((s) => s.name);
    assert.deepEqual(resolved.sort(), [...allTen].sort());

    const scoped = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      disposition,
      role: "agent",
      pi: true,
    });
    assert.deepEqual(Object.keys(scoped).sort(), [...allTen].sort());
  }

  const readOnlyExpected = ["context7", "exa", "open-design", "sequential-thinking", "zai-vision"];
  for (const disposition of ["scout", "architect", "reviewer"]) {
    const resolved = resolveProjectHelperMcps({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      disposition,
    }).map((s) => s.name);
    assert.deepEqual(resolved.sort(), readOnlyExpected, `disposition=${disposition} project helpers`);

    const scoped = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      disposition,
      role: "agent",
      pi: true,
    });
    assert.deepEqual(Object.keys(scoped).sort(), readOnlyExpected, `disposition=${disposition} role-scoped`);
  }
});

test("F3-T1-06: Role gate (supervisor, lead, headless) returns {} from resolveRoleScopedMcpServers", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "role-gate"),
    { "supabase/config.toml": "project_id = 'x'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const hMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveRoleScopedMcpServers = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  for (const role of ["supervisor", "lead", "headless"]) {
    assert.deepEqual(
      resolveRoleScopedMcpServers({
        stateDir: sandbox.stateDir,
        userHome: sandbox.homeDir,
        projectSlug: repo.slug,
        projectRoot: repo.root,
        role,
        pi: true,
      }),
      {},
    );
  }
});

// ===========================================================================
// Feature #4: Read-Only Repo Skill Discovery (6 Tier 1 Tests)
// ===========================================================================

test("F4-T1-01: Discovers skills from .claude/skills/, .agents/skills/, .codex/skills/ with exact metadata & zero repo writes", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "skills-dirs"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "c-skill", source: "claude" },
      { name: "a-skill", source: "agents" },
      { name: "x-skill", source: "codex" },
    ],
  });
  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const mod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

  const skills = discoverRepoSkills(repo.root);
  assert.deepEqual(
    skills.map((s) => s.name),
    ["a-skill", "c-skill", "x-skill"],
  );
  const byName = new Map(skills.map((s) => [s.name, s]));
  assert.equal(byName.get("a-skill").source, "agents");
  assert.equal(byName.get("a-skill").relativePath, ".agents/skills/a-skill");
  assert.equal(byName.get("a-skill").skillMdPath, join(repo.root, ".agents", "skills", "a-skill", "SKILL.md"));
  assert.equal(byName.get("c-skill").source, "claude");
  assert.equal(byName.get("c-skill").relativePath, ".claude/skills/c-skill");
  assert.equal(byName.get("x-skill").source, "codex");
  assert.equal(byName.get("x-skill").realPath, await realpath(join(repo.root, ".codex", "skills", "x-skill")));

  await assertRepoClean(repo.root, snap, { env: sandbox.env });
});

test("F4-T1-02: Discovers .agents/skills.json across supported formats (objects, string paths, enabled: false)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "skills-json"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    files: {
      "custom/s1/SKILL.md": "# s1\n",
      "custom/s2/SKILL.md": "# s2\n",
      "custom/s3/SKILL.md": "# s3\n",
    },
    skillsJson: {
      skills: [
        { name: "s1", path: "custom/s1" },
        "custom/s2/SKILL.md",
        { name: "disabled-s", path: "custom/s3", enabled: false },
      ],
    },
  });
  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const mod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

  const skills = discoverRepoSkills(repo.root);
  assert.deepEqual(
    skills.map((s) => s.name),
    ["s1", "s2"],
  );
  assert.equal(skills[0].source, "skills.json");
  assert.equal(skills[0].relativePath, "custom/s1");
  assert.equal(skills[1].source, "skills.json");
  assert.equal(skills[1].relativePath, "custom/s2");

  await assertRepoClean(repo.root, snap, { env: sandbox.env });
});

test("F4-T1-03: Directory precedence on same skill name (claude > agents > codex > skills.json)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "skills-prec"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "dup-skill", source: "claude", content: "# claude wins\n" },
      { name: "dup-skill", source: "agents", content: "# agents\n" },
      { name: "dup-skill", source: "codex", content: "# codex\n" },
    ],
    files: { "alt/dup-skill/SKILL.md": "# manifest\n" },
    skillsJson: { skills: [{ name: "dup-skill", path: "alt/dup-skill" }] },
  });

  const mod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

  const skills = discoverRepoSkills(repo.root);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "dup-skill");
  assert.equal(skills[0].source, "claude");
  assert.equal(skills[0].relativePath, ".claude/skills/dup-skill");
});

test("F4-T1-04: Valid intra-repo symlink inside <project-root> is accepted", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "skills-symlink-ok"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    files: { "shared/skills/linked-skill/SKILL.md": "# linked\n" },
    symlinks: [
      {
        linkPath: ".claude/skills/linked-skill",
        targetPath: "../../shared/skills/linked-skill",
      },
    ],
  });
  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const mod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

  const skills = discoverRepoSkills(repo.root);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "linked-skill");
  assert.equal(skills[0].realPath, await realpath(join(repo.root, "shared", "skills", "linked-skill")));

  await assertRepoClean(repo.root, snap, { env: sandbox.env });
});

test("F4-T1-05: discoverRepoCapabilities(projectRoot) returns combined { skills, mcpServers } read-only", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "caps-combo"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "repo-helper", source: "agents" }],
    mcpJson: { "repo-srv": { command: process.execPath, args: ["-e", "0"] } },
  });
  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const mod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoCapabilities = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoCapabilities");

  const caps = discoverRepoCapabilities(repo.root);
  assert.equal(caps.skills.length, 1);
  assert.equal(caps.skills[0].name, "repo-helper");
  assert.equal(caps.mcpServers.length, 1);
  assert.equal(caps.mcpServers[0].name, "repo-srv");

  await assertRepoClean(repo.root, snap, { env: sandbox.env });
});

test("F4-T1-06: Empty or missing .claude/.agents/.codex directories returns [] cleanly", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "skills-empty"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const mod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

  assert.deepEqual(discoverRepoSkills(repo.root), []);
  await assertRepoClean(repo.root, snap, { env: sandbox.env });
});

// ===========================================================================
// Feature #5: Skill Hub Repo Integration (6 Tier 1 Tests)
// ===========================================================================

test("F5-T1-01: resolveRoleSkillsForProject({ role: 'peer' }) includes discovered repo skills alongside CORE_FACTORY_SKILLS and packs", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkill(sandbox.homeDir, "tdd");
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-peer"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "repo-lint", source: "claude" }],
  });
  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const mod = await importRepoModule("src/skill-hub.ts");
  const resolveRoleSkillsForProject = requireExport(mod, "src/skill-hub.ts", "resolveRoleSkillsForProject");

  const skills = resolveRoleSkillsForProject({
    role: "peer",
    userHome: sandbox.homeDir,
    stateDir: sandbox.stateDir,
    projectRoot: repo.root,
  });
  assert.equal(skills.includes("repo-lint"), true);
  assert.equal(skills.includes("tdd"), true);
  await assertRepoClean(repo.root, snap, { env: sandbox.env });
});

test("F5-T1-02: role: 'lead' remains strictly pinned to SLP_ROLE_SKILLS.lead even when repo skills and contractSkills exist", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-lead"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "repo-lint", source: "claude" },
      { name: "deploy", source: "agents" },
    ],
  });

  const mod = await importRepoModule("src/skill-hub.ts");
  const resolveRoleSkillsForProject = requireExport(mod, "src/skill-hub.ts", "resolveRoleSkillsForProject");

  const skills = resolveRoleSkillsForProject({
    role: "lead",
    userHome: sandbox.homeDir,
    stateDir: sandbox.stateDir,
    projectRoot: repo.root,
    contractSkills: ["expo-overview"],
  });
  assert.deepEqual(skills, ["codebase-design", "domain-modeling", "tdd"]);
});

test("F5-T1-03: inspectSkillHub surfaces repo skills with origin: 'repo', repoSource, repoRelativePath, and repoSkills array", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-inspect"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "repo-only", source: "agents" }],
  });

  const mod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(mod, "src/skill-hub.ts", "inspectSkillHub");

  const hub = inspectSkillHub({
    userHome: sandbox.homeDir,
    stateDir: sandbox.stateDir,
    projectRoot: repo.root,
  });
  assert.equal(hub.repoSkills.some((s) => s.name === "repo-only"), true);
  const entry = hub.installedSkills.find((s) => s.name === "repo-only");
  assert.ok(entry, "repo-only should be listed in installedSkills");
  assert.equal(entry.origin, "repo");
  assert.equal(entry.repoSource, "agents");
  assert.equal(entry.repoRelativePath, ".agents/skills/repo-only");
  assert.equal(entry.pack, "repo");
  assert.equal(entry.packs.includes("repo"), true);
  assert.deepEqual(entry.roles, ["peer"]);
  assert.equal(entry.source.startsWith("Repo ("), true);
});

test("F5-T1-04: Repo-wins precedence when repo skill collides with global ~/.agents/skills/<name> (tdd)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkill(sandbox.homeDir, "tdd", { lockSource: "factory-core" });
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-collision"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "tdd", source: "claude", content: "# repo tdd\n" }],
  });

  const mod = await importRepoModule("src/skill-hub.ts");
  const inspectSkillHub = requireExport(mod, "src/skill-hub.ts", "inspectSkillHub");

  const hub = inspectSkillHub({
    userHome: sandbox.homeDir,
    stateDir: sandbox.stateDir,
    projectRoot: repo.root,
  });
  const tddRows = hub.installedSkills.filter((s) => s.name === "tdd");
  assert.equal(tddRows.length, 1);
  const tdd = tddRows[0];
  assert.equal(tdd.origin, "repo");
  assert.equal(tdd.overridesGlobal, true);
  assert.equal(tdd.repoPath.startsWith(repo.root), true);
  // Global ~/.agents/skills/tdd puts "tdd" in Supervisor's global skill inventory alongside Lead & Peer.
  assert.deepEqual(tdd.roles, ["supervisor", "lead", "peer"]);
  assert.deepEqual(
    hub.roleMatrix.find((r) => r.role === "lead")?.skills,
    ["codebase-design", "domain-modeling", "tdd"],
  );
});

test("F5-T1-05: buildRoleSkillMatrix retains repo-only skills in peer row even when absent from global ~/.agents/skills", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-matrix"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "custom-check", source: "agents" }],
  });

  const mod = await importRepoModule("src/skill-hub.ts");
  const buildRoleSkillMatrix = requireExport(mod, "src/skill-hub.ts", "buildRoleSkillMatrix");

  const matrix = buildRoleSkillMatrix({
    userHome: sandbox.homeDir,
    stateDir: sandbox.stateDir,
    projectRoot: repo.root,
  });
  const peerRow = matrix.find((r) => r.role === "peer");
  const leadRow = matrix.find((r) => r.role === "lead");
  assert.ok(peerRow);
  assert.ok(leadRow);
  assert.equal(peerRow.skills.includes("custom-check"), true);
  assert.deepEqual(leadRow.skills, ["codebase-design", "domain-modeling", "tdd"]);
});

test("F5-T1-06: resolveRoleSkillsForProject({ role: 'supervisor' }) is unaffected by repo skills", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkill(sandbox.homeDir, "grilling");
  await seedGlobalSkill(sandbox.homeDir, "research");
  const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-sup"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "repo-secret", source: "claude" }],
  });

  const mod = await importRepoModule("src/skill-hub.ts");
  const resolveRoleSkillsForProject = requireExport(mod, "src/skill-hub.ts", "resolveRoleSkillsForProject");

  const skills = resolveRoleSkillsForProject({
    role: "supervisor",
    userHome: sandbox.homeDir,
    projectRoot: repo.root,
  });
  assert.equal(skills.includes("grilling"), true);
  assert.equal(skills.includes("research"), true);
  assert.equal(skills.includes("repo-secret"), false);
});

// ===========================================================================
// Feature #6: Read-Only Repo MCP Discovery & Canonical SHA-256 (6 Tier 1 Tests)
// ===========================================================================

test("F6-T1-01: Discovers .mcp.json stdio & http servers with expected fields, sorted names, and zero repo writes", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "mcp-disc"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    mcpJson: {
      "zeta-http": { url: "https://mcp.example.test/sse", headers: { "X-Env": "dev" } },
      "alpha-stdio": { command: process.execPath, args: ["-e", "0"], env: { FOO: "bar" } },
    },
  });
  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const mod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoMcps");

  const mcps = discoverRepoMcps(repo.root);
  assert.deepEqual(
    mcps.map((m) => m.name),
    ["alpha-stdio", "zeta-http"],
  );
  assert.equal(mcps[0].sourceFile, ".mcp.json");
  assert.equal(mcps[0].transport, "stdio");
  assert.equal(mcps[0].enabled, true);
  assert.match(mcps[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal(mcps[1].sourceFile, ".mcp.json");
  assert.equal(mcps[1].transport, "http");
  assert.equal(mcps[1].enabled, true);
  assert.match(mcps[1].sha256, /^[a-f0-9]{64}$/);

  await assertRepoClean(repo.root, snap, { env: sandbox.env });
});

test("F6-T1-02: Discovers .pi/mcp.json and .pi/mcp.json overrides .mcp.json on name collision", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "mcp-override"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    mcpJson: {
      shared: { url: "https://a.example/mcp" },
      "only-mcp": { url: "https://only.example/mcp" },
    },
    piMcpJson: {
      shared: { url: "https://b.example/mcp" },
    },
  });

  const mod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const computeRepoMcpSha256 = requireExport(mod, "src/repo-capabilities.ts", "computeRepoMcpSha256");

  const mcps = discoverRepoMcps(repo.root);
  const byName = new Map(mcps.map((m) => [m.name, m]));
  assert.equal(byName.get("shared").sourceFile, ".pi/mcp.json");
  assert.equal(byName.get("shared").url, "https://b.example/mcp");
  assert.equal(byName.get("shared").sha256, computeRepoMcpSha256({ url: "https://b.example/mcp" }));
  assert.equal(byName.get("only-mcp").sourceFile, ".mcp.json");
});

test("F6-T1-03: computeRepoMcpSha256 is deterministic across env/headers key order and ignores benign metadata", async (t) => {
  await createE2ESandbox(t);
  const mod = await importRepoModule("src/repo-capabilities.ts");
  const computeRepoMcpSha256 = requireExport(mod, "src/repo-capabilities.ts", "computeRepoMcpSha256");

  const d1 = computeRepoMcpSha256({
    command: "node",
    args: ["a.js", "--flag"],
    env: { B: "2", A: "1" },
    headers: { "X-2": "2", "X-1": "1" },
    timeout: 5000,
    disabled: false,
  });
  const d2 = computeRepoMcpSha256({
    command: "node",
    args: ["a.js", "--flag"],
    env: { A: "1", B: "2" },
    headers: { "X-1": "1", "X-2": "2" },
    description: "ignored",
    enabled: true,
  });

  assert.match(d1, /^[a-f0-9]{64}$/);
  assert.equal(d1, d2);
});

test("F6-T1-04: computeRepoMcpSha256 changes on any mutation to command, args (including order), env, url, serverUrl, or headers", async (t) => {
  await createE2ESandbox(t);
  const mod = await importRepoModule("src/repo-capabilities.ts");
  const computeRepoMcpSha256 = requireExport(mod, "src/repo-capabilities.ts", "computeRepoMcpSha256");

  const baseStdio = { command: "node", args: ["a", "b"], env: { K: "1" } };
  const baseDigest = computeRepoMcpSha256(baseStdio);
  assert.notEqual(computeRepoMcpSha256({ ...baseStdio, command: "python" }), baseDigest);
  assert.notEqual(computeRepoMcpSha256({ ...baseStdio, args: ["b", "a"] }), baseDigest);
  assert.notEqual(computeRepoMcpSha256({ ...baseStdio, env: { K: "2" } }), baseDigest);

  const baseHttp = { url: "https://a.invalid/mcp", headers: { Authorization: "Bearer 1" } };
  const httpDigest = computeRepoMcpSha256(baseHttp);
  assert.notEqual(computeRepoMcpSha256({ ...baseHttp, url: "https://b.invalid/mcp" }), httpDigest);
  assert.notEqual(computeRepoMcpSha256({ ...baseHttp, serverUrl: "https://a.invalid/mcp" }), httpDigest);
  assert.notEqual(computeRepoMcpSha256({ ...baseHttp, headers: { Authorization: "Bearer 2" } }), httpDigest);
});

test("F6-T1-05: serverUrl alias supported as HTTP transport", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "mcp-server-url"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "legacy-http": { serverUrl: "https://legacy.example/mcp" } },
  });

  const mod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const computeRepoMcpSha256 = requireExport(mod, "src/repo-capabilities.ts", "computeRepoMcpSha256");

  const mcps = discoverRepoMcps(repo.root);
  assert.equal(mcps.length, 1);
  assert.equal(mcps[0].transport, "http");
  assert.equal(mcps[0].url, "https://legacy.example/mcp");
  assert.equal(mcps[0].serverUrl, "https://legacy.example/mcp");
  assert.equal(mcps[0].sha256, computeRepoMcpSha256({ serverUrl: "https://legacy.example/mcp" }));
});

test("F6-T1-06: hasUntrustedPiMcp detects untrusted .pi/mcp.json and returns false once matching trust recorded", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const mod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const hasUntrustedPiMcp = requireExport(mod, "src/repo-capabilities.ts", "hasUntrustedPiMcp");

  const absentRepo = await initGitRepo(join(sandbox.workspaceDir, "no-pi-mcp"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  assert.equal(hasUntrustedPiMcp(absentRepo.root, undefined), false);

  const repo = await initGitRepo(join(sandbox.workspaceDir, "has-pi-mcp"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    piMcpJson: { "pi-srv": { command: process.execPath, args: ["-e", "0"] } },
  });
  assert.equal(hasUntrustedPiMcp(repo.root, undefined), true);

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  assert.equal(hasUntrustedPiMcp(repo.root, { "pi-srv": { sha256 } }), false);
});

// ===========================================================================
// Feature #7: Repo MCP Trust Classification & Runtime Merge (6 Tier 1 Tests)
// ===========================================================================

test("F7-T1-01: Unapproved repo MCP defaults to trustState: 'approval_required' and is excluded from resolveRoleScopedMcpServers", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "trust-unapproved"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const mod = await importRepoModule("src/helper-mcp-sync.ts");
  const classifyRepoMcps = requireExport(mod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
  const resolveRoleScopedMcpServers = requireExport(mod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  const classified = classifyRepoMcps({
    stateDir: sandbox.stateDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
  });
  assert.equal(classified.length, 1);
  assert.equal(classified[0].name, "repo-db");
  assert.equal(classified[0].trustState, "approval_required");

  const scoped = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    pi: true,
  });
  assert.equal(Object.hasOwn(scoped, "repo-db"), false);
});

test("F7-T1-02: Matching setRepoMcpTrust promotes repo MCP to 'trusted' and merges into engineer Peer runtime config (pi & non-pi)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "trust-ok"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const hMod = await importRepoModule("src/helper-mcp-sync.ts");
  const classifyRepoMcps = requireExport(hMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
  const resolveRoleScopedMcpServers = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", { sha256, sourceFile: ".mcp.json" });

  const classified = classifyRepoMcps({
    stateDir: sandbox.stateDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
  });
  assert.equal(classified[0].trustState, "trusted");
  assert.ok(typeof classified[0].approvedAt === "string");
  assert.equal(classified[0].trustedSourceFile, ".mcp.json");

  const piScoped = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    pi: true,
  });
  assert.deepEqual(piScoped["repo-db"], {
    command: process.execPath,
    args: ["-e", "0"],
    exposure: "direct",
    lifecycle: "lazy",
  });

  const claudeScoped = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    provider: "claude",
  });
  assert.deepEqual(claudeScoped["repo-db"], {
    command: process.execPath,
    args: ["-e", "0"],
    type: "stdio",
  });
});

test("F7-T1-03: Changing .mcp.json command/args/env/url (git pull drift) automatically downgrades trusted -> approval_required", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "trust-drift"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await repo.commitFiles(
    {
      ".mcp.json": JSON.stringify({
        mcpServers: { "repo-db": { command: process.execPath, args: ["-e", "0"] } },
      }),
    },
    "add mcp",
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const hMod = await importRepoModule("src/helper-mcp-sync.ts");
  const classifyRepoMcps = requireExport(hMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
  const resolveRoleScopedMcpServers = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", { sha256, sourceFile: ".mcp.json" });
  assert.equal(classifyRepoMcps({ stateDir: sandbox.stateDir, projectSlug: repo.slug, projectRoot: repo.root })[0].trustState, "trusted");

  await repo.commitFiles(
    {
      ".mcp.json": JSON.stringify({
        mcpServers: { "repo-db": { command: process.execPath, args: ["-e", "process.exit(1)"] } },
      }),
    },
    "drift mcp",
  );

  assert.equal(
    classifyRepoMcps({ stateDir: sandbox.stateDir, projectSlug: repo.slug, projectRoot: repo.root })[0].trustState,
    "approval_required",
  );
  const scoped = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    pi: true,
  });
  assert.equal(Object.hasOwn(scoped, "repo-db"), false);
});

test("F7-T1-04: Read-only dispositions (scout, architect, reviewer) strictly exclude even trusted repo MCPs", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    { exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["pi"] } },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(join(sandbox.workspaceDir, "trust-readonly"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const hMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveRoleScopedMcpServers = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", { sha256, sourceFile: ".mcp.json" });

  for (const disposition of ["scout", "architect", "reviewer"]) {
    const scoped = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      disposition,
      role: "agent",
      pi: true,
    });
    assert.equal(Object.hasOwn(scoped, "exa"), true);
    assert.equal(Object.hasOwn(scoped, "repo-db"), false, `disposition=${disposition} must block trusted repo MCP`);
  }
});

test("F7-T1-05: supervisor and lead seats strictly exclude trusted repo MCPs", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "trust-seats"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const hMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveRoleScopedMcpServers = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", { sha256, sourceFile: ".mcp.json" });

  for (const role of ["supervisor", "lead"]) {
    assert.deepEqual(
      resolveRoleScopedMcpServers({
        stateDir: sandbox.stateDir,
        userHome: sandbox.homeDir,
        projectSlug: repo.slug,
        projectRoot: repo.root,
        role,
        pi: true,
      }),
      {},
    );
  }
});

test("F7-T1-06: Trusted repo MCP supports HTTP transport + ${ENV} / ${env:ENV} expansion in runtime config", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const origPath = process.env.REPO_PATH_E2E_0080;
  const origTok = process.env.REPO_TOK_E2E_0080;
  process.env.REPO_PATH_E2E_0080 = "v1";
  process.env.REPO_TOK_E2E_0080 = "secret";
  t.after(() => {
    if (origPath === undefined) delete process.env.REPO_PATH_E2E_0080;
    else process.env.REPO_PATH_E2E_0080 = origPath;
    if (origTok === undefined) delete process.env.REPO_TOK_E2E_0080;
    else process.env.REPO_TOK_E2E_0080 = origTok;
  });

  const repo = await initGitRepo(join(sandbox.workspaceDir, "trust-http-env"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    piMcpJson: {
      "repo-api": {
        url: "https://api.example/${REPO_PATH_E2E_0080}",
        headers: { Authorization: "Bearer ${env:REPO_TOK_E2E_0080}" },
      },
    },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const hMod = await importRepoModule("src/helper-mcp-sync.ts");
  const resolveRoleScopedMcpServers = requireExport(hMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-api", { sha256, sourceFile: ".pi/mcp.json" });

  const scoped = resolveRoleScopedMcpServers({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    projectSlug: repo.slug,
    projectRoot: repo.root,
    role: "agent",
    disposition: "engineer",
    provider: "codex",
  });
  assert.deepEqual(scoped["repo-api"], {
    url: "https://api.example/v1",
    headers: { Authorization: "Bearer secret" },
    type: "http",
  });
});

// ===========================================================================
// Feature #8: Pi (1.5.2) Isolation (6 Tier 1 Tests)
// ===========================================================================

test("T1-F8-01: Pi Project-scoped mcp.json filtering across expo+supabase vs blank python repos", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"], targetProviders: ["pi"] },
      "expo-mcp": { url: "https://mcp.expo.dev/mcp", sources: ["pi"], targetProviders: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );

  const expoSupaRepo = await initGitRepo(
    join(sandbox.workspaceDir, "pi-expo-supa"),
    {
      "app.json": JSON.stringify({ expo: { name: "mobile" } }),
      "supabase/config.toml": "project_id = 'm'\n",
    },
    "init",
    { env: sandbox.env },
  );
  const pyRepo = await initGitRepo(
    join(sandbox.workspaceDir, "pi-py"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: expoSupaRepo.root, slug: expoSupaRepo.slug });
  await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root, slug: pyRepo.slug });

  const piMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");

  const pyHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: pyRepo.root, slug: pyRepo.slug },
    task: "T-01",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  const pyMcp = JSON.parse(await readFile(join(pyHome, "mcp.json"), "utf8"));
  assert.deepEqual(Object.keys(pyMcp.mcpServers).sort(), ["exa", "paseo_factory"]);

  const expoHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: expoSupaRepo.root, slug: expoSupaRepo.slug },
    task: "T-01",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  const expoMcp = JSON.parse(await readFile(join(expoHome, "mcp.json"), "utf8"));
  assert.deepEqual(Object.keys(expoMcp.mcpServers).sort(), ["exa", "expo-mcp", "paseo_factory", "supabase"]);
  for (const key of ["exa", "expo-mcp", "supabase"]) {
    assert.equal(expoMcp.mcpServers[key].exposure, "direct");
    assert.equal(expoMcp.mcpServers[key].lifecycle, "lazy");
  }
});

test("T1-F8-02: Pi disposition least-privilege in mcp.json (scout/architect/reviewer vs engineer)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"], targetProviders: ["pi"] },
      "expo-mcp": { url: "https://mcp.expo.dev/mcp", sources: ["pi"], targetProviders: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "pi-disp"),
    {
      "app.json": JSON.stringify({ expo: { name: "mobile" } }),
      "supabase/config.toml": "project_id = 'm'\n",
    },
    "init",
    { env: sandbox.env },
  );
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-tool": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const piMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-tool", { sha256, sourceFile: ".mcp.json" });

  for (const disposition of ["scout", "architect", "reviewer"]) {
    const home = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      project: { root: repo.root, slug: repo.slug },
      task: `T-${disposition}`,
      disposition,
      sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
      agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    const mcp = JSON.parse(await readFile(join(home, "mcp.json"), "utf8"));
    assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ["exa", "paseo_factory"]);
  }

  for (const disposition of ["engineer", undefined]) {
    const home = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      project: { root: repo.root, slug: repo.slug },
      task: `T-${disposition ?? "default"}`,
      ...(disposition ? { disposition } : {}),
      sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
      agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    const mcp = JSON.parse(await readFile(join(home, "mcp.json"), "utf8"));
    assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ["exa", "expo-mcp", "paseo_factory", "repo-tool", "supabase"]);
  }
});

test("T1-F8-03: Pi settings.json includes validated repo skills with repo-wins precedence", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkill(sandbox.homeDir, "tdd");
  const repo = await initGitRepo(join(sandbox.workspaceDir, "pi-skills"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [
      { name: "repo-only", source: "claude" },
      { name: "tdd", source: "agents", content: "# repo tdd\n" },
    ],
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const piMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");

  const agentsSkillsDir = join(sandbox.homeDir, ".agents", "skills");
  const home = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-01",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir,
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  const settings = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
  assert.equal(settings.skills[0], "!*");
  assert.equal(settings.skills.includes(`+${join(repo.root, ".claude", "skills", "repo-only")}`), true);
  assert.equal(settings.skills.includes(`+${join(repo.root, ".agents", "skills", "tdd")}`), true);
  assert.equal(settings.skills.includes(`+${join(agentsSkillsDir, "tdd")}`), false);
});

test("T1-F8-04: Pi sets defaultProjectTrust: 'never' on untrusted .pi/mcp.json and restores 'always' + injects server on trust", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "pi-trust"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    piMcpJson: { "pi-tool": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const piMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");
  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");

  const beforeHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-01",
    disposition: "engineer",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  const beforeSettings = JSON.parse(await readFile(join(beforeHome, "settings.json"), "utf8"));
  const beforeMcp = JSON.parse(await readFile(join(beforeHome, "mcp.json"), "utf8"));
  assert.equal(beforeSettings.defaultProjectTrust, "never");
  assert.equal(Object.hasOwn(beforeMcp.mcpServers, "pi-tool"), false);

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "pi-tool", { sha256, sourceFile: ".pi/mcp.json" });

  const afterHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-01",
    disposition: "engineer",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  const afterSettings = JSON.parse(await readFile(join(afterHome, "settings.json"), "utf8"));
  const afterMcp = JSON.parse(await readFile(join(afterHome, "mcp.json"), "utf8"));
  assert.equal(afterSettings.defaultProjectTrust, "always");
  assert.equal(Object.hasOwn(afterMcp.mcpServers, "pi-tool"), true);
});

test("T1-F8-05: Disposition-neutral APPEND_SYSTEM.md & factoryEnvFor disposition forwarding", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"], targetProviders: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "pi-env-disp"),
    { "supabase/config.toml": "project_id = 's'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  await seedLedgerEvents(sandbox.stateDir, repo.slug, [
    {
      seq: 1,
      ts: "2026-12-02T00:00:00.000Z",
      event: "contract_set",
      task: "T-01",
      workspace: repo.root,
      gate: "true",
      artifact: "README.md",
      disposition: "scout",
      skills: ["tdd"],
    },
  ]);

  const piMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");
  const ROLE_PROMPTS = requireExport(piMod, "src/pi-home.ts", "ROLE_PROMPTS");
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const factoryEnvFor = requireExport(rolesMod, "plugin/server/roles.ts", "factoryEnvFor");

  const scoutHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-S",
    disposition: "scout",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  const engHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-E",
    disposition: "engineer",
    sourceAgentDir: join(sandbox.homeDir, ".pi", "agent"),
    helperMcpSources: { userHome: sandbox.homeDir },
  });
  const scoutAppend = await readFile(join(scoutHome, "APPEND_SYSTEM.md"), "utf8");
  const engAppend = await readFile(join(engHome, "APPEND_SYSTEM.md"), "utf8");
  assert.equal(scoutAppend, engAppend);
  assert.equal(scoutAppend.trimEnd(), ROLE_PROMPTS.agent.trimEnd());

  const env = factoryEnvFor("agent", {
    stateDir: sandbox.stateDir,
    project: { root: repo.root, slug: repo.slug },
    task: "T-01",
    userHome: sandbox.homeDir,
  });
  const taskMcp = JSON.parse(await readFile(join(env.PI_CODING_AGENT_DIR, "mcp.json"), "utf8"));
  assert.deepEqual(Object.keys(taskMcp.mcpServers).sort(), ["exa", "paseo_factory"]);
});

test("T1-F8-06: Pi provisioning makes zero writes to <project-root> and source ~/.pi/agent", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    { exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["pi"] } },
    { stateDir: sandbox.stateDir },
  );
  const piAgentDir = join(sandbox.homeDir, ".pi", "agent");
  await writeFile(join(piAgentDir, "settings.json"), JSON.stringify({ defaultModel: "glm-5.3" }), "utf8");
  const sourceSnap = await snapshotRepoTree(piAgentDir, { gitStatus: false });

  const repo = await initGitRepo(join(sandbox.workspaceDir, "pi-clean"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "repo-s", source: "agents" }],
    piMcpJson: { "pi-srv": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  const repoSnap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const piMod = await importRepoModule("src/pi-home.ts");
  const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");

  const roleHome = provisionPiAgentHome({
    stateDir: sandbox.stateDir,
    role: "agent",
    project: { root: repo.root, slug: repo.slug },
    task: "T-01",
    sourceAgentDir: piAgentDir,
    agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
    helperMcpSources: { userHome: sandbox.homeDir },
  });

  assert.equal(existsSync(join(roleHome, "mcp.json")), true);
  await assertRepoClean(repo.root, repoSnap, { env: sandbox.env });
  // Only sessions/ dir may be created inside sourceAgentDir by existing provisioner; mcp.json & settings.json remain byte-identical
  assert.equal(
    await sha256File(join(piAgentDir, "mcp.json")),
    sourceSnap.entries["mcp.json"].sha256,
  );
  assert.equal(
    await sha256File(join(piAgentDir, "settings.json")),
    sourceSnap.entries["settings.json"].sha256,
  );
});

// ===========================================================================
// Feature #9: Claude Code (2.1.331) Isolation (6 Tier 1 Tests)
// ===========================================================================

test("T1-F9-01: CLAUDE_CONFIG_DIR preserved for Meter & OAuth across injectRoleOnCreate and injectSessionEnv", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const claudeDir = join(sandbox.homeDir, ".claude", "projects", "repo");
  await mkdir(claudeDir, { recursive: true });
  const sessionFile = join(claudeDir, "s1.jsonl");
  await writeFile(sessionFile, '{"type":"usage","tokens":42}\n', "utf8");
  await seedUserHelperMcps(
    sandbox.homeDir,
    { exa: { url: "https://mcp.exa.ai/mcp", sources: ["claude"], targetProviders: ["claude"], overrideEnabled: true } },
    { stateDir: sandbox.stateDir },
  );
  const claudeJsonPath = join(sandbox.homeDir, ".claude.json");
  const beforeSessionSha = await sha256File(sessionFile);
  const beforeClaudeJsonSha = await sha256File(claudeJsonPath);

  const repo = await initGitRepo(join(sandbox.workspaceDir, "claude-meter"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  const worktreeDir = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-01");

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const injectSessionEnv = requireExport(rolesMod, "plugin/server/roles.ts", "injectSessionEnv");

  const created = injectRoleOnCreate(
    {
      config: { provider: "claude-code/claude-sonnet-4-5", cwd: worktreeDir, title: "T-01" },
      env: {},
    },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: false },
  );
  assert.ok(created);
  assert.equal(created.env?.CLAUDE_CONFIG_DIR, undefined);

  const opened = injectSessionEnv(
    {
      agentId: "peer-1",
      cwd: worktreeDir,
      provider: "claude-code/claude-sonnet-4-5",
      reason: "create",
      purpose: "interactive",
      env: { ...(created.env ?? {}) },
    },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: true, perSessionAgyMcp: false },
  );
  assert.ok(opened);
  assert.equal(opened.env.CLAUDE_CONFIG_DIR, undefined);

  const customCreated = injectRoleOnCreate(
    {
      config: { provider: "factory-peer", cwd: worktreeDir, title: "T-01" },
      env: { CLAUDE_CONFIG_DIR: join(sandbox.rootDir, "custom-claude") },
    },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.equal(customCreated?.env?.CLAUDE_CONFIG_DIR, join(sandbox.rootDir, "custom-claude"));

  assert.equal(await sha256File(sessionFile), beforeSessionSha);
  assert.equal(await sha256File(claudeJsonPath), beforeClaudeJsonSha);
});

test("T1-F9-02: Claude scoped plugin dir materialized per role/task with allowed skills only", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkill(sandbox.homeDir, "tdd", { roots: ["agents", "claude"], lockSource: "factory-core" });
  await seedGlobalSkill(sandbox.homeDir, "expo-router", { roots: ["agents", "claude"], lockSource: "expo/skills" });
  await seedGlobalSkill(sandbox.homeDir, "firebase-auth", { roots: ["agents", "claude"], lockSource: "firebase/skills" });

  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "claude-expo"),
    { "app.json": JSON.stringify({ expo: { name: "mobile" } }) },
    "init",
    { env: sandbox.env },
  );
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "repo-custom", source: "claude" }],
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  const worktreeDir = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-01");

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

  const created = injectRoleOnCreate(
    {
      config: { provider: "claude-code/claude-sonnet-4-5", cwd: worktreeDir, title: "T-01" },
      env: {},
    },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: false },
  );
  const flags = readClaudeExtraArgs(created?.config?.providerOptions?.extraArgs);
  const pluginDir = flags.get("plugin-dir");
  assert.equal(typeof pluginDir, "string", "expected --plugin-dir in Claude extraArgs");
  assert.equal(
    pluginDir.startsWith(join(sandbox.stateDir, "projects", repo.slug, "claude-plugins")),
    true,
    `unexpected plugin-dir: ${pluginDir}`,
  );

  const manifest = JSON.parse(await readFile(join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(typeof manifest.name, "string");
  const skillNames = await readdir(join(pluginDir, "skills"));
  assert.equal(skillNames.includes("tdd"), true);
  assert.equal(skillNames.includes("expo-router"), true);
  assert.equal(skillNames.includes("repo-custom"), true);
  assert.equal(skillNames.includes("firebase-auth"), false);
});

test("T1-F9-03: --setting-sources, --plugin-dir, --strict-mcp-config injected in Claude extraArgs", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkill(sandbox.homeDir, "tdd", { roots: ["agents", "claude"], lockSource: "factory-core" });
  const repo = await initGitRepo(join(sandbox.workspaceDir, "claude-args"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  const worktreeDir = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-01");

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const applyProviderExecutionFence = requireExport(rolesMod, "plugin/server/roles.ts", "applyProviderExecutionFence");

  const fenced = applyProviderExecutionFence(
    { provider: "claude/claude-sonnet-4-5", cwd: worktreeDir, providerOptions: {} },
    {
      role: "agent",
      stateDir: sandbox.stateDir,
      correlationId: "cor_1",
      projectSlug: repo.slug,
      task: "T-01",
      userHome: sandbox.homeDir,
    },
  );
  const flags = readClaudeExtraArgs(fenced.providerOptions?.extraArgs);
  assert.equal(flags.get("setting-sources"), "project,local");
  assert.equal(typeof flags.get("plugin-dir"), "string");
  assert.equal(
    flags.get("plugin-dir").startsWith(join(sandbox.stateDir, "projects", repo.slug, "claude-plugins")),
    true,
  );
  assert.equal(flags.has("strict-mcp-config"), true);
  assert.notEqual(flags.get("strict-mcp-config"), false);
});

test("T1-F9-04: Claude config.mcpServers Project + Disposition + Trusted Repo filtering", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["claude", "pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"], targetProviders: ["claude", "pi"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "claude-mcps"),
    { "supabase/config.toml": "project_id = 's'\n" },
    "init",
    { env: sandbox.env },
  );
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", { sha256, sourceFile: ".mcp.json" });

  // Engineer Peer (default)
  const engWt = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-ENG");
  const eng = injectRoleOnCreate(
    { config: { provider: "claude-code/claude-sonnet-4-5", cwd: engWt, title: "T-ENG" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.deepEqual(Object.keys(eng?.config?.mcpServers ?? {}).sort(), ["exa", "paseo_factory", "repo-db", "supabase"]);

  // Architect Peer (read-only)
  await seedLedgerEvents(sandbox.stateDir, repo.slug, [
    {
      seq: 1,
      ts: "2026-12-02T00:00:00.000Z",
      event: "contract_set",
      task: "T-ARCH",
      workspace: repo.root,
      gate: "true",
      artifact: "README.md",
      disposition: "architect",
    },
  ]);
  const archWt = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-ARCH");
  const arch = injectRoleOnCreate(
    { config: { provider: "claude-code/claude-sonnet-4-5", cwd: archWt, title: "T-ARCH" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.deepEqual(Object.keys(arch?.config?.mcpServers ?? {}).sort(), ["exa", "paseo_factory"]);

  // Lead & Supervisor seats
  const lead = injectRoleOnCreate(
    { config: { provider: "claude-code/claude-sonnet-4-5", cwd: repo.root, title: "Lead" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  const sup = injectRoleOnCreate(
    { config: { provider: "claude-code/claude-sonnet-4-5", cwd: repo.root, title: "Supervisor" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.deepEqual(Object.keys(lead?.config?.mcpServers ?? {}), ["paseo_factory"]);
  assert.deepEqual(Object.keys(sup?.config?.mcpServers ?? {}), ["paseo_factory"]);
});

test("T1-F9-05: Repo-wins symlink precedence inside Claude scoped skills/", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkill(sandbox.homeDir, "tdd", { roots: ["agents", "claude"], lockSource: "factory-core" });
  const repo = await initGitRepo(join(sandbox.workspaceDir, "claude-repo-wins"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "tdd", source: "claude", content: "# repo wins\n" }],
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  const worktreeDir = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-01");

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const applyProviderExecutionFence = requireExport(rolesMod, "plugin/server/roles.ts", "applyProviderExecutionFence");

  const fenced = applyProviderExecutionFence(
    { provider: "claude-code/claude-sonnet-4-5", cwd: worktreeDir },
    {
      role: "agent",
      stateDir: sandbox.stateDir,
      correlationId: "cor_1",
      projectSlug: repo.slug,
      task: "T-01",
      userHome: sandbox.homeDir,
    },
  );
  const pluginDir = readClaudeExtraArgs(fenced.providerOptions?.extraArgs).get("plugin-dir");
  assert.equal(typeof pluginDir, "string");
  assert.equal(
    await realpath(join(pluginDir, "skills", "tdd")),
    await realpath(join(repo.root, ".claude", "skills", "tdd")),
  );
});

test("T1-F9-06: Fail-open renderPeerSkillScope fallback preserved on Claude injectRoleOnCreate and injectSessionEnv", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkill(sandbox.homeDir, "tdd", { roots: ["agents", "claude"] });
  const repo = await initGitRepo(join(sandbox.workspaceDir, "claude-scope"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "repo-guide", source: "agents" }],
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  const worktreeDir = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-01");

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const injectSessionEnv = requireExport(rolesMod, "plugin/server/roles.ts", "injectSessionEnv");

  const legacy = injectRoleOnCreate(
    { config: { provider: "claude-code/claude-sonnet-4-5", cwd: worktreeDir, title: "T-01" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: false },
  );
  assert.match(legacy?.config?.systemPrompt ?? "", /Project Peer skills allowed:.*repo-guide/);

  const liveCreate = injectRoleOnCreate(
    { config: { provider: "claude-code/claude-sonnet-4-5", cwd: worktreeDir, title: "T-01" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: true },
  );
  const liveOpen = injectSessionEnv(
    {
      agentId: "peer-1",
      cwd: worktreeDir,
      provider: "claude-code/claude-sonnet-4-5",
      reason: "create",
      purpose: "interactive",
      env: { ...(liveCreate?.env ?? {}) },
      appendSystemPrompt: [],
    },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: true },
  );
  assert.match((liveOpen?.appendSystemPrompt ?? [])[0] ?? "", /Project Peer skills allowed:.*repo-guide/);
});

// ===========================================================================
// Feature #10: Codex (0.166.0) Isolation (6 Tier 1 Tests)
// ===========================================================================

test("T1-F10-01: CODEX_HOME preserved for Meter & daemon continuity across injectRoleOnCreate and injectSessionEnv", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const codexDir = join(sandbox.homeDir, ".codex");
  await mkdir(codexDir, { recursive: true });
  const sqlitePath = join(codexDir, "state_5.sqlite");
  const tomlPath = join(codexDir, "config.toml");
  await writeFile(sqlitePath, "SQLITE-DUMMY-BYTES-01", "utf8");
  await writeFile(tomlPath, 'model = "gpt-5.3-codex"\n', "utf8");
  const beforeSqliteSha = await sha256File(sqlitePath);
  const beforeTomlSha = await sha256File(tomlPath);

  const repo = await initGitRepo(join(sandbox.workspaceDir, "codex-home"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  const worktreeDir = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-01");

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const injectSessionEnv = requireExport(rolesMod, "plugin/server/roles.ts", "injectSessionEnv");

  const created = injectRoleOnCreate(
    { config: { provider: "codex/gpt-5.3-codex", cwd: worktreeDir, title: "T-01" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.equal(created?.env?.CODEX_HOME, undefined);

  const opened = injectSessionEnv(
    {
      agentId: "peer-1",
      cwd: worktreeDir,
      provider: "codex/gpt-5.3-codex",
      reason: "create",
      purpose: "interactive",
      env: { ...(created?.env ?? {}) },
    },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: true },
  );
  assert.equal(opened?.env?.CODEX_HOME, undefined);
  assert.equal(await sha256File(sqlitePath), beforeSqliteSha);
  assert.equal(await sha256File(tomlPath), beforeTomlSha);
});

test("T1-F10-02: Codex config.mcpServers Project + Disposition + Trusted Repo scoping", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["codex", "pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"], targetProviders: ["codex", "pi"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "codex-mcps"),
    { "supabase/config.toml": "project_id = 's'\n" },
    "init",
    { env: sandbox.env },
  );
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", { sha256, sourceFile: ".mcp.json" });

  const engWt = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-ENG");
  const eng = injectRoleOnCreate(
    { config: { provider: "codex/gpt-5.3-codex", cwd: engWt, title: "T-ENG" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.deepEqual(Object.keys(eng?.config?.mcpServers ?? {}).sort(), ["exa", "paseo_factory", "repo-db", "supabase"]);

  await seedLedgerEvents(sandbox.stateDir, repo.slug, [
    {
      seq: 1,
      ts: "2026-12-02T00:00:00.000Z",
      event: "contract_set",
      task: "T-REV",
      workspace: repo.root,
      gate: "true",
      artifact: "README.md",
      disposition: "reviewer",
    },
  ]);
  const revWt = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-REV");
  const rev = injectRoleOnCreate(
    { config: { provider: "codex/gpt-5.3-codex", cwd: revWt, title: "T-REV" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.deepEqual(Object.keys(rev?.config?.mcpServers ?? {}).sort(), ["exa", "paseo_factory"]);

  const lead = injectRoleOnCreate(
    { config: { provider: "codex/gpt-5.3-codex", cwd: repo.root, title: "Lead" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  const sup = injectRoleOnCreate(
    { config: { provider: "codex/gpt-5.3-codex", cwd: repo.root, title: "Supervisor" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.deepEqual(Object.keys(lead?.config?.mcpServers ?? {}), ["paseo_factory"]);
  assert.deepEqual(Object.keys(sup?.config?.mcpServers ?? {}), ["paseo_factory"]);
});

test("T1-F10-03: Codex multi_agent_v2: false and seat modeId preserved", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "codex-mode"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  const wt = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-01");

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

  const sup = injectRoleOnCreate(
    { config: { provider: "codex/gpt-5.3-codex", cwd: repo.root, title: "Supervisor" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  const lead = injectRoleOnCreate(
    { config: { provider: "codex/gpt-5.3-codex", cwd: repo.root, title: "Lead" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  const peer = injectRoleOnCreate(
    { config: { provider: "codex/gpt-5.3-codex", cwd: wt, title: "T-01" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );

  assert.equal(sup?.config?.modeId, "auto");
  assert.equal(sup?.config?.providerOptions?.features?.multi_agent_v2, false);
  assert.equal(lead?.config?.modeId, "auto");
  assert.equal(lead?.config?.providerOptions?.features?.multi_agent_v2, false);
  assert.equal(peer?.config?.providerOptions?.features?.multi_agent_v2, false);
});

test("T1-F10-04: Codex [[skills.config]] denylist overrides disable disallowed global ~/.codex/skills/ for agent", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const tddPaths = await seedGlobalSkill(sandbox.homeDir, "tdd", { roots: ["agents", "codex"] });
  const expoPaths = await seedGlobalSkill(sandbox.homeDir, "expo-router", { roots: ["agents", "codex"], lockSource: "expo/skills" });
  const otherPaths = await seedGlobalSkill(sandbox.homeDir, "other-global", { roots: ["agents", "codex"] });

  const pyRepo = await initGitRepo(
    join(sandbox.workspaceDir, "codex-py"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root, slug: pyRepo.slug });
  const wt = await makeTaskWorktree(sandbox.stateDir, pyRepo.slug, "T-01");

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const applyProviderExecutionFence = requireExport(rolesMod, "plugin/server/roles.ts", "applyProviderExecutionFence");

  const fenced = applyProviderExecutionFence(
    { provider: "codex/gpt-5.3-codex", cwd: wt },
    {
      role: "agent",
      stateDir: sandbox.stateDir,
      correlationId: "cor_1",
      projectSlug: pyRepo.slug,
      task: "T-01",
      userHome: sandbox.homeDir,
    },
  );

  const disabled = readCodexDisabledSkills(fenced.providerOptions);
  const matchesSkill = (entry, skillName, skillDir) =>
    entry.name === skillName ||
    entry.path?.includes(skillDir) ||
    entry.path?.includes(skillName) ||
    entry.raw?.includes(skillName);

  assert.equal(disabled.some((e) => matchesSkill(e, "expo-router", expoPaths.codex.dir)), true, "expo-router should be denied");
  assert.equal(disabled.some((e) => matchesSkill(e, "other-global", otherPaths.codex.dir)), true, "other-global should be denied");
  assert.equal(disabled.some((e) => matchesSkill(e, "tdd", tddPaths.codex.dir)), false, "tdd must remain allowed");
});

test("T1-F10-05: Codex Lead [[skills.config]] denylist pins to 3 core skills", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkill(sandbox.homeDir, "tdd", { roots: ["agents", "codex"] });
  await seedGlobalSkill(sandbox.homeDir, "codebase-design", { roots: ["agents", "codex"] });
  await seedGlobalSkill(sandbox.homeDir, "domain-modeling", { roots: ["agents", "codex"] });
  await seedGlobalSkill(sandbox.homeDir, "frontend-design", { roots: ["agents", "codex"] });
  await seedGlobalSkill(sandbox.homeDir, "expo-router", { roots: ["agents", "codex"] });

  const repo = await initGitRepo(join(sandbox.workspaceDir, "codex-lead"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const applyProviderExecutionFence = requireExport(rolesMod, "plugin/server/roles.ts", "applyProviderExecutionFence");

  const fenced = applyProviderExecutionFence(
    { provider: "codex/gpt-5.3-codex", cwd: repo.root },
    {
      role: "lead",
      stateDir: sandbox.stateDir,
      correlationId: "cor_lead",
      projectSlug: repo.slug,
      userHome: sandbox.homeDir,
    },
  );
  const disabled = readCodexDisabledSkills(fenced.providerOptions);
  const hasDenied = (name) =>
    disabled.some((e) => e.name === name || e.path?.includes(name) || e.raw?.includes(name));

  assert.equal(hasDenied("frontend-design"), true);
  assert.equal(hasDenied("expo-router"), true);
  assert.equal(hasDenied("tdd"), false);
  assert.equal(hasDenied("codebase-design"), false);
  assert.equal(hasDenied("domain-modeling"), false);
});

test("T1-F10-06: Codex renderPeerSkillScope + native repo .codex/skills/ preserved with zero repo writes", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedGlobalSkill(sandbox.homeDir, "tdd", { roots: ["agents", "codex"] });
  const repo = await initGitRepo(join(sandbox.workspaceDir, "codex-native"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "codex-native", source: "codex" }],
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  const wt = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-01");
  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const applyProviderExecutionFence = requireExport(rolesMod, "plugin/server/roles.ts", "applyProviderExecutionFence");

  const fenced = applyProviderExecutionFence(
    { provider: "codex/gpt-5.3-codex", cwd: wt },
    {
      role: "agent",
      stateDir: sandbox.stateDir,
      correlationId: "cor_1",
      projectSlug: repo.slug,
      task: "T-01",
      userHome: sandbox.homeDir,
    },
  );
  assert.match(fenced.systemPrompt ?? "", /Project Peer skills allowed:.*codex-native/);
  const disabled = readCodexDisabledSkills(fenced.providerOptions);
  assert.equal(
    disabled.some((e) => e.name === "codex-native" || e.path?.includes("codex-native") || e.raw?.includes("codex-native")),
    false,
  );
  await assertRepoClean(repo.root, snap, { env: sandbox.env });
});

// ===========================================================================
// Feature #11: Antigravity / agy (1.5.19) Hook Enforcement (6 Tier 1 Tests)
// ===========================================================================

test("T1-F11-01: usePerSessionAgyMcp = false Lazy Mode invariant & isolated plugin boot", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    { exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["pi", "claude", "codex"] } },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(join(sandbox.workspaceDir, "agy-lazy"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
  const wt = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-01");
  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const injectSessionEnv = requireExport(rolesMod, "plugin/server/roles.ts", "injectSessionEnv");

  const created = injectRoleOnCreate(
    { config: { provider: "antigravity/gemini-2.5-pro", cwd: wt, title: "T-01" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
    { agyPluginsDir },
  );
  assert.equal(created?.config?.mcpServers, undefined);
  assert.equal(existsSync(join(agyPluginsDir, "paseo-factory", "mcp_config.json")), true);

  const opened = injectSessionEnv(
    {
      agentId: "agy-1",
      cwd: wt,
      provider: "antigravity/gemini-2.5-pro",
      reason: "create",
      purpose: "interactive",
      env: { ...(created?.env ?? {}) },
    },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: true },
  );
  assert.equal(opened?.mcpServers, undefined);

  // Verify plugin/index.server.ts boot in an isolated child process keeps usePerSessionAgyMcp = false
  const bootScript = `
    import assert from "node:assert/strict";
    import contribute from ${JSON.stringify(new URL("../../plugin/index.server.ts", import.meta.url).href)};
    const hooks = {};
    const mockServer = {
      registerWorktreeManager: () => () => {},
      addHook: (name, fn) => { hooks[name] = fn; return () => {}; },
      on: () => () => {},
      before: () => () => {},
      handle: () => () => {},
    };
    const stop = contribute(mockServer);
    try {
      const res = await hooks["agent.create.before"](
        { request: { config: { provider: "antigravity/gemini-2.5-pro", cwd: ${JSON.stringify(wt)}, title: "T-01" }, env: {} } },
        {},
      );
      assert.ok(res, "expected agent.create.before return object");
      assert.equal(res.config?.mcpServers, undefined, "index.server.ts must keep usePerSessionAgyMcp = false");
    } finally {
      stop();
    }
  `;
  const bootRes = await runNodeCli(
    process.execPath,
    ["--input-type=module", "-e", bootScript],
    {
      executable: true,
      cwd: repoRoot,
      env: sandbox.env,
    },
  );
  assert.equal(bootRes.status, 0, `isolated plugin boot failed: ${bootRes.stderr}\n${bootRes.stdout}`);
});

test("T1-F11-02: <5ms non-factory fast-path with unclosed stdin & missing stateDir", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const res = await runAgyPreToolHook(
    { name: "read_file", args: { Path: join(sandbox.workspaceDir, "README.md") } },
    {
      sandbox,
      fastPath: true,
      unclosedStdin: true,
      extraEnv: {
        PASEO_FACTORY_STATE_DIR: join(sandbox.rootDir, "nonexistent-state"),
      },
      timeoutMs: 2_000,
    },
  );
  assert.equal(res.status, 0);
  assert.equal(res.decision, "allow");
});

test("T1-F11-03: agy call_mcp_tool Project allowlist enforcement for agent", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["pi", "claude", "codex"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"], targetProviders: ["pi", "claude", "codex"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
  await seedAgyMcpConfig(agyPluginsDir, sandbox.stateDir, ["exa", "supabase"]);

  const pyRepo = await initGitRepo(
    join(sandbox.workspaceDir, "agy-py"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  const supaRepo = await initGitRepo(
    join(sandbox.workspaceDir, "agy-supa"),
    { "supabase/config.toml": "project_id='s'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root, slug: pyRepo.slug });
  await registerProjectInState(sandbox.stateDir, { workspace: supaRepo.root, slug: supaRepo.slug });
  const pyWt = await makeTaskWorktree(sandbox.stateDir, pyRepo.slug, "T-PY");
  const supaWt = await makeTaskWorktree(sandbox.stateDir, supaRepo.slug, "T-SUPA");

  // Py repo agent calling supabase -> DENY
  const pyDenySupa = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_supabase", ToolName: "list_projects", Arguments: {} } },
    { sandbox, seat: "agent", correlation: "cor_py", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, task: "T-PY", cwd: pyWt, agyPluginsDir },
  );
  assert.equal(pyDenySupa.decision, "deny");

  // Py repo agent calling exa -> ALLOW
  const pyAllowExa = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_exa", ToolName: "web_search_exa", Arguments: {} } },
    { sandbox, seat: "agent", correlation: "cor_py", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, task: "T-PY", cwd: pyWt, agyPluginsDir },
  );
  assert.equal(pyAllowExa.decision, "allow");

  // Supa repo agent calling supabase -> ALLOW
  const supaAllowSupa = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_supabase", ToolName: "list_projects", Arguments: {} } },
    { sandbox, seat: "agent", correlation: "cor_supa", projectRoot: supaRepo.root, projectSlug: supaRepo.slug, task: "T-SUPA", cwd: supaWt, agyPluginsDir },
  );
  assert.equal(supaAllowSupa.decision, "allow");

  // paseo-factory_paseo_factory -> ALLOW
  const allowBridge = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "paseo-factory_paseo_factory", ToolName: "agent_claim", Arguments: {} } },
    { sandbox, seat: "agent", correlation: "cor_py", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, task: "T-PY", cwd: pyWt, agyPluginsDir },
  );
  assert.equal(allowBridge.decision, "allow");
});

test("T1-F11-04: agy call_mcp_tool Disposition least-privilege for agent", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["pi", "claude", "codex"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"], targetProviders: ["pi", "claude", "codex"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
  await seedAgyMcpConfig(agyPluginsDir, sandbox.stateDir, ["exa", "supabase"]);

  const supaRepo = await initGitRepo(
    join(sandbox.workspaceDir, "agy-disp"),
    { "supabase/config.toml": "project_id='s'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: supaRepo.root, slug: supaRepo.slug });

  for (const [idx, disposition] of ["scout", "architect", "reviewer"].entries()) {
    const task = `T-${idx + 1}`;
    await seedLedgerEvents(sandbox.stateDir, supaRepo.slug, [
      {
        seq: idx + 1,
        ts: "2026-12-02T00:00:00.000Z",
        event: "contract_set",
        task,
        workspace: supaRepo.root,
        gate: "true",
        artifact: "README.md",
        disposition,
      },
    ]);
    const wt = await makeTaskWorktree(sandbox.stateDir, supaRepo.slug, task);

    const denyMut = await runAgyPreToolHook(
      { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_supabase", ToolName: "apply_migration", Arguments: {} } },
      { sandbox, seat: "agent", correlation: `cor_${task}`, projectRoot: supaRepo.root, projectSlug: supaRepo.slug, task, cwd: wt, agyPluginsDir },
    );
    assert.equal(denyMut.decision, "deny", `disposition=${disposition} must deny supabase`);

    const allowRo = await runAgyPreToolHook(
      { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_exa", ToolName: "web_search_exa", Arguments: {} } },
      { sandbox, seat: "agent", correlation: `cor_${task}`, projectRoot: supaRepo.root, projectSlug: supaRepo.slug, task, cwd: wt, agyPluginsDir },
    );
    assert.equal(allowRo.decision, "allow", `disposition=${disposition} must allow exa`);
  }
});

test("T1-F11-05: agy READ_TOOL_NAMES skill read fence for lead & agent", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const tddPaths = await seedGlobalSkill(sandbox.homeDir, "tdd", { roots: ["agents", "gemini"] });
  const supaSkillPaths = await seedGlobalSkill(sandbox.homeDir, "supabase-postgres", { roots: ["agents", "gemini"] });
  const expoSkillPaths = await seedGlobalSkill(sandbox.homeDir, "expo-router", { roots: ["agents", "gemini"], lockSource: "expo/skills" });
  const fbSkillPaths = await seedGlobalSkill(sandbox.homeDir, "firebase-auth", { roots: ["agents", "gemini"], lockSource: "firebase/skills" });

  const pyRepo = await initGitRepo(
    join(sandbox.workspaceDir, "agy-read-fence"),
    { "pyproject.toml": "[project]\nname='py'\n", "src/index.ts": "export const x = 1;\n" },
    "init",
    { env: sandbox.env },
  );
  await seedRepoCapabilities(pyRepo.root, {
    skills: [{ name: "repo-skill", source: "claude" }],
  });
  await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root, slug: pyRepo.slug });
  const wt = await makeTaskWorktree(sandbox.stateDir, pyRepo.slug, "T-01");
  const repoSkillMd = join(pyRepo.root, ".claude", "skills", "repo-skill", "SKILL.md");

  // Lead: tdd allowed; supabase-postgres & repo-skill denied
  const leadAllowTdd = await runAgyPreToolHook(
    { name: "read_file", args: { Path: tddPaths.agents.skillMd } },
    { sandbox, seat: "lead", correlation: "cor_lead", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, cwd: pyRepo.root },
  );
  assert.equal(leadAllowTdd.decision, "allow");

  const leadDenySupa = await runAgyPreToolHook(
    { name: "read_file", args: { Path: supaSkillPaths.agents.skillMd } },
    { sandbox, seat: "lead", correlation: "cor_lead", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, cwd: pyRepo.root },
  );
  assert.equal(leadDenySupa.decision, "deny");

  const leadDenyRepo = await runAgyPreToolHook(
    { name: "read_file", args: { Path: repoSkillMd } },
    { sandbox, seat: "lead", correlation: "cor_lead", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, cwd: pyRepo.root },
  );
  assert.equal(leadDenyRepo.decision, "deny");

  // Agent on pyRepo: tdd, repo-skill, and src/index.ts allowed; expo-router & firebase-auth denied
  const agentAllowTdd = await runAgyPreToolHook(
    { name: "read_file", args: { Path: tddPaths.agents.skillMd } },
    { sandbox, seat: "agent", correlation: "cor_ag", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, task: "T-01", cwd: wt },
  );
  assert.equal(agentAllowTdd.decision, "allow");

  const agentAllowRepo = await runAgyPreToolHook(
    { name: "view_file", args: { AbsolutePath: repoSkillMd } },
    { sandbox, seat: "agent", correlation: "cor_ag", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, task: "T-01", cwd: wt },
  );
  assert.equal(agentAllowRepo.decision, "allow");

  const agentAllowSrc = await runAgyPreToolHook(
    { name: "read_file", args: { Path: join(pyRepo.root, "src", "index.ts") } },
    { sandbox, seat: "agent", correlation: "cor_ag", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, task: "T-01", cwd: wt },
  );
  assert.equal(agentAllowSrc.decision, "allow");

  const agentDenyExpo = await runAgyPreToolHook(
    { name: "read_file", args: { Path: expoSkillPaths.agents.skillMd } },
    { sandbox, seat: "agent", correlation: "cor_ag", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, task: "T-01", cwd: wt },
  );
  assert.equal(agentDenyExpo.decision, "deny");

  const agentDenyFb = await runAgyPreToolHook(
    { name: "view_file", args: { AbsolutePath: fbSkillPaths.gemini.skillMd } },
    { sandbox, seat: "agent", correlation: "cor_ag", projectRoot: pyRepo.root, projectSlug: pyRepo.slug, task: "T-01", cwd: wt },
  );
  assert.equal(agentDenyFb.decision, "deny");
});

test("T1-F11-06: Standalone copied agy-pre-tool-hook.mjs executes without repo tree and enforces both fences", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    { supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"], targetProviders: ["pi"] } },
    { stateDir: sandbox.stateDir },
  );
  const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
  await seedAgyMcpConfig(agyPluginsDir, sandbox.stateDir, ["supabase"]);
  const expoSkillPaths = await seedGlobalSkill(sandbox.homeDir, "expo-router", { roots: ["agents"], lockSource: "expo/skills" });

  const pyRepo = await initGitRepo(
    join(sandbox.workspaceDir, "agy-standalone"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root, slug: pyRepo.slug });
  const wt = await makeTaskWorktree(sandbox.stateDir, pyRepo.slug, "T-01");

  const standaloneDir = join(sandbox.rootDir, "standalone-hook");
  await mkdir(standaloneDir, { recursive: true });
  const copiedHook = join(standaloneDir, "agy-pre-tool-hook.mjs");
  const hookBytes = await readFile(resolve(repoRoot, "plugin/bin/agy-pre-tool-hook.mjs"), "utf8");
  await writeFile(copiedHook, hookBytes, "utf8");

  const denyMcp = await runAgyPreToolHook(
    { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_supabase", ToolName: "list_projects", Arguments: {} } },
    {
      sandbox,
      hookPath: copiedHook,
      seat: "agent",
      correlation: "cor_s",
      projectRoot: pyRepo.root,
      projectSlug: pyRepo.slug,
      task: "T-01",
      cwd: standaloneDir,
      agyPluginsDir,
    },
  );
  assert.equal(denyMcp.decision, "deny");

  const denySkill = await runAgyPreToolHook(
    { name: "read_file", args: { Path: expoSkillPaths.agents.skillMd } },
    {
      sandbox,
      hookPath: copiedHook,
      seat: "agent",
      correlation: "cor_s",
      projectRoot: pyRepo.root,
      projectSlug: pyRepo.slug,
      task: "T-01",
      cwd: wt,
      agyPluginsDir,
    },
  );
  assert.equal(denySkill.decision, "deny");
});

// ===========================================================================
// Feature #12: Lead & Kickoff Roster Filtering (6 Tier 1 Tests)
// ===========================================================================

test("T1-F12-01: Lead kickoff prompt filters Available Peer Helper MCPs to active Project", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"] },
      "expo-mcp": { url: "https://mcp.expo.dev/mcp", sources: ["pi"] },
      "notion-mcp-server": { url: "https://mcp.notion.com/mcp", sources: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );

  const pyRepo = await initGitRepo(
    join(sandbox.workspaceDir, "roster-py"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  const expoSupaRepo = await initGitRepo(
    join(sandbox.workspaceDir, "roster-expo-supa"),
    {
      "app.json": JSON.stringify({ expo: { name: "mobile" } }),
      "supabase/config.toml": "project_id='s'\n",
    },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root, slug: pyRepo.slug });
  await registerProjectInState(sandbox.stateDir, { workspace: expoSupaRepo.root, slug: expoSupaRepo.slug });

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

  const pyLead = injectRoleOnCreate(
    { config: { provider: "pi/zcode/glm-5.3", cwd: pyRepo.root, title: "Lead" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  const pyPrompt = pyLead?.config?.systemPrompt ?? "";
  const pyRoster = pyPrompt.slice(pyPrompt.indexOf("Available Peer Helper MCPs:"));
  assert.match(pyRoster, /\bexa\b/);
  assert.doesNotMatch(pyRoster, /\bsupabase\b/);
  assert.doesNotMatch(pyRoster, /\bexpo-mcp\b/);
  assert.doesNotMatch(pyRoster, /\bnotion-mcp-server\b/);

  const expoLead = injectRoleOnCreate(
    { config: { provider: "pi/zcode/glm-5.3", cwd: expoSupaRepo.root, title: "Lead" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  const expoPrompt = expoLead?.config?.systemPrompt ?? "";
  const expoRoster = expoPrompt.slice(expoPrompt.indexOf("Available Peer Helper MCPs:"));
  assert.match(expoRoster, /\bexa\b/);
  assert.match(expoRoster, /\bexpo-mcp\b/);
  assert.match(expoRoster, /\bsupabase\b/);
  assert.doesNotMatch(expoRoster, /\bnotion-mcp-server\b/);
});

test("T1-F12-02: buildSeatKickoffPacket filters Available Peer Helper MCPs to active Project", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"] },
      "notion-mcp-server": { url: "https://mcp.notion.com/mcp", sources: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const pyRepo = await initGitRepo(
    join(sandbox.workspaceDir, "packet-py"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root, slug: pyRepo.slug });

  const preflightMod = await importRepoModule("src/preflight.ts");
  const buildSeatKickoffPacket = requireExport(preflightMod, "src/preflight.ts", "buildSeatKickoffPacket");

  const packet = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: pyRepo.slug,
    projectRoot: pyRepo.root,
    ledgerEvents: [],
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
    omitSystemPromptDuplicates: false,
  });
  const rosterIdx = packet.indexOf("Available Peer Helper MCPs:");
  assert.notEqual(rosterIdx, -1, "Seat kickoff packet should include Available Peer Helper MCPs");
  const rosterSection = packet.slice(rosterIdx);
  assert.match(rosterSection, /\bexa\b/);
  assert.doesNotMatch(rosterSection, /\bsupabase\b/);
  assert.doesNotMatch(rosterSection, /\bnotion-mcp-server\b/);
});

test("T1-F12-03: Repo MCP trust status in Lead roster with zero secrets", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "roster-repo-mcp"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });
  await seedRepoCapabilities(repo.root, {
    mcpJson: {
      "trusted-db": { command: process.execPath, args: ["-e", "0"] },
      "pending-api": {
        url: "https://secret.example/mcp?apiKey=URL_SECRET_111",
        headers: { Authorization: "Bearer HDR_SECRET_222" },
        env: { API_TOKEN: "ENV_SECRET_333" },
      },
    },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

  const trustedEntry = discoverRepoMcps(repo.root).find((m) => m.name === "trusted-db");
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "trusted-db", { sha256: trustedEntry.sha256, sourceFile: ".mcp.json" });

  const lead = injectRoleOnCreate(
    { config: { provider: "pi/zcode/glm-5.3", cwd: repo.root, title: "Lead" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  const prompt = lead?.config?.systemPrompt ?? "";
  assert.match(prompt, /trusted-db/);
  assert.match(prompt, /pending-api/);
  assert.match(prompt, /approval_required/);
  assert.equal(prompt.includes("URL_SECRET_111"), false);
  assert.equal(prompt.includes("HDR_SECRET_222"), false);
  assert.equal(prompt.includes("ENV_SECRET_333"), false);
  assert.equal(prompt.includes("https://secret.example"), false);
});

test("T1-F12-04: Read-only Peer kickoff filters roster by disposition", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"] },
      "expo-mcp": { url: "https://mcp.expo.dev/mcp", sources: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "roster-disp"),
    {
      "app.json": JSON.stringify({ expo: { name: "mobile" } }),
      "supabase/config.toml": "project_id='s'\n",
    },
    "init",
    { env: sandbox.env },
  );
  await seedRepoCapabilities(repo.root, {
    mcpJson: { "trusted-db": { command: process.execPath, args: ["-e", "0"] } },
  });
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

  const rMod = await importRepoModule("src/repo-capabilities.ts");
  const discoverRepoMcps = requireExport(rMod, "src/repo-capabilities.ts", "discoverRepoMcps");
  const psMod = await importRepoModule("src/project-settings.ts");
  const setRepoMcpTrust = requireExport(psMod, "src/project-settings.ts", "setRepoMcpTrust");
  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

  const [{ sha256 }] = discoverRepoMcps(repo.root);
  setRepoMcpTrust(sandbox.stateDir, repo.slug, "trusted-db", { sha256, sourceFile: ".mcp.json" });

  await seedLedgerEvents(sandbox.stateDir, repo.slug, [
    { seq: 1, ts: "2026-12-02T00:00:00.000Z", event: "contract_set", task: "T-SCOUT", workspace: repo.root, gate: "true", artifact: "README.md", disposition: "scout" },
    { seq: 2, ts: "2026-12-02T00:00:01.000Z", event: "contract_set", task: "T-ARCH", workspace: repo.root, gate: "true", artifact: "README.md", disposition: "architect" },
    { seq: 3, ts: "2026-12-02T00:00:02.000Z", event: "contract_set", task: "T-REV", workspace: repo.root, gate: "true", artifact: "README.md", disposition: "reviewer" },
    { seq: 4, ts: "2026-12-02T00:00:03.000Z", event: "contract_set", task: "T-ENG", workspace: repo.root, gate: "true", artifact: "README.md", disposition: "engineer" },
  ]);

  for (const task of ["T-SCOUT", "T-ARCH", "T-REV"]) {
    const wt = await makeTaskWorktree(sandbox.stateDir, repo.slug, task);
    const created = injectRoleOnCreate(
      { config: { provider: "claude-code/claude-sonnet-4-5", cwd: wt, title: task }, env: {} },
      sandbox.stateDir,
      sandbox.homeDir,
    );
    const prompt = created?.config?.systemPrompt ?? "";
    const roster = prompt.slice(prompt.indexOf("Available Peer Helper MCPs:"));
    assert.match(roster, /\bexa\b/);
    assert.doesNotMatch(roster, /\bsupabase\b/);
    assert.doesNotMatch(roster, /\bexpo-mcp\b/);
    assert.doesNotMatch(roster, /\btrusted-db\b/);
  }

  const engWt = await makeTaskWorktree(sandbox.stateDir, repo.slug, "T-ENG");
  const eng = injectRoleOnCreate(
    { config: { provider: "claude-code/claude-sonnet-4-5", cwd: engWt, title: "T-ENG" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  const engPrompt = eng?.config?.systemPrompt ?? "";
  const engRoster = engPrompt.slice(engPrompt.indexOf("Available Peer Helper MCPs:"));
  assert.match(engRoster, /\bexa\b/);
  assert.match(engRoster, /\bsupabase\b/);
  assert.match(engRoster, /\bexpo-mcp\b/);
  assert.match(engRoster, /\btrusted-db\b/);
});

test("T1-F12-05: Supervisor omits Peer Helper roster; injectSessionEnv live contract filters Lead/Peer", async (t) => {
  const sandbox = await createE2ESandbox(t);
  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"] },
      supabase: { url: "https://mcp.supabase.com/mcp", sources: ["pi"] },
    },
    { stateDir: sandbox.stateDir },
  );
  const pyRepo = await initGitRepo(
    join(sandbox.workspaceDir, "roster-live"),
    { "pyproject.toml": "[project]\nname='py'\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root, slug: pyRepo.slug });
  await seedLedgerEvents(sandbox.stateDir, pyRepo.slug, [
    { seq: 1, ts: "2026-12-02T00:00:00.000Z", event: "contract_set", task: "T-01", workspace: pyRepo.root, gate: "true", artifact: "README.md", disposition: "scout" },
  ]);
  const wt = await makeTaskWorktree(sandbox.stateDir, pyRepo.slug, "T-01");

  const rolesMod = await importRepoModule("plugin/server/roles.ts");
  const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
  const injectSessionEnv = requireExport(rolesMod, "plugin/server/roles.ts", "injectSessionEnv");

  const sup = injectRoleOnCreate(
    { config: { provider: "pi/zcode/glm-5.3", cwd: pyRepo.root, title: "Supervisor" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
  );
  assert.equal((sup?.config?.systemPrompt ?? "").includes("Available Peer Helper MCPs:"), false);

  const leadCreate = injectRoleOnCreate(
    { config: { provider: "claude-code/claude-sonnet-4-5", cwd: pyRepo.root, title: "Lead" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: true },
  );
  const leadOpen = injectSessionEnv(
    {
      agentId: "lead-1",
      cwd: pyRepo.root,
      provider: "claude-code/claude-sonnet-4-5",
      reason: "create",
      purpose: "interactive",
      env: { ...(leadCreate?.env ?? {}) },
      appendSystemPrompt: [],
    },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: true },
  );
  const leadPrompt = (leadOpen?.appendSystemPrompt ?? [])[0] ?? "";
  const leadRoster = leadPrompt.slice(leadPrompt.indexOf("Available Peer Helper MCPs:"));
  assert.match(leadRoster, /\bexa\b/);
  assert.doesNotMatch(leadRoster, /\bsupabase\b/);

  const peerCreate = injectRoleOnCreate(
    { config: { provider: "claude-code/claude-sonnet-4-5", cwd: wt, title: "T-01" }, env: {} },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: true },
  );
  const peerOpen = injectSessionEnv(
    {
      agentId: "peer-1",
      cwd: wt,
      provider: "claude-code/claude-sonnet-4-5",
      reason: "create",
      purpose: "interactive",
      env: { ...(peerCreate?.env ?? {}) },
      appendSystemPrompt: [],
    },
    sandbox.stateDir,
    sandbox.homeDir,
    { liveRoleContract: true },
  );
  const peerPrompt = (peerOpen?.appendSystemPrompt ?? [])[0] ?? "";
  const peerRoster = peerPrompt.slice(peerPrompt.indexOf("Available Peer Helper MCPs:"));
  assert.match(peerRoster, /\bexa\b/);
  assert.doesNotMatch(peerRoster, /\bsupabase\b/);
});

test("T1-F12-06: ROLE_PROMPT_BYTE_BUDGETS preserved across supervisor, lead, and agent", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(join(sandbox.workspaceDir, "budgets"), { "README.md": "hi\n" }, "init", {
    env: sandbox.env,
  });

  const rcMod = await importRepoModule("src/roles-contract.ts");
  const ROLE_PROMPT_BYTE_BUDGETS = requireExport(rcMod, "src/roles-contract.ts", "ROLE_PROMPT_BYTE_BUDGETS");
  const renderRoleContract = requireExport(rcMod, "src/roles-contract.ts", "renderRoleContract");

  assert.equal(ROLE_PROMPT_BYTE_BUDGETS.supervisor, 6144);
  assert.equal(ROLE_PROMPT_BYTE_BUDGETS.lead, 12288);
  assert.equal(ROLE_PROMPT_BYTE_BUDGETS.agent, 4608);

  const supBytes = Buffer.byteLength(
    renderRoleContract("supervisor", { project: { root: repo.root, slug: repo.slug } }),
    "utf8",
  );
  const leadBytes = Buffer.byteLength(
    renderRoleContract("lead", { project: { root: repo.root, slug: repo.slug } }),
    "utf8",
  );
  const agentBytes = Buffer.byteLength(
    renderRoleContract("agent", { project: { root: repo.root, slug: repo.slug }, task: "T-01", disposition: "engineer" }),
    "utf8",
  );

  assert.ok(supBytes <= ROLE_PROMPT_BYTE_BUDGETS.supervisor, `supervisor=${supBytes} > ${ROLE_PROMPT_BYTE_BUDGETS.supervisor}`);
  assert.ok(leadBytes <= ROLE_PROMPT_BYTE_BUDGETS.lead, `lead=${leadBytes} > ${ROLE_PROMPT_BYTE_BUDGETS.lead}`);
  assert.ok(agentBytes <= ROLE_PROMPT_BYTE_BUDGETS.agent, `agent=${agentBytes} > ${ROLE_PROMPT_BYTE_BUDGETS.agent}`);
});
