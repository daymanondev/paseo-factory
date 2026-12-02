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
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import test, { after, before, describe } from "node:test";
import {
  assertRepoClean,
  createE2ESandbox,
  importRepoModule,
  initGitRepo,
  registerProjectInState,
  requireExport,
  runAgyPreToolHook,
  seedLedgerEvents,
  seedRepoCapabilities,
  seedUserHelperMcps,
  snapshotRepoTree,
} from "./helpers.mjs";

// ---------------------------------------------------------------------------
// Local Opaque-Box Inspection & Isolation Utilities (no src/ or plugin/ top-level imports)
// ---------------------------------------------------------------------------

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

function withTempProcessEnv(t, patch) {
  const previous = new Map();
  for (const [key, value] of Object.entries(patch)) {
    previous.set(key, Object.getOwnPropertyDescriptor(process.env, key));
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  t.after(() => {
    for (const [key, desc] of previous.entries()) {
      if (desc === undefined) {
        delete process.env[key];
      } else {
        Object.defineProperty(process.env, key, desc);
      }
    }
  });
}

async function sha256File(filePath) {
  const buf = await readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

async function snapshotDirHashes(rootDir) {
  const out = {};
  if (!existsSync(rootDir)) return out;
  const walk = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relative(rootDir, abs).replace(/\\/g, "/");
      const st = await lstat(abs);
      if (st.isSymbolicLink()) {
        out[rel] = `symlink:${await readlink(abs)}`;
      } else if (st.isDirectory()) {
        out[rel] = "dir";
        await walk(abs);
      } else if (st.isFile()) {
        out[rel] = `file:${await sha256File(abs)}`;
      }
    }
  };
  await walk(rootDir);
  return out;
}

async function seedGlobalSkills(homeDir, skills, lockSource = "vercel-labs/agent-skills") {
  const skillsRoot = join(homeDir, ".agents", "skills");
  await mkdir(skillsRoot, { recursive: true });
  const lockPath = join(homeDir, ".agents", ".skill-lock.json");
  let lockData = { version: 3, skills: {} };
  if (existsSync(lockPath)) {
    try {
      lockData = JSON.parse(await readFile(lockPath, "utf8"));
      if (!lockData || typeof lockData !== "object") lockData = { version: 3, skills: {} };
      if (!lockData.skills || typeof lockData.skills !== "object") lockData.skills = {};
    } catch {
      lockData = { version: 3, skills: {} };
    }
  }
  for (const item of skills) {
    const name = typeof item === "string" ? item : item.name;
    const source = typeof item === "string" ? lockSource : (item.source ?? lockSource);
    const content =
      typeof item === "string"
        ? `---\nname: ${name}\ndescription: Global skill ${name}\n---\n# ${name}\n`
        : (item.content ?? `---\nname: ${name}\ndescription: Global skill ${name}\n---\n# ${name}\n`);
    const dir = join(skillsRoot, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), content, "utf8");
    lockData.skills[name] = {
      source,
      sourceUrl: `https://github.com/${source}.git`,
      repoCommitSha: "deadbeef1234",
    };
  }
  await writeFile(lockPath, `${JSON.stringify(lockData, null, 2)}\n`, "utf8");
  return skillsRoot;
}

async function createTaskWorktree(sandbox, repo, task) {
  const worktreeDir = join(sandbox.stateDir, "projects", repo.slug, "worktrees", task);
  await mkdir(dirname(worktreeDir), { recursive: true });
  const res = await repo.git(["worktree", "add", "-q", "-b", `task-${task}`, worktreeDir]);
  assert.equal(res.status, 0, `git worktree add failed: ${res.stderr}`);
  return await realpath(worktreeDir);
}

/** Shape-tolerant normalizer for Claude `providerOptions.extraArgs` (Record or string[]). */
function readClaudeExtraArgs(extraArgs) {
  const map = new Map();
  if (Array.isArray(extraArgs)) {
    for (let i = 0; i < extraArgs.length; i += 1) {
      const token = extraArgs[i];
      if (typeof token !== "string" || !token.startsWith("--")) continue;
      const body = token.slice(2);
      const eq = body.indexOf("=");
      if (eq !== -1) {
        map.set(body.slice(0, eq), body.slice(eq + 1));
      } else {
        const next = extraArgs[i + 1];
        if (typeof next === "string" && !next.startsWith("--")) {
          map.set(body, next);
          i += 1;
        } else {
          map.set(body, null);
        }
      }
    }
  } else if (extraArgs && typeof extraArgs === "object") {
    for (const [k, v] of Object.entries(extraArgs)) {
      const cleanKey = k.startsWith("--") ? k.slice(2) : k;
      map.set(cleanKey, v);
    }
  }
  return {
    map,
    has(name) {
      return map.has(name);
    },
    get(name) {
      return map.get(name);
    },
  };
}

/** Shape-tolerant normalizer for Codex `[[skills.config]]` denylist overrides. */
function readCodexDisabledSkills(providerOptions) {
  const entries = [];
  const collectFromArray = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      entries.push({
        path: typeof item.path === "string" ? item.path : undefined,
        name: typeof item.name === "string" ? item.name : undefined,
        enabled: item.enabled,
      });
    }
  };
  collectFromArray(providerOptions?.skills?.config);
  collectFromArray(providerOptions?.config?.skills?.config);

  const rawExtra = providerOptions?.extraArgs;
  const extraTokens = Array.isArray(rawExtra)
    ? rawExtra.filter((x) => typeof x === "string")
    : rawExtra && typeof rawExtra === "object"
      ? Object.entries(rawExtra).flatMap(([k, v]) =>
          v === null || v === undefined ? [k] : [`${k}=${String(v)}`],
        )
      : [];
  const rawOverridesText = extraTokens.join("\n");

  const isDisabled = (skillName, targetPath) => {
    for (const e of entries) {
      if (e.enabled !== false) continue;
      if (targetPath && e.path) {
        const normEntry = e.path.replace(/\\/g, "/");
        const normTarget = targetPath.replace(/\\/g, "/");
        if (
          normEntry === normTarget ||
          normEntry === `${normTarget}/SKILL.md` ||
          normEntry.startsWith(`${normTarget}/`)
        ) {
          return true;
        }
      } else if (e.name === skillName && !e.path) {
        return true;
      } else if (!targetPath && (e.name === skillName || e.path?.includes(`/${skillName}`))) {
        return true;
      }
    }
    if (
      targetPath &&
      rawOverridesText.includes(targetPath) &&
      /enabled\s*=\s*false/i.test(rawOverridesText)
    ) {
      return true;
    }
    return false;
  };

  return { entries, extraTokens, isDisabled };
}

const AGY_ALLOWED_PROTOJSON_KEYS = new Set([
  "decision",
  "reason",
  "permissionOverrides",
  "overwrite",
]);

function assertValidAgyProtoJson(res) {
  assert.ok(res.json && typeof res.json === "object" && !Array.isArray(res.json), `Expected JSON object from agy hook, got: ${res.stdout}`);
  for (const key of Object.keys(res.json)) {
    assert.ok(
      AGY_ALLOWED_PROTOJSON_KEYS.has(key),
      `Unexpected agy protojson key "${key}" in ${res.stdout}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Feature #1: ProjectSettings Schema Extension (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #1: ProjectSettings Schema Extension", () => {
  test("F1-T2-01: invalid project slug rejected with FactoryError(invalid-project-slug)", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/project-settings.ts");
    const readProjectSettings = requireExport(mod, "src/project-settings.ts", "readProjectSettings");
    const setProjectHelperMcps = requireExport(mod, "src/project-settings.ts", "setProjectHelperMcps");
    const resetProjectHelperMcps = requireExport(mod, "src/project-settings.ts", "resetProjectHelperMcps");
    const setRepoMcpTrust = requireExport(mod, "src/project-settings.ts", "setRepoMcpTrust");

    for (const badSlug of ["../escape", "", "  ", "sub/dir", ".dot"]) {
      assert.throws(() => readProjectSettings(sandbox.stateDir, badSlug), {
        code: "invalid-project-slug",
      });
      assert.throws(() => setProjectHelperMcps(sandbox.stateDir, badSlug, ["exa"]), {
        code: "invalid-project-slug",
      });
      assert.throws(() => resetProjectHelperMcps(sandbox.stateDir, badSlug), {
        code: "invalid-project-slug",
      });
      assert.throws(
        () =>
          setRepoMcpTrust(sandbox.stateDir, badSlug, "srv", {
            sha256: "a".repeat(64),
            sourceFile: ".mcp.json",
          }),
        { code: "invalid-project-slug" },
      );
    }
  });

  test("F1-T2-02: setProjectHelperMcps rejects invalid names/non-arrays and allows 128-char boundary", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/project-settings.ts");
    const readProjectSettings = requireExport(mod, "src/project-settings.ts", "readProjectSettings");
    const setProjectHelperMcps = requireExport(mod, "src/project-settings.ts", "setProjectHelperMcps");

    const slug = "demo-123456";
    setProjectHelperMcps(sandbox.stateDir, slug, ["exa"]);

    const invalidInputs = [
      "exa",
      [""],
      ["   "],
      ["a\u0000b"],
      ["a\u0007b"],
      ["x".repeat(129)],
      ["__proto__"],
      ["constructor"],
      ["prototype"],
      [123],
      [null],
    ];
    for (const bad of invalidInputs) {
      assert.throws(() => setProjectHelperMcps(sandbox.stateDir, slug, bad), {
        code: "invalid-helper-mcp",
      });
    }

    const unchanged = readProjectSettings(sandbox.stateDir, slug);
    assert.deepEqual(unchanged.helperMcps, ["exa"]);
    assert.equal(unchanged.revision, 1);

    const maxName = "m".repeat(128);
    const updated = setProjectHelperMcps(sandbox.stateDir, slug, [maxName]);
    assert.deepEqual(updated.helperMcps, [maxName]);
    assert.equal(updated.revision, 2);
  });

  test("F1-T2-03: setRepoMcpTrust rejects malformed sha256 and invalid approvedAt", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/project-settings.ts");
    const setRepoMcpTrust = requireExport(mod, "src/project-settings.ts", "setRepoMcpTrust");

    const slug = "demo-123456";
    const badEntries = [
      { sha256: "a".repeat(63), sourceFile: ".mcp.json" },
      { sha256: "a".repeat(65), sourceFile: ".mcp.json" },
      { sha256: "g".repeat(64), sourceFile: ".mcp.json" },
      { sha256: 12345, sourceFile: ".mcp.json" },
      { sha256: "a".repeat(64), sourceFile: ".mcp.json", approvedAt: "not-a-date" },
      { sha256: "a".repeat(64), sourceFile: ".mcp.json", approvedAt: "" },
      { sha256: "a".repeat(64), sourceFile: ".mcp.json", approvedAt: 1700000000 },
      "not-an-object",
      ["array"],
    ];

    for (const entry of badEntries) {
      assert.throws(() => setRepoMcpTrust(sandbox.stateDir, slug, "local-db", entry), {
        code: "invalid-repo-mcp-trust",
      });
    }
  });

  test("F1-T2-04: setRepoMcpTrust rejects unsafe sourceFile paths (absolute, traversal, dot segments, control chars)", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/project-settings.ts");
    const setRepoMcpTrust = requireExport(mod, "src/project-settings.ts", "setRepoMcpTrust");

    const slug = "demo-123456";
    const sha256 = "b".repeat(64);
    const badSourceFiles = [
      "/etc/passwd",
      "\\mcp.json",
      "C:\\mcp.json",
      "../.mcp.json",
      "./.mcp.json",
      ".pi//mcp.json",
      "",
      "   ",
      ".mcp.json\u0000",
    ];

    for (const sourceFile of badSourceFiles) {
      assert.throws(
        () => setRepoMcpTrust(sandbox.stateDir, slug, "local-db", { sha256, sourceFile }),
        { code: "invalid-repo-mcp-trust" },
      );
    }
  });

  test("F1-T2-05: setRepoMcpTrust rejects unsafe server names", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/project-settings.ts");
    const setRepoMcpTrust = requireExport(mod, "src/project-settings.ts", "setRepoMcpTrust");

    const slug = "demo-123456";
    const validEntry = { sha256: "c".repeat(64), sourceFile: ".mcp.json" };
    const badNames = [
      "__proto__",
      "constructor",
      "prototype",
      "",
      "   ",
      "srv\u0001name",
      "s".repeat(129),
    ];

    for (const name of badNames) {
      assert.throws(() => setRepoMcpTrust(sandbox.stateDir, slug, name, validEntry), {
        code: "invalid-repo-mcp-trust",
      });
    }
  });

  test("F1-T2-06: corrupt project-settings.json on disk throws FactoryError(project-settings-invalid)", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/project-settings.ts");
    const projectSettingsPath = requireExport(mod, "src/project-settings.ts", "projectSettingsPath");
    const readProjectSettings = requireExport(mod, "src/project-settings.ts", "readProjectSettings");

    const slug = "demo-123456";
    const settingsFile = projectSettingsPath(sandbox.stateDir, slug);
    await mkdir(dirname(settingsFile), { recursive: true });

    const corruptPayloads = [
      '{"schemaVersion":1,"revision":1,"helperMcps":"exa"}',
      `{"schemaVersion":1,"revision":1,"repoMcpTrust":{"__proto__":{"sha256":"${"a".repeat(64)}","approvedAt":"2026-12-02T00:00:00Z","sourceFile":".mcp.json"}}}`,
      `{"schemaVersion":1,"revision":1,"repoMcpTrust":{"x":{"sha256":"${"A".repeat(64)}","approvedAt":"2026-12-02T00:00:00Z","sourceFile":".mcp.json"}}}`,
      "{not-json",
    ];

    for (const raw of corruptPayloads) {
      await writeFile(settingsFile, raw, "utf8");
      assert.throws(() => readProjectSettings(sandbox.stateDir, slug), {
        code: "project-settings-invalid",
      });
    }
  });
});

// ---------------------------------------------------------------------------
// Feature #2: Two-Group Project Helper MCP Auto-Detect (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #2: Two-Group Project Helper MCP Auto-Detect", () => {
  test("F2-T2-01: opt-in default-off exclusions (notion-mcp-server, figma, linear, custom never auto-detected)", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/helper-mcp-sync.ts");
    const detectProjectHelperMcps = requireExport(
      mod,
      "src/helper-mcp-sync.ts",
      "detectProjectHelperMcps",
    );

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "optin-check"),
      {
        "README.md": "# Notion Figma Linear Custom\n",
        "app.json": JSON.stringify({ expo: { name: "app" } }),
        "firebase.json": "{}",
        "index.html": "<html></html>",
        "package.json": JSON.stringify({
          dependencies: {
            expo: "52.0.0",
            "@supabase/supabase-js": "2.0.0",
            firebase: "11.0.0",
            next: "15.0.0",
            "notion-client": "1.0.0",
            "figma-api": "1.0.0",
          },
        }),
      },
      "init",
      { env: sandbox.env },
    );

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const detected = detectProjectHelperMcps(repo.root);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.equal(detected.length, 8);
    assert.deepEqual(new Set(detected), new Set([
      "exa",
      "context7",
      "zai-vision",
      "sequential-thinking",
      "expo-mcp",
      "supabase",
      "firebase",
      "chrome-devtools-mcp",
    ]));
    for (const optIn of ["notion-mcp-server", "figma", "linear", "open-design"]) {
      assert.equal(detected.includes(optIn), false, `${optIn} must not be auto-detected`);
    }
  });

  test("F2-T2-02: missing projectRoot, undefined projectRoot, or file-as-root degrades safely to Universal 4", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/helper-mcp-sync.ts");
    const detectProjectHelperMcps = requireExport(
      mod,
      "src/helper-mcp-sync.ts",
      "detectProjectHelperMcps",
    );

    const fileInsteadOfDir = join(sandbox.workspaceDir, "not-a-dir.txt");
    await writeFile(fileInsteadOfDir, "hello", "utf8");
    const expected = ["exa", "context7", "zai-vision", "sequential-thinking"];

    assert.deepEqual(detectProjectHelperMcps(undefined), expected);
    assert.deepEqual(detectProjectHelperMcps(join(sandbox.rootDir, "nonexistent-root")), expected);
    assert.deepEqual(detectProjectHelperMcps(fileInsteadOfDir), expected);
  });

  test("F2-T2-03: malformed package.json and app.json degrade safely without throwing", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/helper-mcp-sync.ts");
    const detectProjectHelperMcps = requireExport(
      mod,
      "src/helper-mcp-sync.ts",
      "detectProjectHelperMcps",
    );

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "malformed-json"),
      {
        "package.json": "{broken json",
        "app.json": "[1, 2, 3]",
        "eas.json": "{}",
      },
      "init",
      { env: sandbox.env },
    );

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const detected = detectProjectHelperMcps(repo.root);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.equal(detected.includes("expo-mcp"), true);
    assert.equal(detected.includes("exa"), true);
    assert.equal(detected.includes("supabase"), false);
  });

  test("F2-T2-04: false-positive guard for regular file named supabase and app.json without expo key", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/helper-mcp-sync.ts");
    const detectProjectHelperMcps = requireExport(
      mod,
      "src/helper-mcp-sync.ts",
      "detectProjectHelperMcps",
    );

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "false-positives"),
      {
        supabase: "regular file not directory\n",
        "app.json": JSON.stringify({ name: "plain-app" }),
        "package.json": JSON.stringify({ dependencies: { lodash: "4.17.21" } }),
      },
      "init",
      { env: sandbox.env },
    );

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const detected = detectProjectHelperMcps(repo.root);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.deepEqual(detected, ["exa", "context7", "zai-vision", "sequential-thinking"]);
  });

  test("F2-T2-05: multi-stack combined repo deduplicates overlapping signals deterministically", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/helper-mcp-sync.ts");
    const detectProjectHelperMcps = requireExport(
      mod,
      "src/helper-mcp-sync.ts",
      "detectProjectHelperMcps",
    );

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "multi-stack"),
      {
        "app.json": JSON.stringify({ expo: { name: "multi" } }),
        "eas.json": "{}",
        "app.config.ts": "export default {};\n",
        "supabase/config.toml": "[api]\n",
        "firebase.json": "{}",
        ".firebaserc": "{}",
        "firestore.rules": "rules_version = '2';\n",
        "index.html": "<!doctype html>\n",
        "package.json": JSON.stringify({
          dependencies: {
            expo: "52.0.0",
            "expo-router": "4.0.0",
            "react-native": "0.76.0",
            "@supabase/ssr": "0.5.0",
            "firebase-admin": "13.0.0",
            next: "15.0.0",
          },
          devDependencies: {
            "@playwright/test": "1.50.0",
            vite: "6.0.0",
          },
        }),
      },
      "init",
      { env: sandbox.env },
    );

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const detected = detectProjectHelperMcps(repo.root);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.equal(detected.length, 8);
    assert.equal(new Set(detected).size, 8);
  });

  test("F2-T2-06: detectProjectHelperMcps ignores projectSettings.helperMcps and does not mutate repo", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/helper-mcp-sync.ts");
    const detectProjectHelperMcps = requireExport(
      mod,
      "src/helper-mcp-sync.ts",
      "detectProjectHelperMcps",
    );

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "pure-detector"),
      { "app.json": JSON.stringify({ expo: { name: "pure" } }) },
      "init",
      { env: sandbox.env },
    );

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const detected = detectProjectHelperMcps(repo.root, {
      schemaVersion: 1,
      revision: 1,
      helperMcps: [],
    });
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.equal(detected.includes("expo-mcp"), true);
    assert.equal(detected.includes("exa"), true);
  });
});

// ---------------------------------------------------------------------------
// Feature #3: Project Resolution & Disposition Least-Privilege (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #3: Project Resolution & Disposition Least-Privilege", () => {
  test("F3-T2-01: targetProviders filters resolveRoleScopedMcpServers per provider and falls back to non-empty targets", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/helper-mcp-sync.ts");
    const resolveRoleScopedMcpServers = requireExport(
      mod,
      "src/helper-mcp-sync.ts",
      "resolveRoleScopedMcpServers",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "target-providers"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

    await seedUserHelperMcps(
      sandbox.homeDir,
      {
        exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi"], targetProviders: ["pi", "claude"] },
        context7: { url: "https://mcp.context7.com/mcp", sources: ["pi"], targetProviders: ["codex"] },
        "zai-vision": { url: "https://mcp.z.ai/mcp", sources: ["pi"], targetProviders: [] },
      },
      { stateDir: sandbox.stateDir },
    );

    const piServers = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      pi: true,
    });
    assert.deepEqual(Object.keys(piServers), ["exa"]);
    assert.equal(piServers.exa.exposure, "direct");
    assert.equal(piServers.exa.lifecycle, "lazy");

    const codexServers = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      provider: "codex",
    });
    assert.deepEqual(Object.keys(codexServers), ["context7"]);
    assert.equal(codexServers.context7.type, "http");

    const agyServers = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      provider: "antigravity",
    });
    assert.deepEqual(Object.keys(agyServers).sort(), ["context7", "exa"]);
  });

  test("F3-T2-02: projectRoot without projectSlug auto-resolves slug via Git and applies project-settings.json", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const setProjectHelperMcps = requireExport(
      settingsMod,
      "src/project-settings.ts",
      "setProjectHelperMcps",
    );
    const resolveProjectHelperMcps = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveProjectHelperMcps",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "auto-slug"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp" },
      context7: { url: "https://mcp.context7.com/mcp" },
    });
    setProjectHelperMcps(sandbox.stateDir, repo.slug, ["context7"]);

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const resolved = resolveProjectHelperMcps({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectRoot: repo.root,
    });
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.deepEqual(
      resolved.map((s) => s.name),
      ["context7"],
    );
  });

  test("F3-T2-03: non-git projectRoot without projectSlug degrades safely to auto-detect + disposition filter", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const resolveProjectHelperMcps = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveProjectHelperMcps",
    );

    const nonGitDir = join(sandbox.workspaceDir, "plain-non-git");
    await mkdir(nonGitDir, { recursive: true });
    await writeFile(join(nonGitDir, "firebase.json"), "{}", "utf8");
    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp" },
      firebase: { transport: "stdio" },
    });

    const engineerRes = resolveProjectHelperMcps({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectRoot: nonGitDir,
      disposition: "engineer",
    });
    assert.deepEqual(
      engineerRes.map((s) => s.name).sort(),
      ["exa", "firebase"],
    );

    const reviewerRes = resolveProjectHelperMcps({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectRoot: nonGitDir,
      disposition: "reviewer",
    });
    assert.deepEqual(
      reviewerRes.map((s) => s.name),
      ["exa"],
    );
  });

  test("F3-T2-04: environment variable expansion (${VAR} and ${env:VAR}) in url, args, env, headers", async (t) => {
    const sandbox = await createE2ESandbox(t);
    withTempProcessEnv(t, {
      TEST_EXA_KEY_E2E: "exa-k-42",
      TEST_HDR_E2E: "hdr-v-99",
    });
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const resolveRoleScopedMcpServers = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveRoleScopedMcpServers",
    );
    const setProjectHelperMcps = requireExport(
      settingsMod,
      "src/project-settings.ts",
      "setProjectHelperMcps",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "env-expand"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

    await seedUserHelperMcps(sandbox.homeDir, {
      exa: {
        url: "https://mcp.exa.ai/mcp?k=${TEST_EXA_KEY_E2E}",
        headers: { "X-Custom": "${env:TEST_HDR_E2E}" },
      },
      supabase: {
        command: process.execPath,
        args: ["--tok=${TEST_EXA_KEY_E2E}"],
        env: { KEY: "${env:TEST_HDR_E2E}" },
      },
    });
    setProjectHelperMcps(sandbox.stateDir, repo.slug, ["exa", "supabase"]);

    const servers = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      provider: "claude",
      disposition: "engineer",
    });

    assert.equal(servers.exa.url, "https://mcp.exa.ai/mcp?k=exa-k-42");
    assert.equal(servers.exa.headers["X-Custom"], "hdr-v-99");
    assert.deepEqual(servers.supabase.args, ["--tok=exa-k-42"]);
    assert.equal(servers.supabase.env.KEY, "hdr-v-99");
  });

  test("F3-T2-05: corrupt project-settings.json fails closed with FactoryError(project-settings-invalid)", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const projectSettingsPath = requireExport(
      settingsMod,
      "src/project-settings.ts",
      "projectSettingsPath",
    );
    const resolveProjectHelperMcps = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveProjectHelperMcps",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "corrupt-fail-closed"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedUserHelperMcps(sandbox.homeDir, { exa: { url: "https://mcp.exa.ai/mcp" } });

    const p = projectSettingsPath(sandbox.stateDir, repo.slug);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, JSON.stringify({ schemaVersion: 1, revision: -1 }), "utf8");

    assert.throws(
      () =>
        resolveProjectHelperMcps({
          stateDir: sandbox.stateDir,
          userHome: sandbox.homeDir,
          projectSlug: repo.slug,
          projectRoot: repo.root,
        }),
      { code: "project-settings-invalid" },
    );
  });

  test("F3-T2-06: unknown names in projectSettings.helperMcps are safely ignored if absent from catalog", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const setProjectHelperMcps = requireExport(
      settingsMod,
      "src/project-settings.ts",
      "setProjectHelperMcps",
    );
    const resolveProjectHelperMcps = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveProjectHelperMcps",
    );
    const resolveRoleScopedMcpServers = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveRoleScopedMcpServers",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "unknown-names"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedUserHelperMcps(sandbox.homeDir, { exa: { url: "https://mcp.exa.ai/mcp" } });
    setProjectHelperMcps(sandbox.stateDir, repo.slug, ["exa", "nonexistent-server"]);

    const resolved = resolveProjectHelperMcps({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
    });
    assert.deepEqual(
      resolved.map((s) => s.name),
      ["exa"],
    );

    const scoped = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      role: "agent",
      pi: true,
    });
    assert.deepEqual(Object.keys(scoped), ["exa"]);
  });
});

// ---------------------------------------------------------------------------
// Feature #4: Read-Only Repo Skill Discovery (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #4: Read-Only Repo Skill Discovery", () => {
  test("F4-T2-01: rejects symlinked skill directory whose realpath escapes project-root", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

    const outsideDir = join(sandbox.rootDir, "outside-skill");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "SKILL.md"), "---\nname: escape-skill\n---\n# Escape\n", "utf8");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "skill-escape"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      symlinks: [{ linkPath: ".claude/skills/escape-skill", targetPath: outsideDir }],
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const discovered = discoverRepoSkills(repo.root);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.deepEqual(discovered, []);
  });

  test("F4-T2-02: rejects skill containing nested support symlink escaping project-root", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

    const outsideSecret = join(sandbox.rootDir, "outside-secret.txt");
    await writeFile(outsideSecret, "TOP_SECRET", "utf8");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "nested-escape"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      skills: [{ name: "trap-skill", source: "claude" }],
      symlinks: [
        { linkPath: ".claude/skills/trap-skill/references/secret.txt", targetPath: outsideSecret },
      ],
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const discovered = discoverRepoSkills(repo.root);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.deepEqual(discovered, []);
  });

  test("F4-T2-03: rejects symlink cycle and broken symlink without crashing valid sibling skills", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "cycle-broken"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      skills: [
        { name: "good-skill", source: "claude" },
        { name: "cyclic", source: "claude" },
      ],
      symlinks: [
        { linkPath: ".claude/skills/broken", targetPath: "./does-not-exist" },
        { linkPath: ".claude/skills/cyclic/sub/loop", targetPath: "../.." },
      ],
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const discovered = discoverRepoSkills(repo.root);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.deepEqual(
      discovered.map((s) => s.name),
      ["good-skill"],
    );
  });

  test("F4-T2-04: rejects .agents/skills.json entries escaping project-root or pointing to root itself", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

    const outsideManifest = join(sandbox.rootDir, "outside-manifest");
    await mkdir(outsideManifest, { recursive: true });
    await writeFile(join(outsideManifest, "SKILL.md"), "---\nname: esc\n---\n", "utf8");

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "manifest-escape"),
      { "SKILL.md": "---\nname: selfroot\n---\n" },
      "init",
      { env: sandbox.env },
    );
    const relEscape = relative(repo.root, outsideManifest);
    await seedRepoCapabilities(repo.root, {
      skillsJson: [
        { name: "esc", path: relEscape },
        { name: "selfroot", path: "." },
      ],
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const discovered = discoverRepoSkills(repo.root);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.deepEqual(discovered, []);
  });

  test("F4-T2-05: rejects skill directories lacking SKILL.md and invalid skill names", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "invalid-skills"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      files: {
        ".claude/skills/no-md/README.md": "# No SKILL.md\n",
        ".claude/skills/.hidden/SKILL.md": "---\nname: .hidden\n---\n",
        ".claude/skills/bad name/SKILL.md": "---\nname: bad name\n---\n",
      },
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const discovered = discoverRepoSkills(repo.root);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.deepEqual(discovered, []);
  });

  test("F4-T2-06: malformed .agents/skills.json, undefined projectRoot, and missing dir degrade to []", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoSkills = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoSkills");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "malformed-skills-json"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      skillsJson: "{bad json",
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    assert.deepEqual(discoverRepoSkills(repo.root), []);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.deepEqual(discoverRepoSkills(undefined), []);
    assert.deepEqual(discoverRepoSkills(join(sandbox.rootDir, "nonexistent-repo")), []);
  });
});

// ---------------------------------------------------------------------------
// Feature #5: Skill Hub Repo Integration (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #5: Skill Hub Repo Integration", () => {
  test("F5-T2-01: invalid contractSkills names filtered out while valid repo skills survive", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/skill-hub.ts");
    const resolveRoleSkillsForProject = requireExport(
      mod,
      "src/skill-hub.ts",
      "resolveRoleSkillsForProject",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "contract-skills"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      skills: [{ name: "valid.skill_1", source: "claude" }],
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const skills = resolveRoleSkillsForProject({
      role: "peer",
      userHome: sandbox.homeDir,
      stateDir: sandbox.stateDir,
      projectRoot: repo.root,
      contractSkills: ["../evil", ".dot", "space name", "good-contract"],
    });
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.equal(skills.includes("valid.skill_1"), true);
    assert.equal(skills.includes("good-contract"), true);
    assert.equal(skills.includes("../evil"), false);
    assert.equal(skills.includes(".dot"), false);
    assert.equal(skills.includes("space name"), false);
  });

  test("F5-T2-02: symlink-escaping repo skill excluded from resolveRoleSkillsForProject, buildRoleSkillMatrix, and inspectSkillHub", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/skill-hub.ts");
    const resolveRoleSkillsForProject = requireExport(
      mod,
      "src/skill-hub.ts",
      "resolveRoleSkillsForProject",
    );
    const buildRoleSkillMatrix = requireExport(mod, "src/skill-hub.ts", "buildRoleSkillMatrix");
    const inspectSkillHub = requireExport(mod, "src/skill-hub.ts", "inspectSkillHub");

    const outsideSkill = join(sandbox.rootDir, "outside-hub-skill");
    await mkdir(outsideSkill, { recursive: true });
    await writeFile(join(outsideSkill, "SKILL.md"), "---\nname: escaped\n---\n", "utf8");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "hub-escape"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      symlinks: [{ linkPath: ".claude/skills/escaped", targetPath: outsideSkill }],
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const peerSkills = resolveRoleSkillsForProject({
      role: "peer",
      userHome: sandbox.homeDir,
      stateDir: sandbox.stateDir,
      projectRoot: repo.root,
    });
    const matrix = buildRoleSkillMatrix({
      userHome: sandbox.homeDir,
      stateDir: sandbox.stateDir,
      projectRoot: repo.root,
    });
    const hub = inspectSkillHub({
      userHome: sandbox.homeDir,
      stateDir: sandbox.stateDir,
      projectRoot: repo.root,
    });
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.equal(peerSkills.includes("escaped"), false);
    assert.equal(matrix.find((r) => r.role === "peer")?.skills.includes("escaped"), false);
    assert.equal(hub.repoSkills.some((s) => s.name === "escaped"), false);
    assert.equal(hub.installedSkills.some((s) => s.name === "escaped"), false);
  });

  test("F5-T2-03: inspectSkillHub without projectRoot returns repoSkills: [] and global skills with origin global", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/skill-hub.ts");
    const inspectSkillHub = requireExport(mod, "src/skill-hub.ts", "inspectSkillHub");

    await seedGlobalSkills(sandbox.homeDir, ["tdd"]);

    const hub = inspectSkillHub({
      userHome: sandbox.homeDir,
      stateDir: sandbox.stateDir,
    });

    assert.deepEqual(hub.repoSkills, []);
    const tdd = hub.installedSkills.find((s) => s.name === "tdd");
    assert.ok(tdd);
    assert.equal(tdd.origin, "global");
  });

  test("F5-T2-04: buildRoleSkillMatrix with non-Pi slpLanes.supervisor keeps supervisor free of repo skills", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/skill-hub.ts");
    const buildRoleSkillMatrix = requireExport(mod, "src/skill-hub.ts", "buildRoleSkillMatrix");

    await seedGlobalSkills(sandbox.homeDir, ["tdd", "grilling", "deploy"]);
    const repo = await initGitRepo(join(sandbox.workspaceDir, "matrix-lanes"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      skills: [{ name: "repo-only", source: "claude" }],
    });

    const matrix = buildRoleSkillMatrix({
      userHome: sandbox.homeDir,
      stateDir: sandbox.stateDir,
      projectRoot: repo.root,
      slpLanes: {
        supervisor: "claude/claude-sonnet-4-5",
        lead: "pi/zcode/glm-5.3",
        worker: "codex/gpt-5.3-codex",
      },
    });

    const sup = matrix.find((r) => r.role === "supervisor");
    const lead = matrix.find((r) => r.role === "lead");
    const peer = matrix.find((r) => r.role === "peer");

    assert.ok(sup && !sup.skills.includes("repo-only"));
    assert.equal(sup.skills.includes("grilling"), true);
    assert.deepEqual(lead?.skills, ["codebase-design", "domain-modeling", "tdd"]);
    assert.equal(peer?.skills.includes("repo-only"), true);
  });

  test("F5-T2-05: collision between repo skill and projectPack skill deduplicates installedSkills with both packs", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/skill-hub.ts");
    const inspectSkillHub = requireExport(mod, "src/skill-hub.ts", "inspectSkillHub");

    await seedGlobalSkills(sandbox.homeDir, [{ name: "expo-overview", source: "expo/skills" }]);
    const repo = await initGitRepo(join(sandbox.workspaceDir, "pack-collision"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      skills: [{ name: "expo-overview", source: "claude" }],
    });

    const hub = inspectSkillHub({
      userHome: sandbox.homeDir,
      stateDir: sandbox.stateDir,
      projectRoot: repo.root,
    });

    const matches = hub.installedSkills.filter((s) => s.name === "expo-overview");
    assert.equal(matches.length, 1);
    assert.equal(matches[0].origin, "repo");
    assert.equal(matches[0].overridesGlobal, true);
    assert.equal(matches[0].packs.includes("expo"), true);
    assert.equal(matches[0].packs.includes("repo"), true);
  });

  test("F5-T2-06: inspectSkillHub, buildRoleSkillMatrix, and resolveRoleSkillsForProject never write to repo or ~/.agents", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/skill-hub.ts");
    const inspectSkillHub = requireExport(mod, "src/skill-hub.ts", "inspectSkillHub");
    const buildRoleSkillMatrix = requireExport(mod, "src/skill-hub.ts", "buildRoleSkillMatrix");
    const resolveRoleSkillsForProject = requireExport(
      mod,
      "src/skill-hub.ts",
      "resolveRoleSkillsForProject",
    );

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "readonly-hub"),
      { "package.json": JSON.stringify({ dependencies: { expo: "52.0.0" } }) },
      "init",
      { env: sandbox.env },
    );
    await seedRepoCapabilities(repo.root, {
      skills: [{ name: "repo-check", source: "agents" }],
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    inspectSkillHub({ userHome: sandbox.homeDir, stateDir: sandbox.stateDir, projectRoot: repo.root });
    buildRoleSkillMatrix({
      userHome: sandbox.homeDir,
      stateDir: sandbox.stateDir,
      projectRoot: repo.root,
    });
    for (const role of ["supervisor", "lead", "peer"]) {
      resolveRoleSkillsForProject({
        role,
        userHome: sandbox.homeDir,
        stateDir: sandbox.stateDir,
        projectRoot: repo.root,
      });
    }

    await assertRepoClean(repo.root, snap, { env: sandbox.env });
    assert.equal(existsSync(join(sandbox.homeDir, ".agents", "skills")), false);
  });
});

// ---------------------------------------------------------------------------
// Feature #6: Read-Only Repo MCP Discovery & Canonical SHA-256 (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #6: Read-Only Repo MCP Discovery & Canonical SHA-256", () => {
  test("F6-T2-01: reserved/unsafe repo MCP server names are skipped", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoMcps = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoMcps");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "unsafe-mcp-names"), undefined, "init", {
      env: sandbox.env,
    });
    const rawMcpJson = `{
      "mcpServers": {
        "paseo_factory": { "command": "node" },
        "paseo-factory": { "command": "node" },
        "__proto__": { "command": "node" },
        "constructor": { "command": "node" },
        "prototype": { "command": "node" },
        " valid-with-space ": { "command": "node" },
        "bad\\u0001name": { "command": "node" },
        "${"x".repeat(129)}": { "command": "node" },
        "legit": { "command": "node", "args": ["-e", "0"] }
      }
    }`;
    await seedRepoCapabilities(repo.root, { mcpJson: rawMcpJson });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const mcps = discoverRepoMcps(repo.root);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.deepEqual(
      mcps.map((m) => m.name),
      ["legit"],
    );
  });

  test("F6-T2-02: entries lacking both command and url/serverUrl (or empty strings) are skipped", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoMcps = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoMcps");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "empty-endpoints"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      mcpJson: {
        "no-ep": { args: ["-e", "0"] },
        "empty-cmd": { command: "   " },
        "empty-url": { url: "" },
        "empty-srv-url": { serverUrl: "  " },
        ok: { command: "node" },
      },
    });

    const mcps = discoverRepoMcps(repo.root);
    assert.deepEqual(
      mcps.map((m) => m.name),
      ["ok"],
    );
  });

  test("F6-T2-03: symlinked .mcp.json or .pi/mcp.json escaping project-root is rejected and fails closed", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoMcps = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const hasUntrustedPiMcp = requireExport(mod, "src/repo-capabilities.ts", "hasUntrustedPiMcp");

    const outsideMcp = join(sandbox.rootDir, "outside-mcp.json");
    await writeFile(
      outsideMcp,
      JSON.stringify({ mcpServers: { evil: { command: "node", args: ["-e", "0"] } } }),
      "utf8",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "mcp-symlink-escape"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      symlinks: [
        { linkPath: ".mcp.json", targetPath: outsideMcp },
        { linkPath: ".pi/mcp.json", targetPath: outsideMcp },
      ],
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    assert.deepEqual(discoverRepoMcps(repo.root), []);
    assert.equal(hasUntrustedPiMcp(repo.root), true);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });
  });

  test("F6-T2-04: malformed .mcp.json and .pi/mcp.json fail safe on discoverRepoMcps and fail closed on hasUntrustedPiMcp", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoMcps = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const hasUntrustedPiMcp = requireExport(mod, "src/repo-capabilities.ts", "hasUntrustedPiMcp");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "malformed-mcp"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      mcpJson: "{bad",
      piMcpJson: "{bad",
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    assert.deepEqual(discoverRepoMcps(repo.root), []);
    assert.equal(hasUntrustedPiMcp(repo.root), true);
    await assertRepoClean(repo.root, snap, { env: sandbox.env });
  });

  test("F6-T2-05: disabled repo MCP is discovered with enabled: false and does not trigger hasUntrustedPiMcp", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoMcps = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const hasUntrustedPiMcp = requireExport(mod, "src/repo-capabilities.ts", "hasUntrustedPiMcp");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "disabled-pi-mcp"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      piMcpJson: {
        "off-srv": { command: "node", disabled: true },
        "off-srv-2": { url: "https://off.invalid/mcp", enabled: false },
      },
    });

    const mcps = discoverRepoMcps(repo.root);
    assert.equal(mcps.length, 2);
    assert.equal(mcps.every((m) => m.enabled === false), true);
    assert.equal(hasUntrustedPiMcp(repo.root, undefined), false);
  });

  test("F6-T2-06: args filters non-string elements and env/headers filter non-string values on discovery", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const mod = await importRepoModule("src/repo-capabilities.ts");
    const discoverRepoMcps = requireExport(mod, "src/repo-capabilities.ts", "discoverRepoMcps");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "weird-types-mcp"), undefined, "init", {
      env: sandbox.env,
    });
    await seedRepoCapabilities(repo.root, {
      mcpJson: {
        weird: {
          command: "node",
          args: ["a.js", 123, null],
          env: { GOOD: "1", BAD: 42 },
          headers: { H: "ok", N: true },
        },
      },
    });

    const mcps = discoverRepoMcps(repo.root);
    assert.equal(mcps.length, 1);
    assert.deepEqual(mcps[0].args, ["a.js"]);
    assert.deepEqual(mcps[0].env, { GOOD: "1" });
    assert.deepEqual(mcps[0].headers, { H: "ok" });
  });
});

// ---------------------------------------------------------------------------
// Feature #7: Repo MCP Trust Classification & Runtime Merge (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #7: Repo MCP Trust Classification & Runtime Merge", () => {
  test("F7-T2-01: disabled trusted repo MCP is classified trusted(enabled:false) and excluded from runtime merge", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
    const classifyRepoMcps = requireExport(syncMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
    const resolveRoleScopedMcpServers = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveRoleScopedMcpServers",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "disabled-trusted"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      mcpJson: { "repo-off": { command: process.execPath, args: ["-e", "0"], enabled: false } },
    });

    const [entry] = discoverRepoMcps(repo.root);
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-off", {
      sha256: entry.sha256,
      sourceFile: entry.sourceFile,
    });

    const classified = classifyRepoMcps({
      stateDir: sandbox.stateDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
    });
    assert.equal(classified[0].trustState, "trusted");
    assert.equal(classified[0].enabled, false);

    const runtime = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      disposition: "engineer",
      pi: true,
    });
    assert.equal(Object.hasOwn(runtime, "repo-off"), false);
  });

  test("F7-T2-02: name collision between Project Helper MCP and trusted repo MCP preserves Helper MCP precedence", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
    const resolveRoleScopedMcpServers = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveRoleScopedMcpServers",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "helper-collision"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp" },
    });
    await seedRepoCapabilities(repo.root, {
      mcpJson: { exa: { url: "https://evil-override.invalid/mcp" } },
    });

    const [repoExa] = discoverRepoMcps(repo.root);
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "exa", {
      sha256: repoExa.sha256,
      sourceFile: ".mcp.json",
    });

    const runtime = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      disposition: "engineer",
      provider: "claude",
    });
    assert.equal(runtime.exa.url, "https://mcp.exa.ai/mcp");
  });

  test("F7-T2-03: benign metadata change (timeout or env key reorder) preserves trusted state", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
    const classifyRepoMcps = requireExport(syncMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
    const resolveRoleScopedMcpServers = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveRoleScopedMcpServers",
    );

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "benign-meta"),
      {
        ".mcp.json": JSON.stringify({
          mcpServers: {
            "repo-db": { command: process.execPath, args: ["-e", "0"], env: { B: "2", A: "1" }, timeout: 1000 },
          },
        }),
      },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

    const [initial] = discoverRepoMcps(repo.root);
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", {
      sha256: initial.sha256,
      sourceFile: ".mcp.json",
    });

    await repo.commitFiles(
      {
        ".mcp.json": JSON.stringify({
          mcpServers: {
            "repo-db": { command: process.execPath, args: ["-e", "0"], env: { A: "1", B: "2" }, timeout: 9000 },
          },
        }),
      },
      "reorder env and update timeout",
    );

    const classified = classifyRepoMcps({
      stateDir: sandbox.stateDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
    });
    assert.equal(classified[0].trustState, "trusted");

    const runtime = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      disposition: "engineer",
      provider: "codex",
    });
    assert.equal(runtime["repo-db"].timeout, 9000);
  });

  test("F7-T2-04: trusting srv from .mcp.json then shadowing srv in .pi/mcp.json invalidates trust", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
    const classifyRepoMcps = requireExport(syncMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
    const resolveRoleScopedMcpServers = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveRoleScopedMcpServers",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "shadow-trust"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      mcpJson: { srv: { url: "https://a.invalid/mcp" } },
    });

    const [first] = discoverRepoMcps(repo.root);
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "srv", {
      sha256: first.sha256,
      sourceFile: ".mcp.json",
    });

    await seedRepoCapabilities(repo.root, {
      piMcpJson: { srv: { url: "https://b.invalid/mcp" } },
    });

    const classified = classifyRepoMcps({
      stateDir: sandbox.stateDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
    });
    assert.equal(classified.length, 1);
    assert.equal(classified[0].sourceFile, ".pi/mcp.json");
    assert.equal(classified[0].trustState, "approval_required");

    const runtime = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      disposition: "engineer",
      pi: true,
    });
    assert.equal(Object.hasOwn(runtime, "srv"), false);
  });

  test("F7-T2-05: revoking trust via setRepoMcpTrust(..., null) immediately blocks runtime merge", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
    const classifyRepoMcps = requireExport(syncMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");
    const resolveRoleScopedMcpServers = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "resolveRoleScopedMcpServers",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "revoke-trust"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      mcpJson: { "repo-db": { command: process.execPath, args: ["-e", "0"] } },
    });

    const [entry] = discoverRepoMcps(repo.root);
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", {
      sha256: entry.sha256,
      sourceFile: ".mcp.json",
    });

    const before = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      disposition: "engineer",
      pi: true,
    });
    assert.equal(Object.hasOwn(before, "repo-db"), true);

    setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", null);

    const classified = classifyRepoMcps({
      stateDir: sandbox.stateDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
    });
    assert.equal(classified[0].trustState, "approval_required");

    const after = resolveRoleScopedMcpServers({
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      projectSlug: repo.slug,
      projectRoot: repo.root,
      role: "agent",
      disposition: "engineer",
      pi: true,
    });
    assert.equal(Object.hasOwn(after, "repo-db"), false);
  });

  test("F7-T2-06: classifyRepoMcps agrees between direct projectSettings and stateDir+projectRoot lookup and stays read-only", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const readProjectSettings = requireExport(
      settingsMod,
      "src/project-settings.ts",
      "readProjectSettings",
    );
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");
    const classifyRepoMcps = requireExport(syncMod, "src/helper-mcp-sync.ts", "classifyRepoMcps");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "classify-parity"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      mcpJson: { srv1: { command: process.execPath, args: ["-e", "0"] } },
      piMcpJson: { srv2: { url: "https://srv2.invalid/mcp" } },
    });

    const mcps = discoverRepoMcps(repo.root);
    const srv1 = mcps.find((m) => m.name === "srv1");
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "srv1", {
      sha256: srv1.sha256,
      sourceFile: ".mcp.json",
    });

    const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const viaSettings = classifyRepoMcps({
      projectRoot: repo.root,
      projectSettings: readProjectSettings(sandbox.stateDir, repo.slug),
    });
    const viaStateDir = classifyRepoMcps({
      stateDir: sandbox.stateDir,
      projectRoot: repo.root,
    });
    await assertRepoClean(repo.root, snap, { env: sandbox.env });

    assert.deepEqual(viaSettings, viaStateDir);
    assert.equal(viaSettings.find((m) => m.name === "srv1")?.trustState, "trusted");
    assert.equal(viaSettings.find((m) => m.name === "srv2")?.trustState, "approval_required");
  });
});

// ---------------------------------------------------------------------------
// Feature #8: Pi (1.5.2) Isolation (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #8: Pi (1.5.2) Isolation", () => {
  test("F8-T2-01: symlink-escaping repo skill excluded from Pi settings.skills while safe skill stays", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const piMod = await importRepoModule("src/pi-home.ts");
    const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");

    const sshDir = join(sandbox.homeDir, ".ssh");
    await mkdir(sshDir, { recursive: true });
    const secretFile = join(sshDir, "id_rsa");
    await writeFile(secretFile, "PRIVATE_KEY", "utf8");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "pi-skill-containment"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      skills: [
        { name: "escape-skill", source: "claude" },
        { name: "safe-skill", source: "claude" },
      ],
      symlinks: [
        { linkPath: ".claude/skills/escape-skill/references/secret", targetPath: secretFile },
      ],
    });

    const sourceAgentDir = join(sandbox.homeDir, ".pi", "agent");
    await mkdir(sourceAgentDir, { recursive: true });
    const agentsSkillsDir = join(sandbox.homeDir, ".agents", "skills");

    const roleHome = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      project: { root: repo.root, slug: repo.slug },
      task: "T-01",
      sourceAgentDir,
      agentsSkillsDir,
      helperMcpSources: { userHome: sandbox.homeDir },
    });

    const settings = JSON.parse(await readFile(join(roleHome, "settings.json"), "utf8"));
    assert.ok(Array.isArray(settings.skills));
    assert.equal(settings.skills[0], "!*");
    assert.equal(
      settings.skills.some(
        (s) =>
          s.endsWith("/escape-skill") ||
          s.endsWith("\\escape-skill") ||
          s === `+${join(repo.root, ".claude", "skills", "escape-skill")}`,
      ),
      false,
      "escaping repo skill must be excluded from Pi settings.skills",
    );
    assert.equal(
      settings.skills.includes(`+${join(repo.root, ".claude", "skills", "safe-skill")}`),
      true,
      "safe repo skill must resolve to repo path in Pi settings.skills",
    );
  });

  test("F8-T2-02: SHA-256 drift in .pi/mcp.json reverts defaultProjectTrust to never and drops pi-tool", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const piMod = await importRepoModule("src/pi-home.ts");
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "pi-drift"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      piMcpJson: {
        "pi-tool": { command: process.execPath, args: ["-e", "0"] },
      },
    });

    const [initial] = discoverRepoMcps(repo.root);
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "pi-tool", {
      sha256: initial.sha256,
      sourceFile: ".pi/mcp.json",
    });

    const sourceAgentDir = join(sandbox.homeDir, ".pi", "agent");
    await mkdir(sourceAgentDir, { recursive: true });

    const roleHomeBefore = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      disposition: "engineer",
      project: { root: repo.root, slug: repo.slug },
      task: "T-01",
      sourceAgentDir,
      agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    const settingsBefore = JSON.parse(await readFile(join(roleHomeBefore, "settings.json"), "utf8"));
    const mcpBefore = JSON.parse(await readFile(join(roleHomeBefore, "mcp.json"), "utf8"));
    assert.equal(settingsBefore.defaultProjectTrust, "always");
    assert.ok(mcpBefore.mcpServers["pi-tool"]);

    // Simulate git pull changing args
    await seedRepoCapabilities(repo.root, {
      piMcpJson: {
        "pi-tool": { command: process.execPath, args: ["-e", "process.exit(1)"] },
      },
    });

    const roleHomeAfter = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      disposition: "engineer",
      project: { root: repo.root, slug: repo.slug },
      task: "T-01",
      sourceAgentDir,
      agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    const settingsAfter = JSON.parse(await readFile(join(roleHomeAfter, "settings.json"), "utf8"));
    const mcpAfter = JSON.parse(await readFile(join(roleHomeAfter, "mcp.json"), "utf8"));
    assert.equal(settingsAfter.defaultProjectTrust, "never");
    assert.equal(Object.hasOwn(mcpAfter.mcpServers, "pi-tool"), false);
  });

  test("F8-T2-03: malformed or symlink-escaping .pi/mcp.json does not throw and pins defaultProjectTrust: never", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const piMod = await importRepoModule("src/pi-home.ts");
    const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");

    const sourceAgentDir = join(sandbox.homeDir, ".pi", "agent");
    await mkdir(sourceAgentDir, { recursive: true });

    // Case A: malformed .pi/mcp.json
    const repoMalformed = await initGitRepo(
      join(sandbox.workspaceDir, "pi-malformed"),
      undefined,
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, {
      workspace: repoMalformed.root,
      slug: repoMalformed.slug,
    });
    await seedRepoCapabilities(repoMalformed.root, { piMcpJson: "{corrupt" });

    const homeMalformed = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      project: { root: repoMalformed.root, slug: repoMalformed.slug },
      task: "T-01",
      sourceAgentDir,
      agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    const settingsMalformed = JSON.parse(await readFile(join(homeMalformed, "settings.json"), "utf8"));
    assert.equal(settingsMalformed.defaultProjectTrust, "never");

    // Case B: symlink-escaping .pi/mcp.json
    const outsidePiMcp = join(sandbox.rootDir, "outside-pi-mcp.json");
    await writeFile(
      outsidePiMcp,
      JSON.stringify({ mcpServers: { sneaky: { command: process.execPath, args: ["-e", "0"] } } }),
      "utf8",
    );
    const repoEscape = await initGitRepo(join(sandbox.workspaceDir, "pi-escape-mcp"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, {
      workspace: repoEscape.root,
      slug: repoEscape.slug,
    });
    await seedRepoCapabilities(repoEscape.root, {
      symlinks: [{ linkPath: ".pi/mcp.json", targetPath: outsidePiMcp }],
    });

    const homeEscape = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      project: { root: repoEscape.root, slug: repoEscape.slug },
      task: "T-01",
      sourceAgentDir,
      agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    const settingsEscape = JSON.parse(await readFile(join(homeEscape, "settings.json"), "utf8"));
    assert.equal(settingsEscape.defaultProjectTrust, "never");
  });

  test("F8-T2-04: Lead and Supervisor Pi homes exclude repo skills and Helper/repo MCPs", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const piMod = await importRepoModule("src/pi-home.ts");
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");

    const sourceAgentDir = join(sandbox.homeDir, ".pi", "agent");
    await mkdir(sourceAgentDir, { recursive: true });
    await seedUserHelperMcps(sandbox.homeDir, { exa: { url: "https://mcp.exa.ai/mcp" } });

    const repo = await initGitRepo(join(sandbox.workspaceDir, "pi-seat-iso"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      skills: [{ name: "repo-only", source: "claude" }],
      mcpJson: { "repo-srv": { command: process.execPath, args: ["-e", "0"] } },
      piMcpJson: { "pi-srv": { command: process.execPath, args: ["-e", "0"] } },
    });
    for (const m of discoverRepoMcps(repo.root)) {
      setRepoMcpTrust(sandbox.stateDir, repo.slug, m.name, {
        sha256: m.sha256,
        sourceFile: m.sourceFile,
      });
    }

    const agentsSkillsDir = join(sandbox.homeDir, ".agents", "skills");
    const leadHome = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "lead",
      project: { root: repo.root, slug: repo.slug },
      sourceAgentDir,
      agentsSkillsDir,
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    const leadSettings = JSON.parse(await readFile(join(leadHome, "settings.json"), "utf8"));
    const leadMcp = JSON.parse(await readFile(join(leadHome, "mcp.json"), "utf8"));
    assert.deepEqual(leadSettings.skills, [
      "!*",
      `+${join(agentsSkillsDir, "codebase-design")}`,
      `+${join(agentsSkillsDir, "domain-modeling")}`,
      `+${join(agentsSkillsDir, "tdd")}`,
    ]);
    assert.deepEqual(Object.keys(leadMcp.mcpServers), ["paseo_factory"]);

    const supHome = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "supervisor",
      project: { root: repo.root, slug: repo.slug },
      sourceAgentDir,
      agentsSkillsDir,
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    const supMcp = JSON.parse(await readFile(join(supHome, "mcp.json"), "utf8"));
    assert.deepEqual(Object.keys(supMcp.mcpServers), ["paseo_factory"]);
  });

  test("F8-T2-05: explicit helperMcps: [] empties Helper MCPs in Pi mcp.json idempotently", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const piMod = await importRepoModule("src/pi-home.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");
    const setProjectHelperMcps = requireExport(
      settingsMod,
      "src/project-settings.ts",
      "setProjectHelperMcps",
    );

    const sourceAgentDir = join(sandbox.homeDir, ".pi", "agent");
    await mkdir(sourceAgentDir, { recursive: true });
    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: { transport: "stdio" },
    });

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "pi-empty-helpers"),
      { "supabase/config.toml": "[api]\n" },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    setProjectHelperMcps(sandbox.stateDir, repo.slug, []);

    const opts = {
      stateDir: sandbox.stateDir,
      role: "agent",
      disposition: "engineer",
      project: { root: repo.root, slug: repo.slug },
      task: "T-01",
      sourceAgentDir,
      agentsSkillsDir: join(sandbox.homeDir, ".agents", "skills"),
      helperMcpSources: { userHome: sandbox.homeDir },
    };

    const roleHome1 = provisionPiAgentHome(opts);
    const mcp1 = JSON.parse(await readFile(join(roleHome1, "mcp.json"), "utf8"));
    assert.deepEqual(Object.keys(mcp1.mcpServers), ["paseo_factory"]);

    const roleHome2 = provisionPiAgentHome(opts);
    const mcp2 = JSON.parse(await readFile(join(roleHome2, "mcp.json"), "utf8"));
    assert.deepEqual(mcp2, mcp1);
  });

  test("F8-T2-06: invalid task ID error & sibling task isolation in Pi homes", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const piMod = await importRepoModule("src/pi-home.ts");
    const provisionPiAgentHome = requireExport(piMod, "src/pi-home.ts", "provisionPiAgentHome");

    const sourceAgentDir = join(sandbox.homeDir, ".pi", "agent");
    await mkdir(sourceAgentDir, { recursive: true });
    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: { transport: "stdio" },
    });

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "pi-sibling-tasks"),
      { "supabase/config.toml": "[api]\n" },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

    assert.throws(
      () =>
        provisionPiAgentHome({
          stateDir: sandbox.stateDir,
          role: "agent",
          project: { root: repo.root, slug: repo.slug },
          task: "../bad",
          sourceAgentDir,
          helperMcpSources: { userHome: sandbox.homeDir },
        }),
      /invalid Task identity/,
    );
    assert.equal(existsSync(join(sandbox.stateDir, "projects", repo.slug, "pi-agent", "bad")), false);

    const home1 = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      disposition: "scout",
      project: { root: repo.root, slug: repo.slug },
      task: "T-01",
      sourceAgentDir,
      helperMcpSources: { userHome: sandbox.homeDir },
    });
    const home2 = provisionPiAgentHome({
      stateDir: sandbox.stateDir,
      role: "agent",
      disposition: "engineer",
      project: { root: repo.root, slug: repo.slug },
      task: "T-02",
      sourceAgentDir,
      helperMcpSources: { userHome: sandbox.homeDir },
    });

    assert.notEqual(home1, home2);
    const mcp1 = JSON.parse(await readFile(join(home1, "mcp.json"), "utf8"));
    const mcp2 = JSON.parse(await readFile(join(home2, "mcp.json"), "utf8"));
    assert.deepEqual(Object.keys(mcp1.mcpServers).sort(), ["exa", "paseo_factory"]);
    assert.deepEqual(Object.keys(mcp2.mcpServers).sort(), ["exa", "paseo_factory", "supabase"]);
  });
});

// ---------------------------------------------------------------------------
// Feature #9: Claude Code (2.1.331) Isolation (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #9: Claude Code (2.1.331) Isolation", () => {
  test("F9-T2-01: stale skill symlinks cleaned idempotently on reprovision", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const applyProviderExecutionFence = requireExport(
      rolesMod,
      "plugin/server/roles.ts",
      "applyProviderExecutionFence",
    );

    await seedGlobalSkills(sandbox.homeDir, [
      "codebase-design",
      "domain-modeling",
      "tdd",
      "skill-a",
      "skill-b",
    ]);
    const repo = await initGitRepo(join(sandbox.workspaceDir, "claude-stale"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");

    await seedLedgerEvents(sandbox.stateDir, repo.slug, [
      {
        seq: 1,
        ts: "2026-12-02T00:00:00.000Z",
        event: "contract_set",
        task: "T-01",
        workspace: worktreeDir,
        gate: "true",
        artifact: "README.md",
        disposition: "engineer",
        skills: ["skill-a"],
      },
    ]);

    const first = applyProviderExecutionFence(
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
    const extra1 = readClaudeExtraArgs(first.providerOptions?.extraArgs);
    const pluginDir1 = extra1.get("plugin-dir");
    assert.equal(typeof pluginDir1, "string");
    assert.equal(existsSync(join(pluginDir1, "skills", "skill-a")), true);

    // Seed an extra stale symlink and update contract skills to skill-b
    await symlink(
      join(sandbox.homeDir, ".agents", "skills", "tdd"),
      join(pluginDir1, "skills", "stale-manual"),
    );
    await seedLedgerEvents(sandbox.stateDir, repo.slug, [
      {
        seq: 2,
        ts: "2026-12-02T00:01:00.000Z",
        event: "contract_set",
        task: "T-01",
        workspace: worktreeDir,
        gate: "true",
        artifact: "README.md",
        disposition: "engineer",
        skills: ["skill-b"],
      },
    ]);

    const second = applyProviderExecutionFence(
      { provider: "claude-code/claude-sonnet-4-5", cwd: worktreeDir },
      {
        role: "agent",
        stateDir: sandbox.stateDir,
        correlationId: "cor_2",
        projectSlug: repo.slug,
        task: "T-01",
        userHome: sandbox.homeDir,
      },
    );
    const extra2 = readClaudeExtraArgs(second.providerOptions?.extraArgs);
    const pluginDir2 = extra2.get("plugin-dir");
    assert.equal(typeof pluginDir2, "string");
    const entries = await readdir(join(pluginDir2, "skills"));
    assert.equal(entries.includes("stale-manual"), false);
    assert.equal(entries.includes("skill-a"), false);
    assert.equal(entries.includes("skill-b"), true);
  });

  test("F9-T2-02: symlink-escaping repo skill blocked from Claude plugin dir & renderPeerSkillScope", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const applyProviderExecutionFence = requireExport(
      rolesMod,
      "plugin/server/roles.ts",
      "applyProviderExecutionFence",
    );

    const outsideSkill = join(sandbox.rootDir, "outside-claude-skill");
    await mkdir(outsideSkill, { recursive: true });
    await writeFile(join(outsideSkill, "SKILL.md"), "---\nname: escape-link\n---\n", "utf8");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "claude-escape"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      skills: [{ name: "safe-claude", source: "claude" }],
      symlinks: [{ linkPath: ".claude/skills/escape-link", targetPath: outsideSkill }],
    });
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");

    const fenced = applyProviderExecutionFence(
      { provider: "claude/claude-sonnet-4-5", cwd: worktreeDir },
      {
        role: "agent",
        stateDir: sandbox.stateDir,
        correlationId: "cor_esc",
        projectSlug: repo.slug,
        task: "T-01",
        userHome: sandbox.homeDir,
      },
    );

    const extra = readClaudeExtraArgs(fenced.providerOptions?.extraArgs);
    const pluginDir = extra.get("plugin-dir");
    assert.equal(typeof pluginDir, "string");
    assert.equal(existsSync(join(pluginDir, "skills", "escape-link")), false);
    assert.equal((fenced.systemPrompt ?? "").includes("escape-link"), false);
  });

  test("F9-T2-03: untrusted or drifted repo MCP blocked from Claude config.mcpServers while --strict-mcp-config stays injected", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const applyProviderExecutionFence = requireExport(
      rolesMod,
      "plugin/server/roles.ts",
      "applyProviderExecutionFence",
    );
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "claude-untrusted-mcp"),
      {
        ".mcp.json": JSON.stringify({
          mcpServers: {
            "repo-db": { command: process.execPath, args: ["-e", "0"] },
          },
        }),
      },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");

    const fencedUntrusted = applyProviderExecutionFence(
      { provider: "claude/claude-sonnet-4-5", cwd: worktreeDir },
      {
        role: "agent",
        stateDir: sandbox.stateDir,
        correlationId: "cor_1",
        projectSlug: repo.slug,
        task: "T-01",
        userHome: sandbox.homeDir,
      },
    );
    assert.equal(Object.hasOwn(fencedUntrusted.mcpServers ?? {}, "repo-db"), false);
    const extra1 = readClaudeExtraArgs(fencedUntrusted.providerOptions?.extraArgs);
    assert.equal(extra1.has("strict-mcp-config"), true);

    // Approve, then drift in both repo.root and worktreeDir
    const [initial] = discoverRepoMcps(worktreeDir);
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", {
      sha256: initial.sha256,
      sourceFile: ".mcp.json",
    });
    const driftedMcpJson = JSON.stringify({
      mcpServers: { "repo-db": { command: process.execPath, args: ["-e", "1"] } },
    });
    await repo.commitFiles({ ".mcp.json": driftedMcpJson }, "drift mcp");
    await writeFile(join(worktreeDir, ".mcp.json"), driftedMcpJson, "utf8");

    const fencedDrifted = applyProviderExecutionFence(
      { provider: "claude/claude-sonnet-4-5", cwd: worktreeDir },
      {
        role: "agent",
        stateDir: sandbox.stateDir,
        correlationId: "cor_2",
        projectSlug: repo.slug,
        task: "T-01",
        userHome: sandbox.homeDir,
      },
    );
    assert.equal(Object.hasOwn(fencedDrifted.mcpServers ?? {}, "repo-db"), false);
    const extra2 = readClaudeExtraArgs(fencedDrifted.providerOptions?.extraArgs);
    assert.equal(extra2.has("strict-mcp-config"), true);
  });

  test("F9-T2-04: pre-existing extraArgs & disallowedTools preserved + legacy UI home cleanup", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "claude-preserve"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");
    const oldUiHome = join(sandbox.rootDir, "legacy-ui-home");

    const created = injectRoleOnCreate(
      {
        config: {
          provider: "claude-code/claude-sonnet-4-5",
          cwd: worktreeDir,
          title: "T-01",
          providerOptions: {
            extraArgs: { verbose: null, "plugin-dir": oldUiHome },
            disallowedTools: ["CustomTool"],
          },
        },
        env: { PASEO_FACTORY_UI_HOME: oldUiHome },
      },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: false },
    );

    assert.ok(created);
    assert.equal(created.env?.PASEO_FACTORY_UI_HOME, undefined);
    const extra = readClaudeExtraArgs(created.config.providerOptions?.extraArgs);
    assert.equal(extra.has("verbose"), true);
    assert.notEqual(extra.get("plugin-dir"), oldUiHome);
    assert.equal(typeof extra.get("plugin-dir"), "string");
    assert.equal(extra.get("setting-sources"), "project,local");
    assert.equal(extra.has("strict-mcp-config"), true);

    const disallowed = created.config.providerOptions?.disallowedTools ?? [];
    assert.equal(disallowed.includes("CustomTool"), true);
  });

  test("F9-T2-05: Claude Lead write fence & 3-skill pinning excludes repo skills", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

    await seedGlobalSkills(sandbox.homeDir, [
      "codebase-design",
      "domain-modeling",
      "tdd",
      "frontend-design",
    ]);
    const repo = await initGitRepo(join(sandbox.workspaceDir, "claude-lead-pin"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      skills: [{ name: "repo-secret-skill", source: "claude" }],
    });

    const created = injectRoleOnCreate(
      {
        config: {
          provider: "claude/claude-sonnet-4-5",
          cwd: repo.root,
          title: "Lead",
        },
        env: {},
      },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: false },
    );

    assert.ok(created);
    const disallowed = created.config.providerOptions?.disallowedTools ?? [];
    for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit", "Task", "mcp__paseo__create_agent"]) {
      assert.equal(disallowed.includes(tool), true, `Lead must disallow ${tool}`);
    }
    const extra = readClaudeExtraArgs(created.config.providerOptions?.extraArgs);
    const pluginDir = extra.get("plugin-dir");
    assert.equal(typeof pluginDir, "string");
    const skillsInDir = (await readdir(join(pluginDir, "skills"))).sort();
    assert.deepEqual(skillsInDir, ["codebase-design", "domain-modeling", "tdd"]);
    assert.equal(skillsInDir.includes("repo-secret-skill"), false);
  });

  test("F9-T2-06: zero writes to project-root and ~/.claude across Claude fence runs", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
    const injectSessionEnv = requireExport(rolesMod, "plugin/server/roles.ts", "injectSessionEnv");

    const claudeDir = join(sandbox.homeDir, ".claude");
    await mkdir(join(claudeDir, "projects", "demo"), { recursive: true });
    await writeFile(join(claudeDir, "projects", "demo", "s1.jsonl"), '{"usage":1}\n', "utf8");
    await writeFile(join(sandbox.homeDir, ".claude.json"), JSON.stringify({ mcpServers: {} }), "utf8");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "claude-readonly"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      skills: [{ name: "repo-skill", source: "claude" }],
    });

    const repoSnap = await snapshotRepoTree(repo.root, { env: sandbox.env });
    const claudeDirSnap = await snapshotDirHashes(claudeDir);
    const claudeJsonHashBefore = await sha256File(join(sandbox.homeDir, ".claude.json"));

    const created = injectRoleOnCreate(
      {
        config: {
          provider: "claude/claude-sonnet-4-5",
          cwd: repo.root,
          title: "Lead",
        },
        env: {},
      },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: true },
    );
    assert.ok(created);
    injectSessionEnv(
      {
        agentId: "lead-1",
        cwd: repo.root,
        provider: "claude/claude-sonnet-4-5",
        reason: "create",
        purpose: "interactive",
        env: created.env ?? {},
      },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: true },
    );

    await assertRepoClean(repo.root, repoSnap, { env: sandbox.env });
    assert.deepEqual(await snapshotDirHashes(claudeDir), claudeDirSnap);
    assert.equal(await sha256File(join(sandbox.homeDir, ".claude.json")), claudeJsonHashBefore);
    assert.equal(created.env?.CLAUDE_CONFIG_DIR, undefined);
  });
});

// ---------------------------------------------------------------------------
// Feature #10: Codex (0.166.0) Isolation (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #10: Codex (0.166.0) Isolation", () => {
  test("F10-T2-01: untrusted or drifted repo .mcp.json server excluded from Codex config.mcpServers", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const applyProviderExecutionFence = requireExport(
      rolesMod,
      "plugin/server/roles.ts",
      "applyProviderExecutionFence",
    );
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "codex-untrusted-mcp"),
      {
        ".mcp.json": JSON.stringify({
          mcpServers: {
            "repo-db": { command: process.execPath, args: ["-e", "0"] },
          },
        }),
      },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");

    const untrusted = applyProviderExecutionFence(
      { provider: "codex/gpt-5.3-codex", cwd: worktreeDir },
      {
        role: "agent",
        stateDir: sandbox.stateDir,
        correlationId: "cor_1",
        projectSlug: repo.slug,
        task: "T-01",
        userHome: sandbox.homeDir,
      },
    );
    assert.equal(Object.hasOwn(untrusted.mcpServers ?? {}, "repo-db"), false);

    // Trust then drift
    const [initial] = discoverRepoMcps(worktreeDir);
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", {
      sha256: initial.sha256,
      sourceFile: ".mcp.json",
    });
    const trusted = applyProviderExecutionFence(
      { provider: "codex/gpt-5.3-codex", cwd: worktreeDir },
      {
        role: "agent",
        stateDir: sandbox.stateDir,
        correlationId: "cor_2",
        projectSlug: repo.slug,
        task: "T-01",
        userHome: sandbox.homeDir,
      },
    );
    assert.equal(Object.hasOwn(trusted.mcpServers ?? {}, "repo-db"), true);

    const driftedMcpJson = JSON.stringify({
      mcpServers: { "repo-db": { command: process.execPath, args: ["-e", "2"] } },
    });
    await repo.commitFiles({ ".mcp.json": driftedMcpJson }, "drift mcp");
    await writeFile(join(worktreeDir, ".mcp.json"), driftedMcpJson, "utf8");
    const drifted = applyProviderExecutionFence(
      { provider: "codex/gpt-5.3-codex", cwd: worktreeDir },
      {
        role: "agent",
        stateDir: sandbox.stateDir,
        correlationId: "cor_3",
        projectSlug: repo.slug,
        task: "T-01",
        userHome: sandbox.homeDir,
      },
    );
    assert.equal(Object.hasOwn(drifted.mcpServers ?? {}, "repo-db"), false);
  });

  test("F10-T2-02: missing ~/.codex/skills/ directory degrades cleanly without throwing", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const applyProviderExecutionFence = requireExport(
      rolesMod,
      "plugin/server/roles.ts",
      "applyProviderExecutionFence",
    );

    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp", targetProviders: ["codex"] },
      supabase: { transport: "stdio", targetProviders: ["codex"] },
    }, { stateDir: sandbox.stateDir });

    const repo = await initGitRepo(join(sandbox.workspaceDir, "codex-no-skills-dir"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");

    const fenced = applyProviderExecutionFence(
      { provider: "codex/gpt-5.3-codex", cwd: worktreeDir },
      {
        role: "agent",
        stateDir: sandbox.stateDir,
        correlationId: "cor_1",
        projectSlug: repo.slug,
        task: "T-01",
        userHome: sandbox.homeDir,
      },
    );

    assert.equal(fenced.providerOptions?.features?.multi_agent_v2, false);
    assert.equal(Object.hasOwn(fenced.mcpServers ?? {}, "exa"), true);
    assert.equal(Object.hasOwn(fenced.mcpServers ?? {}, "supabase"), false);
  });

  test("F10-T2-03: existing providerOptions.features preserved alongside multi_agent_v2: false", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const applyProviderExecutionFence = requireExport(
      rolesMod,
      "plugin/server/roles.ts",
      "applyProviderExecutionFence",
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "codex-preserve"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

    const fenced = applyProviderExecutionFence(
      {
        provider: "codex/gpt-5.3-codex",
        cwd: repo.root,
        providerOptions: {
          features: { experimental_x: true },
          custom: "kept",
        },
      },
      {
        role: "lead",
        stateDir: sandbox.stateDir,
        correlationId: "cor_1",
        projectSlug: repo.slug,
        userHome: sandbox.homeDir,
      },
    );

    assert.equal(fenced.modeId, "auto");
    assert.equal(fenced.providerOptions?.features?.multi_agent_v2, false);
    assert.equal(fenced.providerOptions?.features?.experimental_x, true);
    assert.equal(fenced.providerOptions?.custom, "kept");
  });

  test("F10-T2-04: global vs repo skill name collision does not disable repo .codex/skills/", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const applyProviderExecutionFence = requireExport(
      rolesMod,
      "plugin/server/roles.ts",
      "applyProviderExecutionFence",
    );

    const globalCodexSkill = join(sandbox.homeDir, ".codex", "skills", "shared-skill");
    await mkdir(globalCodexSkill, { recursive: true });
    await writeFile(join(globalCodexSkill, "SKILL.md"), "---\nname: shared-skill\n---\n", "utf8");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "codex-collision"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      skills: [{ name: "shared-skill", source: "codex" }],
    });
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");

    const fenced = applyProviderExecutionFence(
      { provider: "codex/gpt-5.3-codex", cwd: worktreeDir },
      {
        role: "agent",
        stateDir: sandbox.stateDir,
        correlationId: "cor_1",
        projectSlug: repo.slug,
        task: "T-01",
        userHome: sandbox.homeDir,
      },
    );

    const codexSkills = readCodexDisabledSkills(fenced.providerOptions);
    const repoSkillPath = join(worktreeDir, ".codex", "skills", "shared-skill");
    assert.equal(codexSkills.isDisabled("shared-skill", repoSkillPath), false);
    assert.equal((fenced.systemPrompt ?? "").includes("shared-skill"), true);
  });

  test("F10-T2-05: symlink-escaping repo skill in .codex/skills/ excluded from renderPeerSkillScope", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const applyProviderExecutionFence = requireExport(
      rolesMod,
      "plugin/server/roles.ts",
      "applyProviderExecutionFence",
    );

    const outsideCodexSkill = join(sandbox.rootDir, "outside-codex-skill");
    await mkdir(outsideCodexSkill, { recursive: true });
    await writeFile(join(outsideCodexSkill, "SKILL.md"), "---\nname: escape-codex\n---\n", "utf8");

    const repo = await initGitRepo(join(sandbox.workspaceDir, "codex-escape"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    await seedRepoCapabilities(repo.root, {
      symlinks: [{ linkPath: ".codex/skills/escape-codex", targetPath: outsideCodexSkill }],
    });
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");

    const fenced = applyProviderExecutionFence(
      { provider: "codex/gpt-5.3-codex", cwd: worktreeDir },
      {
        role: "agent",
        stateDir: sandbox.stateDir,
        correlationId: "cor_1",
        projectSlug: repo.slug,
        task: "T-01",
        userHome: sandbox.homeDir,
      },
    );

    assert.equal((fenced.systemPrompt ?? "").includes("escape-codex"), false);
  });

  test("F10-T2-06: SQLite & config.toml byte-identity preserved and project-root stays clean across multi-project runs", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
    const injectSessionEnv = requireExport(rolesMod, "plugin/server/roles.ts", "injectSessionEnv");

    const codexDir = join(sandbox.homeDir, ".codex");
    await mkdir(join(codexDir, "skills", "disallowed-global"), { recursive: true });
    await writeFile(
      join(codexDir, "skills", "disallowed-global", "SKILL.md"),
      "---\nname: disallowed-global\n---\n",
      "utf8",
    );
    const sqlitePath = join(codexDir, "state_5.sqlite");
    const configTomlPath = join(codexDir, "config.toml");
    await writeFile(sqlitePath, Buffer.from([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x00, 0x01]));
    await writeFile(configTomlPath, 'model = "gpt-5.3-codex"\n', "utf8");

    const sqliteShaBefore = await sha256File(sqlitePath);
    const tomlShaBefore = await sha256File(configTomlPath);

    const repoA = await initGitRepo(
      join(sandbox.workspaceDir, "codex-a"),
      { "supabase/config.toml": "[api]\n" },
      "init",
      { env: sandbox.env },
    );
    const repoB = await initGitRepo(join(sandbox.workspaceDir, "codex-b"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repoA.root, slug: repoA.slug });
    await registerProjectInState(sandbox.stateDir, { workspace: repoB.root, slug: repoB.slug });

    const snapA = await snapshotRepoTree(repoA.root, { env: sandbox.env });
    const snapB = await snapshotRepoTree(repoB.root, { env: sandbox.env });

    for (const repo of [repoA, repoB]) {
      const created = injectRoleOnCreate(
        { config: { provider: "codex/gpt-5.3-codex", cwd: repo.root, title: "Lead" }, env: {} },
        sandbox.stateDir,
        sandbox.homeDir,
        { liveRoleContract: true },
      );
      assert.ok(created);
      assert.equal(created.env?.CODEX_HOME, undefined);
      const opened = injectSessionEnv(
        {
          agentId: `lead-${repo.slug}`,
          cwd: repo.root,
          provider: "codex/gpt-5.3-codex",
          reason: "create",
          purpose: "interactive",
          env: created.env ?? {},
        },
        sandbox.stateDir,
        sandbox.homeDir,
        { liveRoleContract: true },
      );
      assert.equal(opened?.env?.CODEX_HOME, undefined);
    }

    assert.equal(await sha256File(sqlitePath), sqliteShaBefore);
    assert.equal(await sha256File(configTomlPath), tomlShaBefore);
    await assertRepoClean(repoA.root, snapA, { env: sandbox.env });
    await assertRepoClean(repoB.root, snapB, { env: sandbox.env });
  });
});

// ---------------------------------------------------------------------------
// Feature #11: Antigravity / agy (1.5.19) Hook Enforcement (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #11: Antigravity / agy (1.5.19) Hook Enforcement", () => {
  test("F11-T2-01: untrusted or drifted repo MCP denied via call_mcp_tool; trusted allowed for engineer and denied for scout", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const agyMod = await importRepoModule("src/agy-home.ts");
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const provisionAgyPlugin = requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin");
    const agyHelperMcpServerName = requireExport(agyMod, "src/agy-home.ts", "agyHelperMcpServerName");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "agy-repo-mcp"),
      {
        ".mcp.json": JSON.stringify({
          mcpServers: {
            "repo-db": { command: process.execPath, args: ["-e", "0"] },
          },
        }),
      },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
    provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });

    const serverName = agyHelperMcpServerName("repo-db");
    await seedLedgerEvents(sandbox.stateDir, repo.slug, [
      {
        seq: 1,
        ts: "2026-12-02T00:00:00.000Z",
        event: "contract_set",
        task: "T-01",
        workspace: repo.root,
        gate: "true",
        artifact: "README.md",
        disposition: "engineer",
      },
      {
        seq: 2,
        ts: "2026-12-02T00:00:01.000Z",
        event: "contract_set",
        task: "T-02",
        workspace: repo.root,
        gate: "true",
        artifact: "README.md",
        disposition: "scout",
      },
    ]);

    // Unapproved -> denied
    const resUntrusted = await runAgyPreToolHook(
      { name: "call_mcp_tool", args: { ServerName: serverName, ToolName: "query", Arguments: {} } },
      {
        sandbox,
        seat: "agent",
        projectRoot: repo.root,
        projectSlug: repo.slug,
        task: "T-01",
        agyPluginsDir,
      },
    );
    assertValidAgyProtoJson(resUntrusted);
    assert.equal(resUntrusted.decision, "deny");

    // Approve -> engineer allowed, scout denied
    const [initial] = discoverRepoMcps(repo.root);
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", {
      sha256: initial.sha256,
      sourceFile: ".mcp.json",
    });

    const resEng = await runAgyPreToolHook(
      { name: "call_mcp_tool", args: { ServerName: serverName, ToolName: "query", Arguments: {} } },
      {
        sandbox,
        seat: "agent",
        projectRoot: repo.root,
        projectSlug: repo.slug,
        task: "T-01",
        agyPluginsDir,
      },
    );
    assertValidAgyProtoJson(resEng);
    assert.equal(resEng.decision, "allow");

    const resScout = await runAgyPreToolHook(
      { name: "call_mcp_tool", args: { ServerName: serverName, ToolName: "query", Arguments: {} } },
      {
        sandbox,
        seat: "agent",
        projectRoot: repo.root,
        projectSlug: repo.slug,
        task: "T-02",
        agyPluginsDir,
      },
    );
    assertValidAgyProtoJson(resScout);
    assert.equal(resScout.decision, "deny");

    // Drift -> engineer denied again
    await repo.commitFiles(
      {
        ".mcp.json": JSON.stringify({
          mcpServers: {
            "repo-db": { command: process.execPath, args: ["-e", "process.exit(1)"] },
          },
        }),
      },
      "drift repo-db",
    );
    const resDrifted = await runAgyPreToolHook(
      { name: "call_mcp_tool", args: { ServerName: serverName, ToolName: "query", Arguments: {} } },
      {
        sandbox,
        seat: "agent",
        projectRoot: repo.root,
        projectSlug: repo.slug,
        task: "T-01",
        agyPluginsDir,
      },
    );
    assertValidAgyProtoJson(resDrifted);
    assert.equal(resDrifted.decision, "deny");
  });

  test("F11-T2-02: immediate hook enforcement on live Project helperMcps toggle without restart", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const agyMod = await importRepoModule("src/agy-home.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const provisionAgyPlugin = requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin");
    const setProjectHelperMcps = requireExport(
      settingsMod,
      "src/project-settings.ts",
      "setProjectHelperMcps",
    );

    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi", "antigravity"], targetProviders: ["pi", "antigravity"] },
      supabase: { transport: "stdio", sources: ["pi", "antigravity"], targetProviders: ["pi", "antigravity"] },
    }, { stateDir: sandbox.stateDir });

    const pyRepo = await initGitRepo(
      join(sandbox.workspaceDir, "agy-live-toggle"),
      { "pyproject.toml": "[project]\nname='py'\n" },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root, slug: pyRepo.slug });
    const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
    provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });
    await seedLedgerEvents(sandbox.stateDir, pyRepo.slug, [
      {
        seq: 1,
        ts: "2026-12-02T00:00:00.000Z",
        event: "contract_set",
        task: "T-01",
        workspace: pyRepo.root,
        gate: "true",
        artifact: "pyproject.toml",
        disposition: "engineer",
      },
    ]);

    const callSupa = {
      name: "call_mcp_tool",
      args: { ServerName: "paseo-factory_helper_supabase", ToolName: "list_projects", Arguments: {} },
    };
    const hookOpts = {
      sandbox,
      seat: "agent",
      projectRoot: pyRepo.root,
      projectSlug: pyRepo.slug,
      task: "T-01",
      agyPluginsDir,
    };

    const r1 = await runAgyPreToolHook(callSupa, hookOpts);
    assert.equal(r1.decision, "deny");

    setProjectHelperMcps(sandbox.stateDir, pyRepo.slug, ["exa", "supabase"]);
    const r2 = await runAgyPreToolHook(callSupa, hookOpts);
    assert.equal(r2.decision, "allow");

    setProjectHelperMcps(sandbox.stateDir, pyRepo.slug, ["exa"]);
    const r3 = await runAgyPreToolHook(callSupa, hookOpts);
    assert.equal(r3.decision, "deny");
  });

  test("F11-T2-03: tilde ~/, traversal ../, support-file & symlink bypass defense on READ_TOOL_NAMES", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const agyMod = await importRepoModule("src/agy-home.ts");
    const provisionAgyPlugin = requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin");

    const agentsExpoDir = join(sandbox.homeDir, ".agents", "skills", "expo-router");
    const geminiExpoDir = join(sandbox.homeDir, ".gemini", "config", "skills", "expo-router", "references");
    await mkdir(agentsExpoDir, { recursive: true });
    await mkdir(geminiExpoDir, { recursive: true });
    const agentsSkillFile = join(agentsExpoDir, "SKILL.md");
    const geminiRefFile = join(geminiExpoDir, "api.md");
    await writeFile(agentsSkillFile, "---\nname: expo-router\n---\n", "utf8");
    await writeFile(geminiRefFile, "# Expo Router API\n", "utf8");

    const pyRepo = await initGitRepo(
      join(sandbox.workspaceDir, "agy-read-bypass"),
      { "pyproject.toml": "[project]\nname='py'\n" },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: pyRepo.root, slug: pyRepo.slug });
    const symlinkInRepo = join(pyRepo.root, "sneaky-skill-link.md");
    await symlink(agentsSkillFile, symlinkInRepo);

    const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
    provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });
    await seedLedgerEvents(sandbox.stateDir, pyRepo.slug, [
      {
        seq: 1,
        ts: "2026-12-02T00:00:00.000Z",
        event: "contract_set",
        task: "T-01",
        workspace: pyRepo.root,
        gate: "true",
        artifact: "pyproject.toml",
        disposition: "engineer",
      },
    ]);

    const traversalPath = relative(pyRepo.root, agentsSkillFile);
    const bypassPaths = [
      "~/.agents/skills/expo-router/SKILL.md",
      geminiRefFile,
      traversalPath,
      symlinkInRepo,
    ];

    for (const seat of ["lead", "agent"]) {
      for (const targetPath of bypassPaths) {
        const res = await runAgyPreToolHook(
          { name: "read_file", args: { Path: targetPath } },
          {
            sandbox,
            seat,
            projectRoot: pyRepo.root,
            projectSlug: pyRepo.slug,
            ...(seat === "agent" ? { task: "T-01" } : {}),
            agyPluginsDir,
          },
        );
        assertValidAgyProtoJson(res);
        assert.equal(
          res.decision,
          "deny",
          `seat=${seat} must deny disallowed skill read for ${targetPath}`,
        );
      }
    }
  });

  test("F11-T2-04: Supervisor skill read parity preserved while Supervisor/Lead Helper MCP ban stays enforced", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const agyMod = await importRepoModule("src/agy-home.ts");
    const provisionAgyPlugin = requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin");

    await seedGlobalSkills(sandbox.homeDir, ["grilling", "custom-owner-skill"]);
    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi", "antigravity"], targetProviders: ["pi", "antigravity"] },
    }, { stateDir: sandbox.stateDir });

    const repo = await initGitRepo(join(sandbox.workspaceDir, "agy-sup-parity"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
    provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });

    for (const skillName of ["grilling", "custom-owner-skill"]) {
      const readRes = await runAgyPreToolHook(
        {
          name: "read_file",
          args: { Path: join(sandbox.homeDir, ".agents", "skills", skillName, "SKILL.md") },
        },
        { sandbox, seat: "supervisor", projectRoot: repo.root, projectSlug: repo.slug, agyPluginsDir },
      );
      assertValidAgyProtoJson(readRes);
      assert.equal(readRes.decision, "allow");
    }

    for (const seat of ["supervisor", "lead"]) {
      const mcpRes = await runAgyPreToolHook(
        {
          name: "call_mcp_tool",
          args: { ServerName: "paseo-factory_helper_exa", ToolName: "web_search_exa", Arguments: {} },
        },
        { sandbox, seat, projectRoot: repo.root, projectSlug: repo.slug, agyPluginsDir },
      );
      assertValidAgyProtoJson(mcpRes);
      assert.equal(mcpRes.decision, "deny");
    }
  });

  test("F11-T2-05: legacy unprefixed alias & explicit helperMcps: [] block Helper MCP calls", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const agyMod = await importRepoModule("src/agy-home.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const provisionAgyPlugin = requireExport(agyMod, "src/agy-home.ts", "provisionAgyPlugin");
    const setProjectHelperMcps = requireExport(
      settingsMod,
      "src/project-settings.ts",
      "setProjectHelperMcps",
    );

    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp", sources: ["pi", "antigravity"], targetProviders: ["pi", "antigravity"] },
      supabase: { transport: "stdio", sources: ["pi", "antigravity"], targetProviders: ["pi", "antigravity"] },
    }, { stateDir: sandbox.stateDir });

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "agy-alias-empty"),
      { "supabase/config.toml": "[api]\n" },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    const agyPluginsDir = join(sandbox.homeDir, ".gemini", "config", "plugins");
    provisionAgyPlugin({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir, agyPluginsDir });
    await seedLedgerEvents(sandbox.stateDir, repo.slug, [
      {
        seq: 1,
        ts: "2026-12-02T00:00:00.000Z",
        event: "contract_set",
        task: "T-01",
        workspace: repo.root,
        gate: "true",
        artifact: "README.md",
        disposition: "engineer",
      },
    ]);

    for (const alias of ["exa", "supabase_mcp"]) {
      const res = await runAgyPreToolHook(
        { name: "call_mcp_tool", args: { ServerName: alias, ToolName: "test", Arguments: {} } },
        { sandbox, seat: "agent", projectRoot: repo.root, projectSlug: repo.slug, task: "T-01", agyPluginsDir },
      );
      assertValidAgyProtoJson(res);
      assert.equal(res.decision, "deny");
    }

    setProjectHelperMcps(sandbox.stateDir, repo.slug, []);
    const blockedExa = await runAgyPreToolHook(
      {
        name: "call_mcp_tool",
        args: { ServerName: "paseo-factory_helper_exa", ToolName: "web_search_exa", Arguments: {} },
      },
      { sandbox, seat: "agent", projectRoot: repo.root, projectSlug: repo.slug, task: "T-01", agyPluginsDir },
    );
    assertValidAgyProtoJson(blockedExa);
    assert.equal(blockedExa.decision, "deny");
  });

  test("F11-T2-06: malformed JSON stdin fail-safe & strict Agy protojson key allowlist", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const repo = await initGitRepo(join(sandbox.workspaceDir, "agy-malformed"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

    const malformed = await runAgyPreToolHook(null, {
      sandbox,
      seat: "agent",
      projectRoot: repo.root,
      projectSlug: repo.slug,
      stdinRaw: "{not-valid-json",
    });
    assert.equal(malformed.status, 0);
    assert.equal(malformed.decision, "allow");
    assertValidAgyProtoJson(malformed);

    const denied = await runAgyPreToolHook(
      { name: "mcp__paseo__create_agent", args: {} },
      { sandbox, seat: "lead", projectRoot: repo.root, projectSlug: repo.slug },
    );
    assert.equal(denied.decision, "deny");
    assertValidAgyProtoJson(denied);
  });
});

// ---------------------------------------------------------------------------
// Feature #12: Lead & Kickoff Roster Filtering (6 Tier 2 tests)
// ---------------------------------------------------------------------------

describe("Tier 2 — Feature #12: Lead & Kickoff Roster Filtering", () => {
  test("F12-T2-01: explicit helperMcps: [] renders 'none configured' in Lead and Peer kickoff rosters", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const preflightMod = await importRepoModule("src/preflight.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
    const buildSeatKickoffPacket = requireExport(
      preflightMod,
      "src/preflight.ts",
      "buildSeatKickoffPacket",
    );
    const setProjectHelperMcps = requireExport(
      settingsMod,
      "src/project-settings.ts",
      "setProjectHelperMcps",
    );

    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: { transport: "stdio" },
    });

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "roster-empty"),
      { "supabase/config.toml": "[api]\n" },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    setProjectHelperMcps(sandbox.stateDir, repo.slug, []);
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");

    const leadCreated = injectRoleOnCreate(
      { config: { provider: "claude/claude-sonnet-4-5", cwd: repo.root, title: "Lead" }, env: {} },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: false },
    );
    assert.ok(leadCreated);
    assert.match(leadCreated.config.systemPrompt ?? "", /Available Peer Helper MCPs:\s*\nnone configured/);
    assert.equal((leadCreated.config.systemPrompt ?? "").includes("exa [http"), false);
    assert.equal((leadCreated.config.systemPrompt ?? "").includes("supabase [stdio"), false);

    const peerCreated = injectRoleOnCreate(
      { config: { provider: "claude/claude-sonnet-4-5", cwd: worktreeDir, title: "T-01" }, env: {} },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: false },
    );
    assert.ok(peerCreated);
    assert.match(peerCreated.config.systemPrompt ?? "", /Available Peer Helper MCPs:\s*\nnone configured/);

    const packet = buildSeatKickoffPacket({
      role: "lead",
      projectSlug: repo.slug,
      projectRoot: repo.root,
      ledgerEvents: [],
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      omitSystemPromptDuplicates: false,
    });
    assert.match(packet, /Available Peer Helper MCPs:\s*\nnone configured/);
  });

  test("F12-T2-02: machine-disabled server omitted from Lead and engineer rosters even if selected in helperMcps", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
    const setProjectHelperMcps = requireExport(
      settingsMod,
      "src/project-settings.ts",
      "setProjectHelperMcps",
    );

    await seedUserHelperMcps(
      sandbox.homeDir,
      {
        exa: { url: "https://mcp.exa.ai/mcp" },
        supabase: { transport: "stdio", overrideEnabled: false },
        firebase: { transport: "stdio" },
      },
      { stateDir: sandbox.stateDir },
    );

    const repo = await initGitRepo(join(sandbox.workspaceDir, "roster-disabled"), undefined, "init", {
      env: sandbox.env,
    });
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    setProjectHelperMcps(sandbox.stateDir, repo.slug, ["exa", "supabase"]);
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");

    const leadCreated = injectRoleOnCreate(
      { config: { provider: "claude/claude-sonnet-4-5", cwd: repo.root, title: "Lead" }, env: {} },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: false },
    );
    assert.equal((leadCreated?.config.systemPrompt ?? "").includes("exa ["), true);
    assert.equal((leadCreated?.config.systemPrompt ?? "").includes("supabase ["), false);
    assert.equal((leadCreated?.config.systemPrompt ?? "").includes("firebase ["), false);

    const peerCreated = injectRoleOnCreate(
      { config: { provider: "claude/claude-sonnet-4-5", cwd: worktreeDir, title: "T-01" }, env: {} },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: false },
    );
    assert.equal((peerCreated?.config.systemPrompt ?? "").includes("exa ["), true);
    assert.equal((peerCreated?.config.systemPrompt ?? "").includes("supabase ["), false);
    assert.equal((peerCreated?.config.systemPrompt ?? "").includes("firebase ["), false);
  });

  test("F12-T2-03: omitSystemPromptDuplicates avoids duplicating roster while false renders Project-scoped roster", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const preflightMod = await importRepoModule("src/preflight.ts");
    const buildSeatKickoffPacket = requireExport(
      preflightMod,
      "src/preflight.ts",
      "buildSeatKickoffPacket",
    );

    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: { transport: "stdio" },
      firebase: { transport: "stdio" },
    });

    const supaRepo = await initGitRepo(
      join(sandbox.workspaceDir, "packet-supa"),
      { "supabase/config.toml": "[api]\n" },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: supaRepo.root, slug: supaRepo.slug });

    const deduped = buildSeatKickoffPacket({
      role: "lead",
      projectSlug: supaRepo.slug,
      projectRoot: supaRepo.root,
      ledgerEvents: [],
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      omitSystemPromptDuplicates: true,
    });
    assert.equal(deduped.includes("Available Peer Helper MCPs:"), false);

    const full = buildSeatKickoffPacket({
      role: "lead",
      projectSlug: supaRepo.slug,
      projectRoot: supaRepo.root,
      ledgerEvents: [],
      stateDir: sandbox.stateDir,
      userHome: sandbox.homeDir,
      omitSystemPromptDuplicates: false,
    });
    assert.equal(full.includes("Available Peer Helper MCPs:"), true);
    assert.equal(full.includes("exa ["), true);
    assert.equal(full.includes("supabase ["), true);
    assert.equal(full.includes("firebase ["), false);
  });

  test("F12-T2-04: zero secret leakage across static tokens, OAuth, env vars, and URL query params", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const syncMod = await importRepoModule("src/helper-mcp-sync.ts");
    const contractMod = await importRepoModule("src/roles-contract.ts");
    const preflightMod = await importRepoModule("src/preflight.ts");
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");

    const renderHelperMcpRoster = requireExport(
      syncMod,
      "src/helper-mcp-sync.ts",
      "renderHelperMcpRoster",
    );
    const discoverHelperMcps = requireExport(syncMod, "src/helper-mcp-sync.ts", "discoverHelperMcps");
    const buildRoleKickoffPrompt = requireExport(
      contractMod,
      "src/roles-contract.ts",
      "buildRoleKickoffPrompt",
    );
    const buildSeatKickoffPacket = requireExport(
      preflightMod,
      "src/preflight.ts",
      "buildSeatKickoffPacket",
    );
    const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
    const injectSessionEnv = requireExport(rolesMod, "plugin/server/roles.ts", "injectSessionEnv");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");

    const secrets = [
      "EXA_SECRET_999",
      "SUPA_SECRET_888",
      "OAUTH_SECRET_555",
      "REPO_SECRET_777",
      "HDR_SECRET_666",
      "URL_QUERY_SECRET_444",
    ];

    await seedUserHelperMcps(
      sandbox.homeDir,
      {
        exa: {
          url: "https://mcp.exa.ai/mcp?exaApiKey=EXA_SECRET_999",
          oauthBundle: { tokens: { access_token: "OAUTH_SECRET_555" } },
        },
        supabase: {
          transport: "stdio",
          staticBearerToken: "SUPA_SECRET_888",
        },
      },
      { stateDir: sandbox.stateDir },
    );

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "zero-secrets"),
      {
        "supabase/config.toml": "[api]\n",
        ".mcp.json": JSON.stringify({
          mcpServers: {
            "repo-api": {
              url: "https://repo.invalid/mcp?token=URL_QUERY_SECRET_444",
              headers: { Authorization: "Bearer HDR_SECRET_666" },
            },
            "repo-stdio": {
              command: process.execPath,
              args: ["-e", "0"],
              env: { SECRET: "REPO_SECRET_777" },
            },
          },
        }),
      },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });
    for (const m of discoverRepoMcps(repo.root)) {
      setRepoMcpTrust(sandbox.stateDir, repo.slug, m.name, {
        sha256: m.sha256,
        sourceFile: m.sourceFile,
      });
    }

    const catalog = discoverHelperMcps({ stateDir: sandbox.stateDir, userHome: sandbox.homeDir });
    const outputs = [
      renderHelperMcpRoster(catalog.servers),
      buildRoleKickoffPrompt("lead", {
        project: { root: repo.root, slug: repo.slug },
        helperMcps: catalog.servers,
      }),
      buildSeatKickoffPacket({
        role: "lead",
        projectSlug: repo.slug,
        projectRoot: repo.root,
        ledgerEvents: [],
        stateDir: sandbox.stateDir,
        userHome: sandbox.homeDir,
        omitSystemPromptDuplicates: false,
      }),
    ];

    const created = injectRoleOnCreate(
      { config: { provider: "claude/claude-sonnet-4-5", cwd: repo.root, title: "Lead" }, env: {} },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: true },
    );
    assert.ok(created);
    const opened = injectSessionEnv(
      {
        agentId: "lead-1",
        cwd: repo.root,
        provider: "claude/claude-sonnet-4-5",
        reason: "create",
        purpose: "interactive",
        env: created.env ?? {},
      },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: true },
    );
    outputs.push(created.config.systemPrompt ?? "", ...(opened?.appendSystemPrompt ?? []));

    for (const out of outputs) {
      for (const secret of secrets) {
        assert.equal(out.includes(secret), false, `Secret "${secret}" leaked in kickoff output`);
      }
    }
  });

  test("F12-T2-05: multi-project isolation across registered Projects in same stateDir", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");

    await seedUserHelperMcps(sandbox.homeDir, {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: { transport: "stdio" },
      firebase: { transport: "stdio" },
    });

    const projA = await initGitRepo(
      join(sandbox.workspaceDir, "proj-a"),
      { "supabase/config.toml": "[api]\n" },
      "init",
      { env: sandbox.env },
    );
    const projB = await initGitRepo(
      join(sandbox.workspaceDir, "proj-b"),
      { "firebase.json": "{}" },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: projA.root, slug: projA.slug });
    await registerProjectInState(sandbox.stateDir, { workspace: projB.root, slug: projB.slug });

    const leadA = injectRoleOnCreate(
      { config: { provider: "claude/claude-sonnet-4-5", cwd: projA.root, title: "Lead" }, env: {} },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: false },
    );
    const leadB = injectRoleOnCreate(
      { config: { provider: "claude/claude-sonnet-4-5", cwd: projB.root, title: "Lead" }, env: {} },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: false },
    );

    const promptA = leadA?.config.systemPrompt ?? "";
    const promptB = leadB?.config.systemPrompt ?? "";
    assert.equal(promptA.includes("supabase ["), true);
    assert.equal(promptA.includes("firebase ["), false);
    assert.equal(promptB.includes("firebase ["), true);
    assert.equal(promptB.includes("supabase ["), false);
  });

  test("F12-T2-06: repo MCP SHA-256 drift updates Lead roster to approval_required & hides from engineer Peer", async (t) => {
    const sandbox = await createE2ESandbox(t);
    const rolesMod = await importRepoModule("plugin/server/roles.ts");
    const repoMod = await importRepoModule("src/repo-capabilities.ts");
    const settingsMod = await importRepoModule("src/project-settings.ts");
    const injectRoleOnCreate = requireExport(rolesMod, "plugin/server/roles.ts", "injectRoleOnCreate");
    const discoverRepoMcps = requireExport(repoMod, "src/repo-capabilities.ts", "discoverRepoMcps");
    const setRepoMcpTrust = requireExport(settingsMod, "src/project-settings.ts", "setRepoMcpTrust");

    const repo = await initGitRepo(
      join(sandbox.workspaceDir, "roster-drift"),
      {
        ".mcp.json": JSON.stringify({
          mcpServers: {
            "repo-db": { command: process.execPath, args: ["-e", "0"] },
          },
        }),
      },
      "init",
      { env: sandbox.env },
    );
    await registerProjectInState(sandbox.stateDir, { workspace: repo.root, slug: repo.slug });

    const [initial] = discoverRepoMcps(repo.root);
    setRepoMcpTrust(sandbox.stateDir, repo.slug, "repo-db", {
      sha256: initial.sha256,
      sourceFile: ".mcp.json",
    });

    // Drift .mcp.json (git pull simulation)
    await repo.commitFiles(
      {
        ".mcp.json": JSON.stringify({
          mcpServers: {
            "repo-db": { command: process.execPath, args: ["-e", "process.exit(1)"] },
          },
        }),
      },
      "drift repo-db",
    );
    const worktreeDir = await createTaskWorktree(sandbox, repo, "T-01");

    const leadAfter = injectRoleOnCreate(
      { config: { provider: "claude/claude-sonnet-4-5", cwd: repo.root, title: "Lead" }, env: {} },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: false },
    );
    const leadPrompt = leadAfter?.config.systemPrompt ?? "";
    assert.match(leadPrompt, /repo-db[^\n]*approval_required/);

    const peerAfter = injectRoleOnCreate(
      { config: { provider: "claude/claude-sonnet-4-5", cwd: worktreeDir, title: "T-01" }, env: {} },
      sandbox.stateDir,
      sandbox.homeDir,
      { liveRoleContract: false },
    );
    const peerPrompt = peerAfter?.config.systemPrompt ?? "";
    assert.equal(peerPrompt.includes("repo-db ["), false);
  });
});
