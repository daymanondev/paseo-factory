import assert from "node:assert/strict";
import { access, chmod, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import test from "node:test";
import {
  createE2ESandbox,
  createMockDaemonApi,
  importRepoModule,
  initGitRepo,
  optionalExport,
  registerProjectInState,
  runNodeCli,
  runShellShim,
  seedGateQueue,
  seedLaneProfile,
  seedLedgerEvents,
  spawnMcpBridge,
  startMockSpoolServer,
} from "./helpers.mjs";

const PUBLIC_MODULES_27 = [
  "src/skill.ts",
  "src/watch.ts",
  "src/factory-setup.ts",
  "src/preflight.ts",
  "src/roles-contract.ts",
  "src/disposition-prompt.ts",
  "src/choke.ts",
  "src/constants.ts",
  "src/events.ts",
  "src/ledger-validation.ts",
  "src/workspace.ts",
  "src/mcp/shared.ts",
  "src/factory.ts",
  "src/gate-queue-status.ts",
  "plugin/server/shell.ts",
  "plugin/server/lead-mailbox.ts",
  "plugin/server/spool.ts",
  "plugin/server/handoff-text.ts",
  "plugin/server/substitute-handover.ts",
  "plugin/server/peer-handoff.ts",
  "plugin/server/supervisor-handoff.ts",
  "plugin/server/roles.ts",
  "plugin/server/panel.ts",
  "plugin/server/surface-rpc.ts",
  "plugin/server/commands.ts",
  "plugin/shared/view.ts",
  "plugin/index.server.ts",
];

test("smoke 1: sandbox & env isolation strips PASEO_*/FACTORY_* and cleans up temp root", async (t) => {
  const prevSeat = process.env.PASEO_FACTORY_SEAT;
  const prevState = process.env.FACTORY_STATE_DIR;
  process.env.PASEO_FACTORY_SEAT = "agent";
  process.env.FACTORY_STATE_DIR = "/tmp/should-not-leak";
  t.after(() => {
    if (prevSeat === undefined) delete process.env.PASEO_FACTORY_SEAT;
    else process.env.PASEO_FACTORY_SEAT = prevSeat;
    if (prevState === undefined) delete process.env.FACTORY_STATE_DIR;
    else process.env.FACTORY_STATE_DIR = prevState;
  });

  let leakedRootDir = "";
  await t.test("inner sandbox isolates env and cleans up on completion", async (innerT) => {
    const sandbox = await createE2ESandbox(innerT);
    leakedRootDir = sandbox.rootDir;
    assert.equal(sandbox.rootDir, await realpath(sandbox.rootDir));

    assert.equal(sandbox.env.PASEO_FACTORY_SEAT, undefined);
    assert.equal(sandbox.env.FACTORY_STATE_DIR, undefined);
    assert.equal(sandbox.env.PASEO_FACTORY_STATE_DIR, undefined);
    assert.equal(sandbox.env.HOME, sandbox.homeDir);
    assert.equal(sandbox.env.PASEO_HOME, sandbox.paseoHome);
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

test("smoke 2: initGitRepo creates realpath-normalized repo with commitFiles, stageFiles, diff, and canonical slug", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repoDir = join(sandbox.workspaceDir, "demo-app");
  const repo = await initGitRepo(
    repoDir,
    { "README.md": "# demo\n", "src/app.js": "export const x = 1;\n" },
    "initial commit",
    { env: sandbox.env },
  );

  assert.ok(repo.initialSha.match(/^[0-9a-f]{40}$/));
  assert.equal(await repo.headSha(), repo.initialSha);
  assert.ok(repo.slug.startsWith(`${basename(repo.root)}-`));

  const nextSha = await repo.commitFiles(
    { "src/app.js": "export const x = 2;\n" },
    "bump x",
  );
  assert.notEqual(nextSha, repo.initialSha);
  assert.equal(await repo.headSha(), nextSha);

  await repo.stageFiles({ "src/new-file.js": "export const y = 3;\n" });
  const diffText = await repo.diff();
  assert.match(diffText, /src\/new-file\.js/);
  assert.match(diffText, /export const y = 3;/);
});

test("smoke 3: CLI + state seeders (project list, doctor, gate-queue status, profile list)", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "seeded-proj"),
    { "README.md": "# seeded\n" },
    "init",
    { env: sandbox.env },
  );

  const reg = await registerProjectInState(sandbox.stateDir, {
    workspace: repo.root,
    supervisor: "sup-1",
    lead: "lead-1",
  });
  assert.equal(reg.slug, repo.slug);

  await seedGateQueue(
    sandbox.stateDir,
    [
      {
        id: "gq-smoke-1",
        projectSlug: repo.slug,
        task: "T-01",
        attempt: 1,
        sha: repo.initialSha,
        cmd: "npm test",
        cwd: repo.root,
        status: "running",
      },
      {
        id: "gq-smoke-2",
        projectSlug: repo.slug,
        task: "T-02",
        attempt: 1,
        sha: repo.initialSha,
        cmd: "npm test",
        cwd: repo.root,
        status: "queued",
      },
    ],
    { paused: false, concurrency: 2 },
  );

  await seedLaneProfile(sandbox.stateDir, {
    id: "fast-local",
    name: "Fast Local",
    description: "Smoke test profile",
    activeScope: repo.slug,
  });

  await seedLedgerEvents(sandbox.stateDir, repo.slug, [
    {
      seq: 1,
      ts: "2026-11-28T00:00:00Z",
      event: "contract_set",
      task: "T-01",
      goal: "Smoke test task",
      workspace: repo.root,
      gate: "true",
    },
  ]);

  const listRes = await runNodeCli(
    "plugin/bin/factory.mjs",
    ["project", "list", "--json"],
    { env: sandbox.env, cwd: repo.root },
  );
  assert.equal(listRes.status, 0, listRes.stderr);
  assert.equal(listRes.json?.home, sandbox.paseoHome);
  assert.equal(listRes.json?.projects?.length, 1);
  assert.equal(listRes.json?.projects?.[0]?.slug, repo.slug);
  assert.equal(listRes.json?.projects?.[0]?.root, repo.root);

  const doctorRes = await runNodeCli(
    "plugin/bin/factory.mjs",
    ["doctor", "--workspace", repo.root, "--json"],
    { env: sandbox.env, cwd: repo.root },
  );
  assert.equal(doctorRes.status, 0, doctorRes.stderr);
  assert.equal(doctorRes.json?.ok, true);
  assert.equal(doctorRes.json?.home, sandbox.paseoHome);
  assert.equal(doctorRes.json?.registered, true);
  assert.equal(doctorRes.json?.workspace?.slug, repo.slug);

  const gqRes = await runNodeCli(
    "plugin/bin/factory.mjs",
    ["gate-queue", "status", "--json"],
    { env: sandbox.env, cwd: repo.root },
  );
  assert.equal(gqRes.status, 0, gqRes.stderr);
  assert.equal(gqRes.json?.concurrency, 2);
  assert.equal(gqRes.json?.running?.length, 1);
  assert.equal(gqRes.json?.queued?.length, 1);
  assert.equal(gqRes.json?.running?.[0]?.id, "gq-smoke-1");

  const profRes = await runNodeCli(
    "plugin/bin/factory.mjs",
    ["profile", "list", "--json"],
    { env: sandbox.env, cwd: repo.root },
  );
  assert.equal(profRes.status, 0, profRes.stderr);
  assert.equal(profRes.json?.profiles?.length, 1);
  assert.equal(profRes.json?.profiles?.[0]?.id, "fast-local");

  const shimPath = join(sandbox.rootDir, "echo-shim.sh");
  await writeFile(shimPath, "#!/bin/sh\necho \"shim-ok:$1\"\n", "utf8");
  await chmod(shimPath, 0o755);
  const shimRes = await runShellShim(shimPath, ["hello"], { env: sandbox.env, parseJson: false });
  assert.equal(shimRes.status, 0);
  assert.equal(shimRes.stdout.trim(), "shim-ok:hello");
});

test("smoke 4: startMockSpoolServer round-trips factory supervisor dispatch", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "spool-proj"),
    { "README.md": "# spool\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

  const spool = await startMockSpoolServer(
    sandbox.stateDir,
    async (req) => ({
      ok: true,
      summary: `accepted ${req.kind}`,
    }),
    { t },
  );

  const dispatchRes = await runNodeCli(
    "plugin/bin/factory.mjs",
    ["supervisor", "dispatch", "--workspace", repo.root, "--message", "smoke"],
    { env: sandbox.env, cwd: repo.root },
  );
  assert.equal(dispatchRes.status, 0, dispatchRes.stderr);
  assert.match(dispatchRes.stdout, /accepted supervisor_dispatch/);
  assert.equal(spool.requests.length, 1);
  assert.equal(spool.requests[0].kind, "supervisor_dispatch");
  assert.equal(spool.requests[0].message, "smoke");
});

test("smoke 5: spawnMcpBridge works in both newline and content-length framing with --role unbound", async (t) => {
  const sandbox = await createE2ESandbox(t);
  const repo = await initGitRepo(
    join(sandbox.workspaceDir, "mcp-proj"),
    { "README.md": "# mcp\n" },
    "init",
    { env: sandbox.env },
  );
  await registerProjectInState(sandbox.stateDir, { workspace: repo.root });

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
    assert.ok(names.has("factory_dispatch_supervisor"), `missing factory_dispatch_supervisor (${framing})`);
    assert.ok(names.has("factory_status"), `missing factory_status (${framing})`);

    const statusReply = await bridge.callTool("factory_status", { workspace: repo.root });
    assert.notEqual(statusReply.isError, true, statusReply.text());
    assert.ok(statusReply.text().length > 0);

    const exit = await bridge.close();
    assert.equal(exit.code, 0);
  }
});

test("smoke 6: importRepoModule loads all 27 public .ts modules cleanly and createMockDaemonApi stubs SurfaceDaemonApi", async () => {
  for (const relPath of PUBLIC_MODULES_27) {
    const mod = await importRepoModule(relPath);
    assert.ok(Object.keys(mod).length > 0, `Module ${relPath} exported nothing`);
  }

  const skillMod = await importRepoModule("src/skill.ts");
  assert.equal(typeof optionalExport(skillMod, "renderFactorySkill"), "function");
  assert.equal(optionalExport(skillMod, "__nonExistentPendingSymbol"), undefined);

  const daemon = createMockDaemonApi({
    agents: [
      {
        id: "sup-existing",
        labels: { seat: "supervisor", project: "demo-123456" },
        cwd: "/tmp/demo",
      },
    ],
  });
  const listed = await daemon.agents.list({ filter: { labels: { seat: "supervisor" } } });
  assert.equal(listed.entries.length, 1);
  assert.equal(listed.entries[0].agent.id, "sup-existing");

  const created = await daemon.agents.create({
    config: { provider: "pi/zcode/glm-5.3" },
    cwd: "/tmp/demo",
    title: "Lead",
    labels: { seat: "lead", project: "demo-123456" },
  });
  await daemon.agents.ref(created.id).send("hello lead");
  assert.equal(daemon.state.sentMessages.length, 1);
  assert.equal(daemon.state.sentMessages[0].agentId, created.id);
  await daemon.agents.ref(created.id).archive();
  assert.equal(daemon.state.archivedAgents.length, 1);
});
