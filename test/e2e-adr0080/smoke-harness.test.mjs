import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { access, chmod, realpath, symlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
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
  leafOf,
  loadClientModule,
  mountClientDom,
  optionalExport,
  registerProjectInState,
  renderClientMarkup,
  repoRoot,
  requireExport,
  runAgyPreToolHook,
  runNodeCli,
  runShellShim,
  sanitizedEnv,
  seedGateQueue,
  seedLaneProfile,
  seedLedgerEvents,
  seedRepoCapabilities,
  seedUserHelperMcps,
  snapshotRepoTree,
  spawnMcpBridge,
  startMockSpoolServer,
  testTheme,
} from "./helpers.mjs";

const EXISTING_SRC_MODULES = [
  "src/project-settings.ts",
  "src/helper-mcp-sync.ts",
  "src/helper-mcp-store.ts",
  "src/helper-mcp-oauth-flow.ts",
  "src/helper-mcp-vault.ts",
  "src/helper-mcp-cli.ts",
  "src/skill-hub.ts",
  "src/skill-packs.ts",
  "src/skill.ts",
  "src/companion-tools.ts",
  "src/pi-home.ts",
  "src/agy-home.ts",
  "src/agy-mcp-schema-heal.ts",
  "src/agy-transcript.ts",
  "src/factory-setup.ts",
  "src/vault-materialization.ts",
  "src/vault.ts",
  "src/vault-config.ts",
  "src/vault-envelope.ts",
  "src/vault-history.ts",
  "src/vault-secrets.ts",
  "src/vault-transport.ts",
  "src/preflight.ts",
  "src/roles-contract.ts",
  "src/disposition-prompt.ts",
  "src/peer-prompt.ts",
  "src/peer-thinking.ts",
  "src/events.ts",
  "src/constants.ts",
  "src/errors.ts",
  "src/factory.ts",
  "src/choke.ts",
  "src/correlations.ts",
  "src/project.ts",
  "src/project-ingress-lock.ts",
  "src/project-memory.ts",
  "src/lanes.ts",
  "src/lane-profiles.ts",
  "src/role-providers.ts",
  "src/ledger.ts",
  "src/ledger-read.ts",
  "src/ledger-project.ts",
  "src/ledger-validation.ts",
  "src/ledger-migration.ts",
  "src/workspace.ts",
  "src/workspace-conflict.ts",
  "src/worktree-policy.ts",
  "src/scope-policy.ts",
  "src/process-policy.ts",
  "src/shell-heredoc-policy.ts",
  "src/mcp-launch-policy.ts",
  "src/usage-extractor.ts",
  "src/usage-status.ts",
  "src/store-release-capability.ts",
  "src/store-release-probe.ts",
  "src/task-state.ts",
  "src/task-status.ts",
  "src/watch.ts",
  "src/fresh-eyes.ts",
  "src/gate.ts",
  "src/gate-queue-status.ts",
  "src/loop-health.ts",
  "src/mailbox.ts",
  "src/report.ts",
  "src/artifact.ts",
  "src/json-store.ts",
  "src/safe-id.ts",
  "src/linked-design.ts",
  "src/sleep-inhibitor.ts",
  "src/upgrade-state.ts",
  "src/writer-identity.ts",
  "src/history-admission.ts",
  "src/history-identity.ts",
  "src/history-import.ts",
  "src/history-stage.ts",
  "src/history-upgrade.ts",
  "src/index.ts",
  "src/mcp/catalog.ts",
  "src/mcp/json-rpc.ts",
  "src/mcp/primitives.ts",
  "src/mcp/shared.ts",
  "src/mcp/slp.ts",
  "src/mcp/transport.ts",
  "src/mcp/worktrees.ts",
];

const EXISTING_PLUGIN_MODULES = [
  "plugin/index.server.ts",
  "plugin/shared/view.ts",
  "plugin/shared/rpc.ts",
  "plugin/shared/companions.ts",
  "plugin/shared/handoff.ts",
  "plugin/server/roles.ts",
  "plugin/server/surface-rpc.ts",
  "plugin/server/view.ts",
  "plugin/server/panel.ts",
  "plugin/server/factory-setup-runner.ts",
  "plugin/server/provider-lanes.ts",
  "plugin/server/projects.ts",
  "plugin/server/paths.ts",
  "plugin/server/shell.ts",
  "plugin/server/spool.ts",
  "plugin/server/choke.ts",
  "plugin/server/commands.ts",
  "plugin/server/correlations.ts",
  "plugin/server/daemon-cli.ts",
  "plugin/server/gate-queue.ts",
  "plugin/server/handoff-limits.ts",
  "plugin/server/handoff-progress.ts",
  "plugin/server/handoff-text.ts",
  "plugin/server/lead-mailbox.ts",
  "plugin/server/peer-handoff.ts",
  "plugin/server/peer-in-flight.ts",
  "plugin/server/project-reset.ts",
  "plugin/server/release.ts",
  "plugin/server/seat-model-history.ts",
  "plugin/server/seats.ts",
  "plugin/server/self-update.ts",
  "plugin/server/state-hub.ts",
  "plugin/server/store-release.ts",
  "plugin/server/substitute-handover.ts",
  "plugin/server/supervisor-handoff.ts",
  "plugin/server/task-peers.ts",
  "plugin/server/timeline.ts",
  "plugin/server/turn-timeline.ts",
  "plugin/server/usage-rollup.ts",
  "plugin/server/context-tokens.ts",
];

test("smoke 1: sandbox uses e2e-adr0080- realpath, strips 4-provider/git/factory env & PATH, and cleans up", async (t) => {
  const polluted = {
    PASEO_FACTORY_SEAT: "agent",
    FACTORY_STATE_DIR: "/tmp/leak-factory",
    PI_CODING_AGENT_DIR: "/tmp/leak-pi",
    CLAUDE_CONFIG_DIR: "/tmp/leak-claude",
    CODEX_HOME: "/tmp/leak-codex",
    CODEX_SQLITE_HOME: "/tmp/leak-codex-sqlite",
    GEMINI_CLI_HOME: "/tmp/leak-gemini",
    OPENCODE_CONFIG: "/tmp/leak-opencode",
    OMP_PROFILE: "leak-omp",
    XDG_CONFIG_HOME: "/tmp/leak-xdg",
    ASC_KEY_ID: "leak-asc",
    GPLAY_KEY: "leak-gplay",
    APPLE_TEAM_ID: "LEAKTEAM",
    GIT_DIR: "/tmp/leak-git-dir",
    GIT_WORK_TREE: "/tmp/leak-git-tree",
    GIT_INDEX_FILE: "/tmp/leak-git-index",
    GIT_OBJECT_DIRECTORY: "/tmp/leak-git-obj",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "/tmp/leak-git-alt",
    GIT_CONFIG_GLOBAL: "/tmp/leak-git-global",
    GIT_CONFIG_SYSTEM: "/tmp/leak-git-sys",
    GIT_CONFIG_PARAMETERS: "'user.name=leak'",
    GIT_CONFIG_COUNT: "1",
    GIT_COMMON_DIR: "/tmp/leak-git-common",
    GIT_EXEC_PATH: "/tmp/leak-git-exec",
    PATH: `/fake/plugin-state/paseo-factory/bin:/fake/owner-bin:${process.env.PATH ?? ""}`,
  };

  const saved = new Map();
  for (const [key, val] of Object.entries(polluted)) {
    saved.set(key, process.env[key]);
    process.env[key] = val;
  }
  t.after(() => {
    for (const [key, orig] of saved.entries()) {
      if (orig === undefined) delete process.env[key];
      else process.env[key] = orig;
    }
  });

  const directSanitized = sanitizedEnv();
  for (const key of Object.keys(polluted)) {
    if (key === "PATH") continue;
    if (key === "GIT_CONFIG_SYSTEM") {
      assert.equal(directSanitized[key], undefined);
    } else {
      assert.equal(directSanitized[key], undefined, `expected ${key} stripped`);
    }
  }

  let leakedRootDir = "";
  await t.test("inner sandbox resolves realpath, isolates env, and removes rootDir on exit", async (innerT) => {
    const sandbox = await createE2ESandbox(innerT);
    leakedRootDir = sandbox.rootDir;
    assert.equal(sandbox.rootDir, await realpath(sandbox.rootDir));
    assert.ok(
      basename(sandbox.rootDir).startsWith("e2e-adr0080-"),
      `unexpected sandbox prefix: ${basename(sandbox.rootDir)}`,
    );

    assert.equal(sandbox.env.PASEO_FACTORY_SEAT, undefined);
    assert.equal(sandbox.env.FACTORY_STATE_DIR, undefined);
    assert.equal(sandbox.env.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(sandbox.env.CODEX_HOME, undefined);
    assert.equal(sandbox.env.CODEX_SQLITE_HOME, undefined);
    assert.equal(sandbox.env.PI_CODING_AGENT_DIR, undefined);
    assert.equal(sandbox.env.GEMINI_CLI_HOME, undefined);
    assert.equal(sandbox.env.OPENCODE_CONFIG, undefined);
    assert.equal(sandbox.env.OMP_PROFILE, undefined);
    assert.equal(sandbox.env.GIT_DIR, undefined);
    assert.equal(sandbox.env.HOME, sandbox.homeDir);
    assert.equal(sandbox.env.PASEO_HOME, sandbox.paseoHome);
    assert.equal(sandbox.env.XDG_CONFIG_HOME, sandbox.xdgConfigHome);
    assert.equal(sandbox.env.GIT_CONFIG_GLOBAL, sandbox.gitConfigFile);
    assert.equal(sandbox.env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(sandbox.env.GIT_TERMINAL_PROMPT, "0");

    for (const segment of (sandbox.env.PATH ?? "").split(":")) {
      assert.equal(segment.endsWith("/plugin-state/paseo-factory/bin"), false);
      assert.equal(segment.endsWith("/owner-bin"), false);
    }

    const gitCheck = await runShellShim("git", ["config", "--global", "-l"], {
      env: sandbox.env,
      cwd: sandbox.workspaceDir,
      parseJson: false,
    });
    assert.equal(gitCheck.status, 0);
    assert.equal(gitCheck.stdout.trim(), "");
  });

  await assert.rejects(() => access(leakedRootDir), { code: "ENOENT" });
});

test("smoke 2: initGitRepo, seedRepoCapabilities, snapshotRepoTree, and assertRepoClean detect mutations and symlinks", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "cap-repo"),
    { "README.md": "# capabilities\n" },
    "init",
    { env: sandbox.env },
  );

  assert.match(repo.initialSha, /^[0-9a-f]{40}$/);
  assert.ok(repo.slug.startsWith(`${basename(repo.root)}-`));

  await seedRepoCapabilities(repo.root, {
    skills: [{ name: "my-skill", source: "claude" }],
    skillsJson: { skills: [{ name: "my-skill", path: ".claude/skills/my-skill" }] },
    mcpJson: {
      "repo-tool": { command: process.execPath, args: ["-e", "0"] },
    },
    piMcpJson: {
      "pi-repo-tool": { url: "https://example.invalid/mcp" },
    },
    symlinks: [
      { linkPath: ".claude/skills/escape-link", targetPath: "../outside" },
    ],
  });

  const snap = await snapshotRepoTree(repo.root, { env: sandbox.env });
  assert.equal(snap.entries[".claude/skills/my-skill/SKILL.md"]?.kind, "file");
  assert.equal(snap.entries[".agents/skills.json"]?.kind, "file");
  assert.equal(snap.entries[".mcp.json"]?.kind, "file");
  assert.equal(snap.entries[".pi/mcp.json"]?.kind, "file");
  assert.equal(snap.entries[".claude/skills/escape-link"]?.kind, "symlink");
  assert.equal(snap.entries[".claude/skills/escape-link"]?.linkTarget, "../outside");

  // Unmodified tree passes cleanliness check.
  await assertRepoClean(repo.root, snap, { env: sandbox.env });

  // Adding a file fails with diagnostic path.
  const extraFile = join(repo.root, "unwanted.txt");
  await writeFile(extraFile, "oops\n", "utf8");
  await assert.rejects(
    () => assertRepoClean(repo.root, snap, { env: sandbox.env }),
    /added:.*unwanted\.txt/,
  );

  // Re-snapshot, then modify an existing file -> fails with modified path.
  const snap2 = await snapshotRepoTree(repo.root, { env: sandbox.env });
  await writeFile(extraFile, "changed\n", "utf8");
  await assert.rejects(
    () => assertRepoClean(repo.root, snap2, { env: sandbox.env }),
    /modified:.*unwanted\.txt/,
  );

  // Re-snapshot, then change symlink target -> fails with modified symlink path.
  const snap3 = await snapshotRepoTree(repo.root, { env: sandbox.env });
  const linkAbs = join(repo.root, ".claude/skills/escape-link");
  await access(repo.root); // repo exists
  const { rm: rmAsync } = await import("node:fs/promises");
  await rmAsync(linkAbs, { force: true });
  await symlink("../different-outside", linkAbs);
  await assert.rejects(
    () => assertRepoClean(repo.root, snap3, { env: sandbox.env }),
    /modified:.*\.claude\/skills\/escape-link/,
  );
});

test("smoke 3: seedUserHelperMcps, state seeders, CLI, spool server, and spawnMcpBridge (--role unbound)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "mcp-smoke-repo"),
    { "README.md": "# mcp smoke\n" },
    "init",
    { env: sandbox.env },
  );

  await seedUserHelperMcps(
    sandbox.homeDir,
    {
      exa: { url: "https://mcp.exa.ai/mcp" },
      supabase: { command: process.execPath, args: ["-e", "0"] },
      "notion-mcp-server": {
        url: "https://mcp.notion.com/mcp",
        sources: ["claude"],
      },
    },
    { stateDir: sandbox.stateDir },
  );

  const helperSyncMod = await importRepoModule("src/helper-mcp-sync.ts");
  const discoverHelperMcps = requireExport(
    helperSyncMod,
    "src/helper-mcp-sync.ts",
    "discoverHelperMcps",
  );
  const catalog = await discoverHelperMcps({
    stateDir: sandbox.stateDir,
    userHome: sandbox.homeDir,
  });
  const byName = new Map(catalog.servers.map((s) => [s.name, s]));
  assert.equal(byName.get("exa")?.enabled, true);
  assert.equal(byName.get("supabase")?.enabled, true);
  assert.equal(byName.get("notion-mcp-server")?.enabled, false);

  const reg = await registerProjectInState(sandbox.stateDir, {
    workspace: repo.root,
    supervisor: "sup-1",
    lead: "lead-1",
  });
  assert.equal(reg.slug, repo.slug);

  await seedGateQueue(
    sandbox.stateDir,
    [{ id: "gq-1", projectSlug: repo.slug, task: "T-01", status: "queued", cwd: repo.root }],
    { paused: false, concurrency: 1 },
  );
  await seedLaneProfile(sandbox.stateDir, {
    id: "fast-local",
    name: "Fast Local",
    activeScope: repo.slug,
  });
  await seedLedgerEvents(sandbox.stateDir, repo.slug, [
    { seq: 1, ts: "2026-12-02T00:00:00Z", event: "contract_set", task: "T-01", goal: "smoke", workspace: repo.root, gate: "true" },
  ]);

  const listRes = await runNodeCli("plugin/bin/factory.mjs", ["project", "list", "--json"], {
    env: sandbox.env,
    cwd: repo.root,
  });
  assert.equal(listRes.status, 0, listRes.stderr);
  assert.equal(listRes.json?.projects?.[0]?.slug, repo.slug);

  const doctorRes = await runNodeCli("plugin/bin/factory.mjs", ["doctor", "--workspace", repo.root, "--json"], {
    env: sandbox.env,
    cwd: repo.root,
  });
  assert.equal(doctorRes.status, 0, doctorRes.stderr);
  assert.equal(doctorRes.json?.ok, true);

  const gqRes = await runNodeCli("plugin/bin/factory.mjs", ["gate-queue", "status", "--json"], {
    env: sandbox.env,
    cwd: repo.root,
  });
  assert.equal(gqRes.status, 0, gqRes.stderr);
  assert.equal(gqRes.json?.queued?.length, 1);

  const profRes = await runNodeCli("plugin/bin/factory.mjs", ["profile", "list", "--json"], {
    env: sandbox.env,
    cwd: repo.root,
  });
  assert.equal(profRes.status, 0, profRes.stderr);
  assert.equal(profRes.json?.profiles?.[0]?.id, "fast-local");

  const shimPath = join(sandbox.rootDir, "echo-shim.sh");
  await writeFile(shimPath, "#!/bin/sh\necho \"ok:$1\"\n", "utf8");
  await chmod(shimPath, 0o755);
  const shimRes = await runShellShim(shimPath, ["ping"], { env: sandbox.env, parseJson: false });
  assert.equal(shimRes.status, 0);
  assert.equal(shimRes.stdout.trim(), "ok:ping");

  const spool = await startMockSpoolServer(
    sandbox.stateDir,
    async (req) => ({ ok: true, summary: `accepted ${req.kind}` }),
    { t },
  );
  const dispatchRes = await runNodeCli(
    "plugin/bin/factory.mjs",
    ["supervisor", "dispatch", "--workspace", repo.root, "--message", "smoke"],
    { env: sandbox.env, cwd: repo.root },
  );
  assert.equal(dispatchRes.status, 0, dispatchRes.stderr);
  assert.equal(spool.requests.length, 1);

  for (const framing of ["newline", "content-length"]) {
    const bridge = await spawnMcpBridge([], {
      env: sandbox.env,
      stateDir: sandbox.stateDir,
      role: "unbound",
      framing,
    });
    t.after(() => bridge.close());

    const tools = await bridge.listTools();
    const names = new Set(tools.map((tool) => tool.name));
    assert.ok(names.has("factory_status"), `missing factory_status (${framing})`);

    const statusReply = await bridge.callTool("factory_status", { workspace: repo.root });
    assert.notEqual(statusReply.isError, true, statusReply.text());
    assert.ok(statusReply.text().length > 0);

    const exit = await bridge.close();
    assert.equal(exit.code, 0);
  }
});

test("smoke 4: runAgyPreToolHook non-factory fast-path (unclosed stdin, zero disk) & factory-bound denial", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "hook-proj"),
    { "src/app.ts": "export const a = 1;\n" },
    "init",
    { env: sandbox.env },
  );

  // Fast-path: no PASEO_FACTORY_SEAT / PASEO_FACTORY_CORRELATION, unclosed stdin, missing stateDir.
  const fast = await runAgyPreToolHook(
    { name: "write_file", args: { Path: "src/app.ts" } },
    {
      sandbox,
      fastPath: true,
      unclosedStdin: true,
      stateDir: join(sandbox.rootDir, "nonexistent-state"),
      projectRoot: repo.root,
    },
  );
  assert.equal(fast.status, 0);
  assert.equal(fast.decision, "allow");
  assert.ok(fast.durationMs < 1000, `expected fast-path <1000ms, got ${fast.durationMs}ms`);

  // Bound: supervisor cannot write_file inside repo.
  const bound = await runAgyPreToolHook(
    { name: "write_file", args: { Path: "src/app.ts" } },
    {
      sandbox,
      seat: "supervisor",
      projectRoot: repo.root,
    },
  );
  assert.equal(bound.status, 0);
  assert.equal(bound.decision, "deny");
  assert.match(bound.reason ?? "", /Seat write fence/);
});

test("smoke 5: createFourProviderMockDaemon lists pi, claude, codex, antigravity and records agent creation", async () => {
  const daemon = createFourProviderMockDaemon({
    unavailable: ["codex"],
  });

  const avail = await daemon.providers.listAvailable();
  const byProvider = new Map(avail.providers.map((p) => [p.provider, p.available]));
  assert.equal(byProvider.get("pi"), true);
  assert.equal(byProvider.get("claude"), true);
  assert.equal(byProvider.get("codex"), false);
  assert.equal(byProvider.get("antigravity"), true);

  for (const provider of ["pi", "claude", "codex", "antigravity"]) {
    const res = await daemon.providers.listModels(provider);
    assert.ok(res.models.length > 0, `expected models for ${provider}`);
  }

  const ws = await daemon.workspaces.open({ cwd: "/tmp/demo" });
  const created = await daemon.workspaces.ref(ws.id).agents.create({
    config: { provider: "claude/claude-sonnet-4-5" },
    cwd: "/tmp/demo",
    title: "Peer-1",
    labels: { seat: "agent" },
  });
  assert.ok(created.id);
  assert.equal(daemon.state.createdAgents.length, 1);
  assert.equal(daemon.state.createdAgents[0].workspaceId, ws.id);
  assert.equal(daemon.state.createdAgents[0].input.config.provider, "claude/claude-sonnet-4-5");
});

test("smoke 6: importRepoModule, requireExport, and optionalExport load all existing TS modules cleanly", async () => {
  for (const relPath of [...EXISTING_SRC_MODULES, ...EXISTING_PLUGIN_MODULES]) {
    const mod = await importRepoModule(relPath);
    assert.ok(Object.keys(mod).length > 0, `Module ${relPath} exported nothing`);
  }

  const helperSyncMod = await importRepoModule("src/helper-mcp-sync.ts");
  requireExport(helperSyncMod, "src/helper-mcp-sync.ts", "detectProjectHelperMcps");
  requireExport(helperSyncMod, "src/helper-mcp-sync.ts", "resolveProjectHelperMcps");
  requireExport(helperSyncMod, "src/helper-mcp-sync.ts", "resolveRoleScopedMcpServers");
  requireExport(helperSyncMod, "src/helper-mcp-sync.ts", "READ_ONLY_HELPER_MCPS");

  const projectSettingsMod = await importRepoModule("src/project-settings.ts");
  requireExport(projectSettingsMod, "src/project-settings.ts", "setProjectHelperMcps");
  requireExport(projectSettingsMod, "src/project-settings.ts", "resetProjectHelperMcps");
  requireExport(projectSettingsMod, "src/project-settings.ts", "setRepoMcpTrust");

  assert.equal(optionalExport(projectSettingsMod, "__nonExistentPendingSymbol"), undefined);

  if (existsSync(resolve(repoRoot, "src/repo-capabilities.ts"))) {
    const repoCapMod = await importRepoModule("src/repo-capabilities.ts");
    assert.ok(Object.keys(repoCapMod).length > 0);
  }
});

function makeSmokePanel() {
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
  };
}

function makeSmokeActions() {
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
  };
}

function makeSmokeHub() {
  return {
    totalInstalled: 2,
    upToDateCount: 2,
    updateAvailableCount: 0,
    localCustomCount: 0,
    symlinkDriftCount: 0,
    installedSkills: [
      {
        name: "tdd",
        pack: "core",
        packs: ["core"],
        source: "core",
        revision: null,
        freshness: "up_to_date",
        harnesses: [],
        roles: ["peer"],
      },
      {
        name: "deploy",
        pack: "workflow",
        packs: ["workflow"],
        source: "acme/tools",
        revision: null,
        freshness: "up_to_date",
        harnesses: [],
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
    roleMatrix: [],
  };
}

test("smoke 7: client UI adapter bundles ProjectPanel, SkillHubCard, and FactoryShell across SSR & nativeWindow jsdom", async (t) => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const { SkillHubCard } = await loadClientModule("plugin/client/factory/skill-hub.tsx");
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx");

  assert.equal(typeof ProjectPanel, "function");
  assert.equal(typeof SkillHubCard, "function");
  assert.equal(typeof FactoryShell, "function");

  // 1) ProjectPanel SSR + markup helpers + zero-button check on read-only mobile section
  const panelHtml = await renderClientMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: makeSmokePanel(),
      mobile: true,
      now: Date.now(),
      daemonError: null,
      actions: makeSmokeActions(),
      initialUi: { tab: "project" },
      skillPacks: makeSmokeHub().projectPacks,
    }),
  );
  assert.equal(hasTestId(panelHtml, "factory-panel"), true);
  assert.equal(hasTestId(panelHtml, "factory-skill-packs"), true);
  assert.equal(hasTestId(panelHtml, "factory-panel-od"), true);
  const odCard = elementOf(panelHtml, "factory-panel-od");
  assertZeroButtons(odCard, "mobile Open Design status card must contain zero <button> elements");
  const projectTabLeaf = leafOf(panelHtml, "factory-tab-project");
  assert.match(projectTabLeaf, /<button\b/i);

  // 2) SkillHubCard SSR + interactive jsdom TextInput fill
  const hubHtml = await renderClientMarkup(
    createElement(SkillHubCard, {
      theme: testTheme,
      hub: makeSmokeHub(),
      busy: false,
      defaultOpen: true,
    }),
  );
  assert.equal(hasTestId(hubHtml, "skill-hub-skill-tdd"), true);
  assert.match(elementOf(hubHtml, "skill-hub-skill-tdd"), /tdd/);

  const savedPacks = [];
  const hubDom = await mountClientDom(
    createElement(SkillHubCard, {
      theme: testTheme,
      hub: makeSmokeHub(),
      busy: false,
      defaultOpen: true,
      savePack: async (input) => {
        savedPacks.push(input);
        return true;
      },
      deletePack: async () => true,
    }),
    { t },
  );
  const searchInput = hubDom.container.querySelector('input[placeholder*="Search installed skills"]');
  assert.ok(searchInput, "expected SkillHubCard search <input>");
  await hubDom.fill(searchInput, "tdd");
  assert.ok(hubDom.byId("skill-hub-skill-tdd"));
  assert.equal(hubDom.byId("skill-hub-skill-deploy"), null);

  // Also verify fill(testId, value) via CustomPackEditor
  await hubDom.click("skill-hub-pack-create");
  await hubDom.fill("skill-hub-pack-name", "Smoke Pack");
  assert.equal(hubDom.byId("skill-hub-pack-name").value, "Smoke Pack");
  await hubDom.unmount();

  // 3) FactoryShell under nativeWindow: true (RN-like mobile environment)
  const snapshotView = {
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
    project: { root: "/project", slug: "my-app", name: "my-app", missingRoot: true },
    corePlugin: { id: "paseo-factory", title: "Factory Core", status: "running", enabled: true },
    companions: [],
    companionTools: [],
    pluginsCheckedAt: null,
    vault: { configured: false, ghAuthenticated: false, historyImports: [], hydratedApps: [] },
    profiles: [],
    activeProfileId: null,
    activeProfileModified: false,
    hasProjectLaneOverride: false,
    skillHub: makeSmokeHub(),
    panel: makeSmokePanel(),
  };

  const shellDom = await mountClientDom(
    createElement(FactoryShell, {
      theme: testTheme,
      layout: { compact: true, platform: "ios" },
      dir: "/project",
      surface: "panel",
    }),
    {
      t,
      nativeWindow: true,
      rpc: async (name) => {
        if (name === "factory.snapshot") return { ok: true, view: snapshotView };
        if (name === "factory.self.update.status") {
          return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
        }
        return { ok: true };
      },
    },
  );
  assert.ok(shellDom.byId("factory-panel"), "expected factory-panel under nativeWindow");
  assert.ok(
    shellDom.calls.some((c) => c.name === "factory.snapshot"),
    "expected factory.snapshot RPC call",
  );
  await shellDom.click("factory-tab-project");
  assert.ok(
    shellDom.byId("factory-skill-packs"),
    "expected factory-skill-packs after clicking Project tab under nativeWindow",
  );
  await shellDom.unmount();
});
