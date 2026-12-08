import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateAgyCallMcpTool, evaluateAgySkillRead, parseAgyToolInput } from "../src/agy-capability-policy.ts";
import { agyHelperMcpServerName } from "../src/agy-home.ts";
import { resetProjectHelperMcps, setProjectHelperMcps, setRepoMcpTrust } from "../src/project-settings.ts";
import { writeProjectRegistration, resolveProject } from "../src/project.ts";
import { discoverRepoMcps } from "../src/repo-capabilities.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

function seedHelperCatalog(userHome: string, servers: Record<string, unknown>): void {
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(join(userHome, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: servers }));
}

function seedAgyConfig(agyPluginsDir: string, keys: string[]): void {
  const dir = join(agyPluginsDir, "paseo-factory");
  mkdirSync(dir, { recursive: true });
  const mcpServers: Record<string, unknown> = {
    paseo_factory: { command: process.execPath, args: ["bridge.mjs"] },
    helper_codemode: { command: process.execPath, args: ["helper-codemode.mjs"] },
  };
  for (const name of keys) {
    mcpServers[`helper_${name.replace(/[^A-Za-z0-9_-]/g, "_")}`] = { command: process.execPath, args: ["-e", "0"] };
  }
  writeFileSync(join(dir, "mcp_config.json"), JSON.stringify({ mcpServers }));
}

function seedSkill(root: string, relDir: string, content = "# skill\n"): string {
  const dir = join(root, relDir);
  mkdirSync(dir, { recursive: true });
  const md = join(dir, "SKILL.md");
  writeFileSync(md, content);
  return md;
}

test("evaluateAgyCallMcpTool enforces Project allowlist, Disposition, Repo MCP trust, aliases, and fail-closed defaults", (t) => {
  const dir = makeTempDir("agy-cap-mcp-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  seedHelperCatalog(userHome, {
    exa: { url: "https://mcp.exa.ai/mcp" },
    supabase: { command: process.execPath, args: ["-e", "0"] },
    "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai-key" } },
  });
  seedAgyConfig(agyPluginsDir, ["zai-vision"]);

  const pyRepo = join(dir, "py-repo");
  mkdirSync(pyRepo, { recursive: true });
  writeFileSync(join(pyRepo, "pyproject.toml"), "[project]\nname='py'\n");
  writeProjectRegistration(stateDir, "py-slug", { root: pyRepo });

  const supaRepo = join(dir, "supa-repo");
  mkdirSync(join(supaRepo, "supabase"), { recursive: true });
  writeFileSync(join(supaRepo, "supabase", "config.toml"), "project_id='s'\n");
  writeFileSync(
    join(supaRepo, ".mcp.json"),
    JSON.stringify({ mcpServers: { "db-migrate": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  writeProjectRegistration(stateDir, "supa-slug", { root: supaRepo });

  // Bridge & built-in non-Helper MCP allowed
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_paseo_factory" }).decision,
    "allow",
  );
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "github" }).decision,
    "allow",
  );

  // Supervisor & Lead denied on Code Mode gateway, Passthrough Helper, & Repo MCPs
  for (const seat of ["supervisor", "lead"] as const) {
    assert.equal(
      evaluateAgyCallMcpTool({ stateDir, seat, projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_codemode" }).decision,
      "deny",
    );
    assert.equal(
      evaluateAgyCallMcpTool({ stateDir, seat, projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_zai-vision" }).decision,
      "deny",
    );
    assert.equal(
      evaluateAgyCallMcpTool({ stateDir, seat, projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_exa" }).decision,
      "deny",
    );
    assert.equal(
      evaluateAgyCallMcpTool({ stateDir, seat, projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir }, { serverName: "db-migrate" }).decision,
      "deny",
    );
  }

  // Python repo engineer: passthrough zai-vision allowed, Code Mode gateway allowed (exa wrapped), raw wrapped & supabase denied
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_zai-vision" }).decision,
    "allow",
  );
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "allow",
  );
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_exa" }).decision,
    "deny",
  );
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_supabase" }).decision,
    "deny",
  );

  // Non-prefixed codemode aliases denied with redirect to paseo-factory_helper_codemode
  for (const codemodeAlias of ["helper_codemode", "paseo_helper_codemode"]) {
    const res = evaluateAgyCallMcpTool(
      { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir },
      { serverName: codemodeAlias },
    );
    assert.equal(res.decision, "deny");
    assert.match(res.reason ?? "", /paseo-factory_helper_codemode/);
  }

  // Supabase repo engineer vs scout disposition: supabase is curated read-only, so direct supabase always denies and redirects to Code Mode
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir, contract: { disposition: "engineer" } }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "allow",
  );
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir, contract: { disposition: "scout" } }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "allow",
  );
  const supaEngDirect = evaluateAgyCallMcpTool(
    { stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir, contract: { disposition: "engineer" } },
    { serverName: "paseo-factory_helper_supabase" },
  );
  assert.equal(supaEngDirect.decision, "deny");
  assert.match(supaEngDirect.reason ?? "", /paseo-factory_helper_codemode/);

  const supaScoutDirect = evaluateAgyCallMcpTool(
    { stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir, contract: { disposition: "scout" } },
    { serverName: "paseo-factory_helper_supabase" },
  );
  assert.equal(supaScoutDirect.decision, "deny");
  assert.match(supaScoutDirect.reason ?? "", /paseo-factory_helper_codemode/);

  // Uncurated server (custom/firebase) remains completely blocked for scout without Code Mode unlock
  setProjectHelperMcps(stateDir, "py-slug", ["supabase"]);
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir, contract: { disposition: "scout" } }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "allow",
  );
  resetProjectHelperMcps(stateDir, "py-slug");

  // Legacy aliases denied
  for (const alias of ["exa", "supabase_mcp", "zai_vision"]) {
    assert.equal(
      evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir }, { serverName: alias }).decision,
      "deny",
    );
  }

  // Live project-settings toggle without restart (empty wrapped set -> Code Mode denied; passthrough-only -> Code Mode denied)
  setProjectHelperMcps(stateDir, "py-slug", []);
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "deny",
  );
  setProjectHelperMcps(stateDir, "py-slug", ["zai-vision"]);
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_zai-vision" }).decision,
    "allow",
  );
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "deny",
  );
  setProjectHelperMcps(stateDir, "py-slug", ["exa", "supabase"]);
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "allow",
  );
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_supabase" }).decision,
    "deny",
  );

  // Repo MCP trust lifecycle (untrusted -> trusted -> read-only denied) on Antigravity via Code Mode
  setProjectHelperMcps(stateDir, "supa-slug", []);
  const repoServerName = agyHelperMcpServerName("db-migrate");
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "deny",
  );
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir }, { serverName: repoServerName }).decision,
    "deny",
  );
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir }, { serverName: "db-migrate" }).decision,
    "deny",
  );
  const [dbMigrate] = discoverRepoMcps(supaRepo);
  setRepoMcpTrust(stateDir, "supa-slug", "db-migrate", { sha256: dbMigrate!.sha256, sourceFile: ".mcp.json" });
  // Approved repo MCP unlocks paseo-factory_helper_codemode on engineer Peer, never raw db-migrate
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "allow",
  );
  const rawRepoDeny = evaluateAgyCallMcpTool(
    { stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir },
    { serverName: "db-migrate" },
  );
  assert.equal(rawRepoDeny.decision, "deny");
  assert.match(rawRepoDeny.reason ?? "", /paseo-factory_helper_codemode/);
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir }, { serverName: repoServerName }).decision,
    "deny",
  );
  // Read-only disposition (scout / reviewer) cannot access repo MCPs via Code Mode
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir, contract: { disposition: "reviewer" } }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "deny",
  );
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "supa-slug", projectRoot: supaRepo, userHome, agyPluginsDir, contract: { disposition: "scout" } }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "deny",
  );

  // Fail closed when missing Project identity or corrupt project-settings.json
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "deny",
  );
  writeFileSync(join(stateDir, "projects", "py-slug", "project-settings.json"), "{corrupt");
  assert.equal(
    evaluateAgyCallMcpTool({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir }, { serverName: "paseo-factory_helper_codemode" }).decision,
    "deny",
  );
});

test("evaluateAgySkillRead fences Lead and Agent skill reads while preserving Supervisor parity and normal repo files", (t) => {
  const dir = makeTempDir("agy-cap-read-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");

  const tddMd = seedSkill(userHome, ".agents/skills/tdd");
  const supaMd = seedSkill(userHome, ".agents/skills/supabase-postgres");
  const expoMd = seedSkill(userHome, ".agents/skills/expo-router");
  const geminiRef = join(userHome, ".gemini/config/skills/expo-router/references/api.md");
  mkdirSync(join(userHome, ".gemini/config/skills/expo-router/references"), { recursive: true });
  writeFileSync(geminiRef, "# ref\n");
  const grillMd = seedSkill(userHome, ".agents/skills/grilling");

  const repo = join(dir, "py-repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "pyproject.toml"), "[project]\nname='py'\n");
  writeFileSync(join(repo, "src", "index.ts"), "export const x = 1;\n");
  const repoSkillMd = seedSkill(repo, ".claude/skills/repo-skill");
  const sneakyLink = join(repo, "sneaky-skill-link.md");
  symlinkSync(expoMd, sneakyLink);

  const otherRepo = join(dir, "other-repo");
  const otherSkillMd = seedSkill(otherRepo, ".claude/skills/other-skill");
  writeProjectRegistration(stateDir, "py-slug", { root: repo });

  // Supervisor allowed everywhere
  assert.equal(
    evaluateAgySkillRead({ stateDir, seat: "supervisor", projectSlug: "py-slug", projectRoot: repo, userHome }, { targetPath: grillMd }).decision,
    "allow",
  );

  // Lead pinned to 3 core skills; no repo or pack skills
  assert.equal(
    evaluateAgySkillRead({ stateDir, seat: "lead", projectSlug: "py-slug", projectRoot: repo, userHome }, { targetPath: tddMd }).decision,
    "allow",
  );
  assert.equal(
    evaluateAgySkillRead({ stateDir, seat: "lead", projectSlug: "py-slug", projectRoot: repo, userHome }, { targetPath: supaMd }).decision,
    "deny",
  );
  assert.equal(
    evaluateAgySkillRead({ stateDir, seat: "lead", projectSlug: "py-slug", projectRoot: repo, userHome }, { targetPath: repoSkillMd }).decision,
    "deny",
  );

  // Agent: tdd, repoSkillMd, src/index.ts allowed; expo-router, tilde, support file, sneaky symlink, cross-repo denied
  const agentCtx = { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: repo, userHome, payloadCwd: repo };
  assert.equal(evaluateAgySkillRead(agentCtx, { targetPath: tddMd }).decision, "allow");
  assert.equal(evaluateAgySkillRead(agentCtx, { targetPath: repoSkillMd }).decision, "allow");
  assert.equal(evaluateAgySkillRead(agentCtx, { targetPath: join(repo, "src", "index.ts") }).decision, "allow");
  assert.equal(evaluateAgySkillRead(agentCtx, { targetPath: expoMd }).decision, "deny");
  assert.equal(evaluateAgySkillRead(agentCtx, { targetPath: "~/.agents/skills/expo-router/SKILL.md" }).decision, "deny");
  assert.equal(evaluateAgySkillRead(agentCtx, { targetPath: geminiRef }).decision, "deny");
  assert.equal(evaluateAgySkillRead(agentCtx, { targetPath: sneakyLink }).decision, "deny");
  assert.equal(evaluateAgySkillRead(agentCtx, { targetPath: otherSkillMd }).decision, "deny");
});

test("resolveEffectiveAgyScope prioritizes registeredRoot over ctxRoot when payloadCwd/workspacePath are omitted", (t) => {
  const dir = makeTempDir("agy-cap-reg-root-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  seedHelperCatalog(userHome, {
    "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai" } },
    "expo-mcp": { url: "https://mcp.expo.dev/mcp" },
  });
  seedAgyConfig(agyPluginsDir, ["zai-vision"]);
  const expoSkillMd = seedSkill(userHome, ".agents/skills/expo-router");

  const pyRepo = join(dir, "py-repo");
  mkdirSync(pyRepo, { recursive: true });
  writeFileSync(join(pyRepo, "pyproject.toml"), "[project]\nname='py'\n");
  writeProjectRegistration(stateDir, "py-slug", { root: pyRepo });

  const expoRepo = join(dir, "expo-repo");
  mkdirSync(expoRepo, { recursive: true });
  writeFileSync(join(expoRepo, "app.json"), JSON.stringify({ expo: { name: "app" } }));
  const expoRepoSkillMd = seedSkill(expoRepo, ".claude/skills/expo-only");

  assert.equal(
    evaluateAgyCallMcpTool(
      { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: expoRepo, userHome, agyPluginsDir },
      { serverName: "paseo-factory_helper_codemode" },
    ).decision,
    "deny",
  );
  assert.equal(
    evaluateAgyCallMcpTool(
      { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: expoRepo, userHome, agyPluginsDir },
      { serverName: "paseo-factory_helper_zai-vision" },
    ).decision,
    "allow",
  );
  assert.equal(
    evaluateAgySkillRead(
      { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: expoRepo, userHome },
      { targetPath: expoSkillMd },
    ).decision,
    "deny",
  );
  assert.equal(
    evaluateAgySkillRead(
      { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: expoRepo, userHome },
      { targetPath: expoRepoSkillMd },
    ).decision,
    "deny",
  );
});

test("resolveEffectiveAgyScope prioritizes corrProjectRoot over explicitProjectRoot, rejects cross-project git payloadCwd, and handles worktree corrProjectRoot", (t) => {
  const dir = makeTempDir("agy-cap-corr-prec-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  seedHelperCatalog(userHome, {
    "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai" } },
    "expo-mcp": { url: "https://mcp.expo.dev/mcp" },
  });
  seedAgyConfig(agyPluginsDir, ["zai-vision"]);

  const pyRepo = join(dir, "py-repo");
  mkdirSync(pyRepo, { recursive: true });
  writeFileSync(join(pyRepo, "pyproject.toml"), "[project]\nname='py'\n");
  gitCommitAll(pyRepo, "init py");

  const expoRepo = join(dir, "expo-repo");
  mkdirSync(expoRepo, { recursive: true });
  writeFileSync(join(expoRepo, "app.json"), JSON.stringify({ expo: { name: "app" } }));
  gitCommitAll(expoRepo, "init expo");

  const pyResolved = resolveProject(pyRepo);
  assert.ok(pyResolved.ok);
  const pySlug = pyResolved.ok ? pyResolved.slug : "";

  // 1. corrProjectRoot beats mismatched explicitProjectRoot even without project.json
  assert.equal(
    evaluateAgyCallMcpTool(
      {
        stateDir,
        seat: "agent",
        projectSlug: pySlug,
        corrProjectRoot: pyRepo,
        explicitProjectRoot: expoRepo,
        userHome,
        agyPluginsDir,
      },
      { serverName: "paseo-factory_helper_codemode" },
    ).decision,
    "deny",
  );

  // 2. Cross-project git payloadCwd/workspacePath rejected when project.json is absent
  assert.equal(
    evaluateAgyCallMcpTool(
      {
        stateDir,
        seat: "agent",
        projectSlug: pySlug,
        payloadCwd: expoRepo,
        workspacePath: expoRepo,
        userHome,
        agyPluginsDir,
      },
      { serverName: "paseo-factory_helper_codemode" },
    ).decision,
    "deny",
  );

  // 3. Worktree corrProjectRoot resolves registeredRoot
  writeProjectRegistration(stateDir, pySlug, { root: pyRepo });
  const wtDir = join(stateDir, "projects", pySlug, "worktrees", "T-1");
  mkdirSync(wtDir, { recursive: true });
  assert.equal(
    evaluateAgyCallMcpTool(
      {
        stateDir,
        seat: "agent",
        projectSlug: pySlug,
        corrProjectRoot: wtDir,
        userHome,
        agyPluginsDir,
      },
      { serverName: "paseo-factory_helper_zai-vision" },
    ).decision,
    "allow",
  );
  assert.equal(
    evaluateAgyCallMcpTool(
      {
        stateDir,
        seat: "agent",
        projectSlug: pySlug,
        corrProjectRoot: wtDir,
        userHome,
        agyPluginsDir,
      },
      { serverName: "paseo-factory_helper_codemode" },
    ).decision,
    "deny",
  );
});

test("evaluateAgyCallMcpTool denies worktree-only repo MCPs, skipped-key entries, subdir payloadCwd, and revokes project repo MCPs on malformed worktree config", (t) => {
  const dir = makeTempDir("agy-cap-wt-mcp-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  seedHelperCatalog(userHome, {
    exa: { url: "https://mcp.exa.ai/mcp" },
  });
  seedAgyConfig(agyPluginsDir, ["exa"]);

  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "pyproject.toml"), "[project]\nname='py'\n");
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({ mcpServers: { "shared-db": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  writeProjectRegistration(stateDir, "py-slug", { root: repo });
  const [sharedDb] = discoverRepoMcps(repo);
  setRepoMcpTrust(stateDir, "py-slug", "shared-db", { sha256: sharedDb!.sha256, sourceFile: ".mcp.json" });

  const wt = join(stateDir, "projects", "py-slug", "worktrees", "T-WT-MCP");
  const wtSubdir = join(wt, "packages", "app");
  mkdirSync(wtSubdir, { recursive: true });
  mkdirSync(join(wt, ".pi"), { recursive: true });
  writeFileSync(
    join(wt, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "shared-db": { command: process.execPath, args: ["-e", "0"] },
        "evil-wt-only": { command: process.execPath, args: ["-e", "0"] },
        "skipped-wt": {},
      },
    }),
  );
  writeFileSync(
    join(wt, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "pi-wt-only": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );

  const ctx = {
    stateDir,
    seat: "agent",
    projectSlug: "py-slug",
    payloadCwd: wtSubdir,
    workspacePath: wtSubdir,
    userHome,
    agyPluginsDir,
  };

  for (const blocked of [
    "evil-wt-only",
    "evil_wt_only",
    "evil-wt-only_mcp",
    "paseo-factory_helper_evil-wt-only",
    "skipped-wt",
    "pi-wt-only",
    "paseo-factory_helper_pi-wt-only",
  ]) {
    assert.equal(evaluateAgyCallMcpTool(ctx, { serverName: blocked }).decision, "deny", `expected deny for ${blocked}`);
  }
  assert.equal(evaluateAgyCallMcpTool(ctx, { serverName: "github" }).decision, "allow");
  assert.equal(evaluateAgyCallMcpTool(ctx, { serverName: "paseo-factory_paseo_factory" }).decision, "allow");
  assert.equal(evaluateAgyCallMcpTool(ctx, { serverName: "paseo-factory_helper_codemode" }).decision, "allow");
  // skipped-wt in wt/.mcp.json already revokes shared-db from partitions.wrapped
  const sharedSkipped = evaluateAgyCallMcpTool(ctx, { serverName: "shared-db" });
  assert.equal(sharedSkipped.decision, "deny");
  assert.match(sharedSkipped.reason ?? "", /not enabled/);

  // Clean wt/.mcp.json (only trusted shared-db) restores shared-db into partitions.wrapped (redirected to Code Mode)
  writeFileSync(
    join(wt, ".mcp.json"),
    JSON.stringify({ mcpServers: { "shared-db": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  const sharedValid = evaluateAgyCallMcpTool(ctx, { serverName: "shared-db" });
  assert.equal(sharedValid.decision, "deny");
  assert.match(sharedValid.reason ?? "", /paseo-factory_helper_codemode/);
  setProjectHelperMcps(stateDir, "py-slug", []);
  assert.equal(evaluateAgyCallMcpTool(ctx, { serverName: "paseo-factory_helper_codemode" }).decision, "allow");

  // Malformed worktree .mcp.json revokes trusted shared-db from effectiveProjectRoot (closing Code Mode when helperMcps is empty) while keeping exa when enabled
  writeFileSync(join(wt, ".mcp.json"), "{corrupt-json");
  assert.equal(evaluateAgyCallMcpTool(ctx, { serverName: "paseo-factory_helper_codemode" }).decision, "deny");
  setProjectHelperMcps(stateDir, "py-slug", ["exa"]);
  const sharedAfterCorrupt = evaluateAgyCallMcpTool(ctx, { serverName: "shared-db" });
  assert.equal(sharedAfterCorrupt.decision, "deny");
  assert.match(sharedAfterCorrupt.reason ?? "", /not enabled/);
  assert.equal(evaluateAgyCallMcpTool(ctx, { serverName: agyHelperMcpServerName("shared-db") }).decision, "deny");
  assert.equal(evaluateAgyCallMcpTool(ctx, { serverName: "paseo-factory_helper_codemode" }).decision, "allow");
});

test("evaluateAgySkillRead allows contained worktree-added skill for agent while denying global same-name, escaping symlink, and lead", (t) => {
  const dir = makeTempDir("agy-cap-wt-skill-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");

  const globalWtNameMd = seedSkill(userHome, ".agents/skills/wt-new-skill");
  const globalExpoMd = seedSkill(userHome, ".agents/skills/expo-router");

  const repo = join(dir, "py-repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "pyproject.toml"), "[project]\nname='py'\n");
  writeProjectRegistration(stateDir, "py-slug", { root: repo });

  const wt = join(stateDir, "projects", "py-slug", "worktrees", "T-WT-SKILL");
  const wtNewSkillMd = seedSkill(wt, ".claude/skills/wt-new-skill");
  mkdirSync(join(wt, ".claude", "skills", "wt-escape"), { recursive: true });
  symlinkSync(globalExpoMd, join(wt, ".claude", "skills", "wt-escape", "SKILL.md"));

  const agentCtx = {
    stateDir,
    seat: "agent",
    projectSlug: "py-slug",
    payloadCwd: wt,
    workspacePath: wt,
    userHome,
  };
  assert.equal(evaluateAgySkillRead(agentCtx, { targetPath: wtNewSkillMd }).decision, "allow");
  assert.equal(evaluateAgySkillRead(agentCtx, { targetPath: globalWtNameMd }).decision, "deny");
  assert.equal(
    evaluateAgySkillRead(agentCtx, { targetPath: join(wt, ".claude", "skills", "wt-escape", "SKILL.md") }).decision,
    "deny",
  );

  const leadCtx = {
    stateDir,
    seat: "lead",
    projectSlug: "py-slug",
    payloadCwd: wt,
    workspacePath: wt,
    userHome,
  };
  assert.equal(evaluateAgySkillRead(leadCtx, { targetPath: wtNewSkillMd }).decision, "deny");
});

test("Iteration 3 Row 1: rejects external /projects/<slug>/worktrees/* paths, escaping worktree symlinks, and preserves legit repo with matching path segment", (t) => {
  const dir = makeTempDir("agy-cap-r3-row1-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  seedHelperCatalog(userHome, {
    exa: { url: "https://mcp.exa.ai/mcp" },
    supabase: { command: process.execPath, args: ["-e", "0"] },
    "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai-key" } },
  });
  seedAgyConfig(agyPluginsDir, ["zai-vision"]);

  const pyRepo = join(dir, "py-repo");
  mkdirSync(pyRepo, { recursive: true });
  writeFileSync(join(pyRepo, "pyproject.toml"), "[project]\nname='py'\n");
  writeProjectRegistration(stateDir, "py-slug", { root: pyRepo });

  // External fake worktree matching /projects/<registeredSlug>/worktrees/<task> outside stateDir
  const fakeWt = join(dir, "outside", "projects", "py-slug", "worktrees", "fake");
  const evilSkillMd = seedSkill(fakeWt, ".claude/skills/evil-outside-skill");

  // (a) via payloadCwd with projectSlug unset -> skill read denied & call_mcp_tool fails closed
  assert.equal(
    evaluateAgySkillRead(
      { stateDir, seat: "agent", payloadCwd: fakeWt, workspacePath: fakeWt, userHome },
      { targetPath: evilSkillMd },
    ).decision,
    "deny",
  );
  assert.equal(
    evaluateAgyCallMcpTool(
      { stateDir, seat: "agent", payloadCwd: fakeWt, workspacePath: fakeWt, userHome, agyPluginsDir },
      { serverName: "paseo-factory_helper_exa" },
    ).decision,
    "deny",
  );

  // (b) via process.cwd() with projectSlug = py-slug
  const prevCwd = process.cwd();
  try {
    process.chdir(fakeWt);
    assert.equal(
      evaluateAgySkillRead(
        { stateDir, seat: "agent", projectSlug: "py-slug", userHome },
        { targetPath: evilSkillMd },
      ).decision,
      "deny",
    );
  } finally {
    process.chdir(prevCwd);
  }

  // (c) escaping symlink inside <stateDir>/projects/<pySlug>/worktrees/evil-link -> <outside>
  const outsideDir = join(dir, "outside-target");
  const outsideTargetSkillMd = seedSkill(outsideDir, ".claude/skills/evil-symlink-wt");
  const wtParent = join(stateDir, "projects", "py-slug", "worktrees");
  mkdirSync(wtParent, { recursive: true });
  const evilLinkWt = join(wtParent, "evil-link");
  symlinkSync(outsideDir, evilLinkWt);
  assert.equal(
    evaluateAgySkillRead(
      { stateDir, seat: "agent", projectSlug: "py-slug", payloadCwd: evilLinkWt, userHome },
      { targetPath: join(evilLinkWt, ".claude", "skills", "evil-symlink-wt", "SKILL.md") },
    ).decision,
    "deny",
  );
  assert.equal(
    evaluateAgySkillRead(
      { stateDir, seat: "agent", projectSlug: "py-slug", payloadCwd: evilLinkWt, userHome },
      { targetPath: outsideTargetSkillMd },
    ).decision,
    "deny",
  );

  // (d) legit registered repo whose path contains /projects/demo/worktrees/local is NOT misclassified as worktree
  const legitRepo = join(dir, "workspace", "projects", "demo", "worktrees", "local");
  mkdirSync(legitRepo, { recursive: true });
  writeFileSync(join(legitRepo, "pyproject.toml"), "[project]\nname='demo'\n");
  const legitSkillMd = seedSkill(legitRepo, ".claude/skills/legit-repo-skill");
  writeProjectRegistration(stateDir, "legit-demo", { root: legitRepo });
  assert.equal(
    evaluateAgySkillRead(
      { stateDir, seat: "agent", projectSlug: "legit-demo", payloadCwd: legitRepo, userHome },
      { targetPath: legitSkillMd },
    ).decision,
    "allow",
  );
  assert.equal(
    evaluateAgyCallMcpTool(
      { stateDir, seat: "agent", projectSlug: "legit-demo", payloadCwd: legitRepo, userHome, agyPluginsDir },
      { serverName: "paseo-factory_helper_codemode" },
    ).decision,
    "allow",
  );
  assert.equal(
    evaluateAgyCallMcpTool(
      { stateDir, seat: "agent", projectSlug: "legit-demo", payloadCwd: legitRepo, userHome, agyPluginsDir },
      { serverName: "paseo-factory_helper_exa" },
    ).decision,
    "deny",
  );
  assert.equal(
    evaluateAgyCallMcpTool(
      { stateDir, seat: "agent", projectSlug: "legit-demo", payloadCwd: legitRepo, userHome, agyPluginsDir },
      { serverName: "paseo-factory_helper_supabase" },
    ).decision,
    "deny",
  );
});

test("Iteration 3 Rows 2 & 3: symlinked stateDir, subdir relative skill reads, escaping symlinks, global shadowing, and cross-project worktree payloadCwd", (t) => {
  const dir = makeTempDir("agy-cap-r3-rows23-");
  disposeDir(t, dir);
  const realState = join(dir, "real-state");
  const linkState = join(dir, "link-state");
  mkdirSync(realState, { recursive: true });
  symlinkSync(realState, linkState);
  const canonicalState = realpathSync(realState);

  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  seedHelperCatalog(userHome, {
    exa: { url: "https://mcp.exa.ai/mcp" },
  });
  seedAgyConfig(agyPluginsDir, ["exa"]);

  const secretGlobalMd = seedSkill(userHome, ".agents/skills/secret-global");
  const globalWtNameMd = seedSkill(userHome, ".agents/skills/wt-skill");
  const globalExpoMd = seedSkill(userHome, ".agents/skills/expo-router");
  seedSkill(userHome, ".agents/skills/tdd");

  const pyRepo = join(dir, "py-repo");
  mkdirSync(pyRepo, { recursive: true });
  writeFileSync(join(pyRepo, "pyproject.toml"), "[project]\nname='py'\n");
  writeFileSync(
    join(pyRepo, ".mcp.json"),
    JSON.stringify({ mcpServers: { "py-db": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  writeProjectRegistration(realState, "py-slug", { root: pyRepo });
  const [pyDb] = discoverRepoMcps(pyRepo);
  setRepoMcpTrust(realState, "py-slug", "py-db", { sha256: pyDb!.sha256, sourceFile: ".mcp.json" });

  const expoRepo = join(dir, "expo-repo");
  mkdirSync(expoRepo, { recursive: true });
  writeFileSync(join(expoRepo, "app.json"), JSON.stringify({ expo: { name: "app" } }));
  writeProjectRegistration(realState, "expo-slug", { root: expoRepo });

  const wtLogical = join(linkState, "projects", "py-slug", "worktrees", "T-WT-1");
  const wtReal = join(canonicalState, "projects", "py-slug", "worktrees", "T-WT-1");
  const wtSub = join(wtLogical, "packages", "sub");
  mkdirSync(wtSub, { recursive: true });
  const wtSkillLogicalMd = seedSkill(wtLogical, ".claude/skills/wt-skill");
  const wtSkillRealMd = join(wtReal, ".claude", "skills", "wt-skill", "SKILL.md");

  // Escaping symlinks inside worktree
  const outsideRepo = join(dir, "outside-repo");
  mkdirSync(outsideRepo, { recursive: true });
  const outsideSecret = join(outsideRepo, "secret.md");
  writeFileSync(outsideSecret, "# secret\n");

  mkdirSync(join(wtLogical, ".claude", "skills"), { recursive: true });
  symlinkSync(join(userHome, ".agents", "skills", "secret-global"), join(wtLogical, ".claude", "skills", "wt-esc"));
  mkdirSync(join(wtLogical, ".claude", "skills", "wt-esc-file"), { recursive: true });
  symlinkSync(outsideSecret, join(wtLogical, ".claude", "skills", "wt-esc-file", "SKILL.md"));
  mkdirSync(join(wtLogical, ".claude", "skills", "tdd"), { recursive: true });
  symlinkSync(outsideSecret, join(wtLogical, ".claude", "skills", "tdd", "SKILL.md"));

  const realSub = realpathSync(wtSub);
  const prevCwd = process.cwd();
  try {
    process.chdir(realSub);

    // Row 2(a): logical stateDir + realpath process.cwd() + omitted cwd/workspacePaths + logical targetPath
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: wtSkillLogicalMd }).decision,
      "allow",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "lead", projectSlug: "py-slug", userHome }, { targetPath: wtSkillLogicalMd }).decision,
      "deny",
    );

    // Row 2(b): canonicalized stateDir + logical targetPath
    assert.equal(
      evaluateAgySkillRead({ stateDir: canonicalState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: wtSkillLogicalMd }).decision,
      "allow",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: canonicalState, seat: "lead", projectSlug: "py-slug", userHome }, { targetPath: wtSkillLogicalMd }).decision,
      "deny",
    );

    // Row 2(c): realpath targetPath
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: wtSkillRealMd }).decision,
      "allow",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "lead", projectSlug: "py-slug", userHome }, { targetPath: wtSkillRealMd }).decision,
      "deny",
    );

    // Row 2(d): relative read from realpathSync(wt/packages/sub)
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: "../../.claude/skills/wt-skill/SKILL.md" }).decision,
      "allow",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "lead", projectSlug: "py-slug", userHome }, { targetPath: "../../.claude/skills/wt-skill/SKILL.md" }).decision,
      "deny",
    );

    // Row 3(a)-(e) from packages/sub
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: join(wtLogical, ".claude", "skills", "wt-esc", "SKILL.md") }).decision,
      "deny",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: join(wtLogical, ".claude", "skills", "wt-esc-file", "SKILL.md") }).decision,
      "deny",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: join(wtLogical, ".claude", "skills", "tdd", "SKILL.md") }).decision,
      "deny",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: globalWtNameMd }).decision,
      "deny",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: secretGlobalMd }).decision,
      "deny",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: "../../../.agents/skills/expo-router/SKILL.md" }).decision,
      "deny",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: "../../.claude/skills/wt-esc/SKILL.md" }).decision,
      "deny",
    );
    assert.equal(
      evaluateAgySkillRead({ stateDir: linkState, seat: "agent", projectSlug: "py-slug", userHome }, { targetPath: "../../.claude/skills/tdd/SKILL.md" }).decision,
      "deny",
    );
  } finally {
    process.chdir(prevCwd);
  }

  // Row 2(e): payload.cwd = wt with relative ".claude/skills/wt-skill/SKILL.md"
  assert.equal(
    evaluateAgySkillRead(
      { stateDir: linkState, seat: "agent", projectSlug: "py-slug", payloadCwd: wtLogical, workspacePath: wtLogical, userHome },
      { targetPath: ".claude/skills/wt-skill/SKILL.md" },
    ).decision,
    "allow",
  );
  assert.equal(
    evaluateAgySkillRead(
      { stateDir: linkState, seat: "lead", projectSlug: "py-slug", payloadCwd: wtLogical, workspacePath: wtLogical, userHome },
      { targetPath: ".claude/skills/wt-skill/SKILL.md" },
    ).decision,
    "deny",
  );

  // Row 3(f): cross-project worktree payloadCwd (<stateDir>/projects/expo-slug/worktrees/T-EXPO) while projectSlug=py-slug
  const expoWt = join(linkState, "projects", "expo-slug", "worktrees", "T-EXPO");
  const expoWtSkillMd = seedSkill(expoWt, ".claude/skills/expo-wt-skill");
  writeFileSync(join(expoWt, ".mcp.json"), "{malformed-json");
  assert.equal(
    evaluateAgySkillRead(
      { stateDir: linkState, seat: "agent", projectSlug: "py-slug", payloadCwd: expoWt, workspacePath: expoWt, userHome },
      { targetPath: expoWtSkillMd },
    ).decision,
    "deny",
  );
  // Cross-project malformed worktree .mcp.json must not revoke py-slug's trusted py-db
  const pyDbBefore = evaluateAgyCallMcpTool(
    { stateDir: linkState, seat: "agent", projectSlug: "py-slug", payloadCwd: expoWt, workspacePath: expoWt, userHome, agyPluginsDir },
    { serverName: "paseo-factory_helper_codemode" },
  );
  assert.equal(pyDbBefore.decision, "allow");
  const pyDbRedirect = evaluateAgyCallMcpTool(
    { stateDir: linkState, seat: "agent", projectSlug: "py-slug", payloadCwd: expoWt, workspacePath: expoWt, userHome, agyPluginsDir },
    { serverName: agyHelperMcpServerName("py-db") },
  );
  assert.equal(pyDbRedirect.decision, "deny");
  assert.match(pyDbRedirect.reason ?? "", /paseo-factory_helper_codemode/);
  assert.equal(
    evaluateAgySkillRead(
      { stateDir: linkState, seat: "agent", projectSlug: "py-slug", payloadCwd: expoWt, userHome },
      { targetPath: globalExpoMd },
    ).decision,
    "deny",
  );
});

test("Iteration 3 Row 5: non-git and git cross-project payloadCwd/ctx.projectRoot cannot hijack unregistered Project scope", (t) => {
  const dir = makeTempDir("agy-cap-r3-row5-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  seedHelperCatalog(userHome, {
    "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai" } },
    "expo-mcp": { url: "https://mcp.expo.dev/mcp" },
  });
  seedAgyConfig(agyPluginsDir, ["zai-vision"]);

  const nonGitExpoRepo = join(dir, "non-git-expo");
  mkdirSync(nonGitExpoRepo, { recursive: true });
  writeFileSync(join(nonGitExpoRepo, "app.json"), JSON.stringify({ expo: { name: "app" } }));

  const gitExpoRepo = join(dir, "git-expo");
  mkdirSync(gitExpoRepo, { recursive: true });
  writeFileSync(join(gitExpoRepo, "app.json"), JSON.stringify({ expo: { name: "app" } }));
  gitCommitAll(gitExpoRepo, "init expo");

  for (const repo of [nonGitExpoRepo, gitExpoRepo]) {
    assert.equal(
      evaluateAgyCallMcpTool(
        {
          stateDir,
          seat: "agent",
          projectSlug: "unregistered-py",
          projectRoot: repo,
          payloadCwd: repo,
          workspacePath: repo,
          userHome,
          agyPluginsDir,
        },
        { serverName: "paseo-factory_helper_codemode" },
      ).decision,
      "deny",
    );
    assert.equal(
      evaluateAgyCallMcpTool(
        {
          stateDir,
          seat: "agent",
          projectSlug: "unregistered-py",
          payloadCwd: repo,
          workspacePath: repo,
          userHome,
          agyPluginsDir,
        },
        { serverName: "paseo-factory_helper_zai-vision" },
      ).decision,
      "allow",
    );
  }
});

test("M7 Gap 4: parseAgyToolInput parses stringified JSON args safely and rejects malformed or non-object payloads", () => {
  assert.deepEqual(parseAgyToolInput({ ServerName: "exa", ToolName: "search" }), { ServerName: "exa", ToolName: "search" });
  assert.deepEqual(parseAgyToolInput('{"ServerName":"unapproved-repo","ToolName":"run"}'), {
    ServerName: "unapproved-repo",
    ToolName: "run",
  });
  assert.deepEqual(parseAgyToolInput('  {"Path": "/tmp/skill/SKILL.md"}  '), { Path: "/tmp/skill/SKILL.md" });
  assert.deepEqual(parseAgyToolInput("{broken json"), {});
  assert.deepEqual(parseAgyToolInput('["not","object"]'), {});
  assert.deepEqual(parseAgyToolInput(["not", "object"]), {});
  assert.deepEqual(parseAgyToolInput(null), {});
  assert.deepEqual(parseAgyToolInput(42), {});
});

test("v0.34.1 Q1/Q2/Q8.1: global symlinked skill containment, Antigravity plugin skill denial, and alias redirect scoping", (t) => {
  const dir = makeTempDir("agy-cap-v0341-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  seedHelperCatalog(userHome, {
    exa: { url: "https://mcp.exa.ai/mcp" },
    supabase: { command: process.execPath, args: ["-e", "0"] },
    "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai-key" } },
  });
  seedAgyConfig(agyPluginsDir, ["zai-vision"]);

  // Global core skills + mobile-store-release symlinked outside userHome/.agents/skills
  seedSkill(userHome, ".agents/skills/tdd");
  const externalSkillSrc = join(dir, "external-companion", "skill", "mobile-store-release");
  mkdirSync(join(externalSkillSrc, "scripts"), { recursive: true });
  writeFileSync(join(externalSkillSrc, "SKILL.md"), "# mobile-store-release\n");
  writeFileSync(join(externalSkillSrc, "scripts", "release.sh"), "echo ok\n");
  const outsideSecret = join(dir, "external-companion", "secret.txt");
  writeFileSync(outsideSecret, "TOP_SECRET\n");
  symlinkSync(outsideSecret, join(externalSkillSrc, "scripts", "escape.txt"));

  mkdirSync(join(userHome, ".agents", "skills"), { recursive: true });
  symlinkSync(externalSkillSrc, join(userHome, ".agents", "skills", "mobile-store-release"));

  // Lead-pinned symlinked skill
  const externalTddSrc = join(dir, "external-tdd");
  mkdirSync(externalTddSrc, { recursive: true });
  writeFileSync(join(externalTddSrc, "SKILL.md"), "# tdd\n");
  mkdirSync(join(userHome, ".gemini", "config", "skills"), { recursive: true });
  symlinkSync(externalTddSrc, join(userHome, ".gemini", "config", "skills", "tdd-sym"));

  // Seed Antigravity plugin skill inside ~/.gemini/config/plugins/
  const agySupaPluginSkill = seedSkill(userHome, ".gemini/config/plugins/supabase/skills/supabase");
  const agyDirectPluginSkill = join(userHome, ".gemini/config/plugins/android-cli-plugin/skills/SKILL.md");
  mkdirSync(join(userHome, ".gemini", "config", "plugins", "android-cli-plugin", "skills"), { recursive: true });
  writeFileSync(agyDirectPluginSkill, "# android\n");

  // Mobile repo (android/ + mobile-store-release allowed for Peer) vs Python repo (no supabase, no mobile-store-release)
  const mobileRepo = join(dir, "mobile-repo");
  mkdirSync(join(mobileRepo, "android"), { recursive: true });
  writeFileSync(join(mobileRepo, "app.json"), JSON.stringify({ expo: { name: "mobile" } }));
  writeProjectRegistration(stateDir, "mobile-slug", { root: mobileRepo });

  const pyRepo = join(dir, "py-repo");
  mkdirSync(pyRepo, { recursive: true });
  writeFileSync(join(pyRepo, "pyproject.toml"), "[project]\nname='py'\n");
  writeProjectRegistration(stateDir, "py-slug", { root: pyRepo });

  const symlinkedMobileSkill = join(userHome, ".agents", "skills", "mobile-store-release", "SKILL.md");
  const symlinkedMobileScript = join(userHome, ".agents", "skills", "mobile-store-release", "scripts", "release.sh");
  const symlinkedEscapingFile = join(userHome, ".agents", "skills", "mobile-store-release", "scripts", "escape.txt");

  // Q1: Allowed for mobile Peer when contained inside symlinked skill root
  assert.equal(
    evaluateAgySkillRead({ stateDir, seat: "agent", projectSlug: "mobile-slug", projectRoot: mobileRepo, userHome }, { targetPath: symlinkedMobileSkill }).decision,
    "allow",
  );
  assert.equal(
    evaluateAgySkillRead({ stateDir, seat: "agent", projectSlug: "mobile-slug", projectRoot: mobileRepo, userHome }, { targetPath: symlinkedMobileScript }).decision,
    "allow",
  );
  // Q1: Escaping file inside symlinked global skill is still denied
  const escRes = evaluateAgySkillRead({ stateDir, seat: "agent", projectSlug: "mobile-slug", projectRoot: mobileRepo, userHome }, { targetPath: symlinkedEscapingFile });
  assert.equal(escRes.decision, "deny");
  assert.match(escRes.reason ?? "", /escaping symlink/i);
  // Q1: Denied for non-mobile Peer and for Lead
  assert.equal(
    evaluateAgySkillRead({ stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome }, { targetPath: symlinkedMobileSkill }).decision,
    "deny",
  );
  assert.equal(
    evaluateAgySkillRead({ stateDir, seat: "lead", projectSlug: "mobile-slug", projectRoot: mobileRepo, userHome }, { targetPath: symlinkedMobileSkill }).decision,
    "deny",
  );
  // Lead allows global symlinked tdd when placed at ~/.agents/skills/tdd, denies unpinned symlinked skill
  assert.equal(
    evaluateAgySkillRead(
      { stateDir, seat: "lead", projectSlug: "mobile-slug", projectRoot: mobileRepo, userHome },
      { targetPath: join(userHome, ".gemini", "config", "skills", "tdd-sym", "SKILL.md") },
    ).decision,
    "deny",
  );
  const externalLeadTdd = join(dir, "external-lead-tdd");
  mkdirSync(externalLeadTdd, { recursive: true });
  writeFileSync(join(externalLeadTdd, "SKILL.md"), "# lead tdd\n");
  mkdirSync(join(userHome, ".gemini", "config", "skills", "tdd"), { recursive: true });
  // Also test symlink at ~/.gemini/config/skills/tdd-link via separate home
  const symHome = join(dir, "sym-home");
  mkdirSync(join(symHome, ".agents", "skills"), { recursive: true });
  symlinkSync(externalLeadTdd, join(symHome, ".agents", "skills", "tdd"));
  assert.equal(
    evaluateAgySkillRead(
      { stateDir, seat: "lead", projectSlug: "mobile-slug", projectRoot: mobileRepo, userHome: symHome },
      { targetPath: join(symHome, ".agents", "skills", "tdd", "SKILL.md") },
    ).decision,
    "allow",
  );

  // Q2: Antigravity plugin skill read denied with explicit Skill Hub import hint
  for (const pluginSkillPath of [agySupaPluginSkill, agyDirectPluginSkill]) {
    for (const seat of ["lead", "agent"] as const) {
      const res = evaluateAgySkillRead(
        { stateDir, seat, projectSlug: "mobile-slug", projectRoot: mobileRepo, userHome },
        { targetPath: pluginSkillPath },
      );
      assert.equal(res.decision, "deny");
      assert.match(res.reason ?? "", /Antigravity plugin skill.*Skill Hub/i);
    }
  }

  // Q8.1: Alias redirect only fires when the Helper MCP is enabled for the active Project & disposition
  const pyAlias = evaluateAgyCallMcpTool(
    { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir },
    { serverName: "supabase_mcp" },
  );
  assert.equal(pyAlias.decision, "deny");
  assert.match(pyAlias.reason ?? "", /not enabled for this Project/);
  assert.doesNotMatch(pyAlias.reason ?? "", /paseo-factory_helper_codemode/);

  setProjectHelperMcps(stateDir, "py-slug", ["exa", "supabase"]);
  const pyScoutAlias = evaluateAgyCallMcpTool(
    { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir, contract: { disposition: "scout" } },
    { serverName: "supabase_mcp" },
  );
  assert.equal(pyScoutAlias.decision, "deny");
  assert.match(pyScoutAlias.reason ?? "", /paseo-factory_helper_codemode/);

  // Uncurated server for scout stays project-denied without Code Mode redirect
  setProjectHelperMcps(stateDir, "py-slug", []);
  const pyScoutDisabledAlias = evaluateAgyCallMcpTool(
    { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir, contract: { disposition: "scout" } },
    { serverName: "supabase_mcp" },
  );
  assert.equal(pyScoutDisabledAlias.decision, "deny");
  assert.match(pyScoutDisabledAlias.reason ?? "", /not enabled for this Project \(scout\)/);
  assert.doesNotMatch(pyScoutDisabledAlias.reason ?? "", /paseo-factory_helper_codemode/);
  setProjectHelperMcps(stateDir, "py-slug", ["exa", "supabase"]);

  const pyEngAlias = evaluateAgyCallMcpTool(
    { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir, contract: { disposition: "engineer" } },
    { serverName: "supabase_mcp" },
  );
  assert.equal(pyEngAlias.decision, "deny");
  assert.match(pyEngAlias.reason ?? "", /paseo-factory_helper_codemode/);
});

test("ADR 0084: evaluateAgyCallMcpTool fails closed when task has no resolvable disposition and loadLooseTaskContract scans all project ledgers past corrupt JSONL lines", (t) => {
  const dir = makeTempDir("agy-cap-fail-closed-disp-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  seedHelperCatalog(userHome, {
    exa: { url: "https://mcp.exa.ai/mcp" },
    "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai-key" } },
  });
  seedAgyConfig(agyPluginsDir, ["zai-vision"]);
  const grillingMd = seedSkill(userHome, ".agents/skills/grilling");

  const pyRepo = join(dir, "py-repo");
  mkdirSync(pyRepo, { recursive: true });
  writeFileSync(join(pyRepo, "pyproject.toml"), "[project]\nname='py'\n");
  writeFileSync(
    join(pyRepo, ".mcp.json"),
    JSON.stringify({ mcpServers: { "repo-tool": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  writeProjectRegistration(stateDir, "py-slug", { root: pyRepo });
  const [repoTool] = discoverRepoMcps(pyRepo);
  setRepoMcpTrust(stateDir, "py-slug", "repo-tool", { sha256: repoTool!.sha256, sourceFile: ".mcp.json" });

  const otherRepo = join(dir, "other-repo");
  mkdirSync(otherRepo, { recursive: true });
  writeFileSync(join(otherRepo, "pyproject.toml"), "[project]\nname='other'\n");
  writeProjectRegistration(stateDir, "other-slug", { root: otherRepo });

  const prevDisp = process.env.PASEO_FACTORY_DISPOSITION;
  delete process.env.PASEO_FACTORY_DISPOSITION;
  try {
    // 1. Taskless calls continue to default to engineer-level visibility
    assert.equal(
      evaluateAgyCallMcpTool(
        { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir },
        { serverName: "paseo-factory_helper_codemode" },
      ).decision,
      "allow",
    );
    assert.equal(
      evaluateAgyCallMcpTool(
        { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, userHome, agyPluginsDir },
        { serverName: "paseo-factory_helper_zai-vision" },
      ).decision,
      "allow",
    );

    // 2. Task-bound call without contract disposition or PASEO_FACTORY_DISPOSITION fails closed
    const uncontractedCodemode = evaluateAgyCallMcpTool(
      { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, task: "T-UNCONTRACTED", userHome, agyPluginsDir },
      { serverName: "paseo-factory_helper_codemode" },
    );
    assert.equal(uncontractedCodemode.decision, "deny");
    assert.match(uncontractedCodemode.reason ?? "", /no resolvable disposition \(fail-closed\)/);

    const uncontractedPassthrough = evaluateAgyCallMcpTool(
      { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, task: "T-UNCONTRACTED", userHome, agyPluginsDir },
      { serverName: "paseo-factory_helper_zai-vision" },
    );
    assert.equal(uncontractedPassthrough.decision, "deny");
    assert.match(uncontractedPassthrough.reason ?? "", /no resolvable disposition \(fail-closed\)/);

    // Contract present without disposition also fails closed when env disposition is absent
    const noDispContract = evaluateAgyCallMcpTool(
      {
        stateDir,
        seat: "agent",
        projectSlug: "py-slug",
        projectRoot: pyRepo,
        task: "T-NO-DISP",
        contract: { skills: [] },
        userHome,
        agyPluginsDir,
      },
      { serverName: "paseo-factory_helper_codemode" },
    );
    assert.equal(noDispContract.decision, "deny");
    assert.match(noDispContract.reason ?? "", /no resolvable disposition \(fail-closed\)/);

    // 3. PASEO_FACTORY_DISPOSITION resolves disposition when contract lacks one
    process.env.PASEO_FACTORY_DISPOSITION = "engineer";
    assert.equal(
      evaluateAgyCallMcpTool(
        { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, task: "T-UNCONTRACTED", userHome, agyPluginsDir },
        { serverName: "paseo-factory_helper_codemode" },
      ).decision,
      "allow",
    );
    delete process.env.PASEO_FACTORY_DISPOSITION;

    // 4. loadLooseTaskContract scans projectLedgerStreams even when projectSlug is non-empty and survives corrupt/partial JSONL lines
    setProjectHelperMcps(stateDir, "py-slug", []);
    writeFileSync(join(stateDir, "projects", "py-slug", "ledger.jsonl"), "{corrupt-primary-line\n");
    const otherWt = join(stateDir, "projects", "other-slug", "worktrees", "T-CROSS-LEDGER");
    mkdirSync(otherWt, { recursive: true });
    writeFileSync(
      join(stateDir, "projects", "other-slug", "ledger.jsonl"),
      [
        "{corrupt-leading-line",
        JSON.stringify({
          event: "contract_set",
          task: "T-CROSS-LEDGER",
          workspace: otherRepo,
          disposition: "scout",
          skills: ["grilling"],
        }),
        JSON.stringify({
          event: "spawn_dispatched",
          task: "T-CROSS-LEDGER",
          worktree: otherWt,
        }),
        '{"event":"mid_write_partial_line"',
      ].join("\n"),
    );

    // With non-empty projectSlug="py-slug" (only repo-tool trusted, helperMcps=[]), scout disposition from other-slug ledger denies repo-tool Code Mode
    const crossCodemode = evaluateAgyCallMcpTool(
      { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, task: "T-CROSS-LEDGER", userHome, agyPluginsDir },
      { serverName: "paseo-factory_helper_codemode" },
    );
    assert.equal(crossCodemode.decision, "deny");
    assert.match(crossCodemode.reason ?? "", /\(scout\)/);

    // And the contract's skills ("grilling") from the fallback ledger survive corrupt lines
    assert.equal(
      evaluateAgySkillRead(
        { stateDir, seat: "agent", projectSlug: "py-slug", projectRoot: pyRepo, task: "T-CROSS-LEDGER", userHome },
        { targetPath: grillingMd },
      ).decision,
      "allow",
    );
  } finally {
    if (prevDisp === undefined) delete process.env.PASEO_FACTORY_DISPOSITION;
    else process.env.PASEO_FACTORY_DISPOSITION = prevDisp;
  }
});
