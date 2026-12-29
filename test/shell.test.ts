import { pathToFileURL } from "node:url";
import { HOST_EXECUTABLES } from "../src/process-policy.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import contribute from "../plugin/index.server.ts";
import { pluginDirFor, resolvePaseoHome, stateDirFor } from "../plugin/server/paths.ts";
import { claimCliBinDir, ensureClaimCli, ensureGitShim, ensureOwnerCli, injectClaimCliPath, ownerCliBinDir, ownerCliPath, runtimeBinDir } from "../plugin/server/shell.ts";
import { Ledger } from "../plugin/server/core/ledger.ts";
import { resolveProject } from "../plugin/server/core/project.ts";
import { disposeDir, gitCommitAll, makeTempDir, repoRoot } from "./helpers.ts";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";

const sessionOpenRequest = (reason: PluginSessionOpenRequest["reason"], env: Record<string, string>): PluginSessionOpenRequest => ({
  agentId: "a1",
  workspaceId: null,
  provider: "pi",
  cwd: "/repo",
  reason,
  purpose: "interactive",
  title: null,
  background: false,
  metadata: {},
  labels: {},
  capabilities: {
    tools: true,
    disabledTools: [],
    appendSystemPrompt: true,
    mcpServers: true,
  },
  tools: [],
  mcpServers: {},
  env,
});

test("resolvePaseoHome follows PASEO_HOME, expands ~, defaults to <home>/.paseo", () => {
  const home = "/Users/test";
  assert.equal(resolvePaseoHome({ PASEO_HOME: "/custom/home" }, home), "/custom/home");
  assert.equal(resolvePaseoHome({ PASEO_HOME: "~/trial" }, home), join(home, "trial"));
  assert.equal(resolvePaseoHome({ PASEO_HOME: "  " }, home), join(home, ".paseo"));
  assert.equal(resolvePaseoHome({}, home), join(home, ".paseo"));
});

test("stateDirFor is the per-plugin state root under the daemon home", () => {
  assert.equal(stateDirFor("/custom/home"), join("/custom/home", "plugin-state", "paseo-factory"));
});

test("pluginDirFor reads the install path the daemon recorded in config.json", (t) => {
  const home = makeTempDir();
  disposeDir(t, home);
  const writeConfig = (body: string): void => writeFileSync(join(home, "config.json"), body);

  writeConfig(JSON.stringify({ plugins: { "paseo-factory": { source: "directory", path: "/somewhere/plugin", enabled: true } } }));
  assert.equal(pluginDirFor(home), "/somewhere/plugin");

  writeConfig(JSON.stringify({ plugins: { "paseo-factory": { source: "npm", path: "/x" } } }));
  assert.equal(pluginDirFor(home), undefined, "non-directory installs expose no directory");

  writeConfig("{ not json");
  assert.equal(pluginDirFor(home), undefined, "garbage config degrades to undefined, never throws");

  assert.equal(pluginDirFor(join(home, "missing")), undefined, "missing config file");
});

test("injectClaimCliPath prepends the bin dir without touching the rest of the request", () => {
  const request = sessionOpenRequest("create", { PATH: "/usr/bin:/bin", HOME: "/Users/test" });

  const next = injectClaimCliPath(request, "/state/bin");
  assert.notEqual(next, request);
  assert.equal(next.env.PATH, "/state/bin:/usr/bin:/bin");
  assert.equal(next.env.HOME, "/Users/test");
  assert.equal(next.agentId, "a1");

  const again = injectClaimCliPath(next, "/state/bin");
  assert.equal(again, next, "idempotent — no duplicate entry on repeated launches");
});

test("injectClaimCliPath seeds from basePath (process.env.PATH) when request.env is an overlay without PATH", () => {
  const next = injectClaimCliPath(sessionOpenRequest("create", {}), "/state/bin", "/opt/homebrew/bin:/usr/bin:/bin");
  assert.equal(
    next.env.PATH,
    "/state/bin:/opt/homebrew/bin:/usr/bin:/bin",
    "daemon overlays request.env onto process.env with Object.assign — missing request.env.PATH must preserve basePath so PATH-resolved provider CLIs (copilot, pi, opencode) do not fail with ENOENT",
  );
});

test("injectClaimCliPath leaves no empty PATH entry when neither request.env nor basePath has PATH", () => {
  const next = injectClaimCliPath(sessionOpenRequest("resume", {}), "/state/bin", "");
  assert.equal(next.env.PATH, "/state/bin");
  assert.ok(!next.env.PATH.endsWith(":") && !next.env.PATH.includes("::"), "no empty entry (CWD) on PATH");
});

test("injectClaimCliPath keeps other overlay env keys intact when seeding PATH from basePath", () => {
  const next = injectClaimCliPath(sessionOpenRequest("refresh", { CUSTOM: "1" }), "/state/bin", "/usr/bin");
  assert.equal(next.env.CUSTOM, "1");
  assert.equal(next.env.PATH, "/state/bin:/usr/bin");
});

test("ensureClaimCli writes an executable wrapper around the daemon's node", (t) => {
  const stateDir = makeTempDir();
  disposeDir(t, stateDir);
  const pluginDir = join(stateDir, "plugin-source");
  mkdirSync(join(pluginDir, "bin"), { recursive: true });

  ensureClaimCli(stateDir, pluginDir, "/daemon/node");

  const wrapper = join(claimCliBinDir(stateDir), "factory-claim");
  assert.ok(existsSync(wrapper), "wrapper exists at <stateDir>/bin/factory-claim");
  const body = readFileSync(wrapper, "utf8");
  assert.match(body, /^#!\/bin\/sh\n/);
  assert.match(
    body,
    /ELECTRON_RUN_AS_NODE=1 FACTORY_STATE_DIR='[^']*' exec '\/daemon\/node' '.*factory-claim\.mjs' "\$@"\n$/,
  );
  assert.ok(body.includes(shellQuoteFor(stateDir)), "the wrapper bakes in this daemon's state dir");
  const stat = statSync(wrapper);
  assert.equal(stat.mode & 0o111, 0o111, "wrapper is executable");

  // A changed node binary rewrites the wrapper (daemon updates move node).
  ensureClaimCli(stateDir, pluginDir, "/daemon/node-new");
  assert.match(readFileSync(wrapper, "utf8"), /'\/daemon\/node-new'/);
});

function shellQuoteFor(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

test("the vendored core appends one fsynced JSONL line like the root core", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const ledger = Ledger.open(join(dir, "ledger.jsonl"));

  const evt = ledger.append({ event: "contract_set", task: "T1", workspace: "/tmp/ws", gate: "npm test", artifact: "src/format.ts" });

  assert.equal(evt.seq, 1);
  const { ts, ...rest } = JSON.parse(readFileSync(join(dir, "ledger.jsonl"), "utf8")) as { ts?: string };
  assert.match(String(ts), /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(rest, {
    seq: 1,
    event: "contract_set",
    task: "T1",
    workspace: "/tmp/ws",
    gate: "npm test",
    artifact: "src/format.ts",
  });
});

test("plugin/server/core is a byte-exact copy of src/ (run npm run sync:plugin-core after editing the core)", () => {
  const srcDir = join(repoRoot, "src");
  const coreDir = join(repoRoot, "plugin", "server", "core");
  const sources = readdirSync(srcDir).filter((name) => name.endsWith(".ts")).sort();
  const copies = readdirSync(coreDir).filter((name) => name.endsWith(".ts")).sort();
  assert.deepEqual(copies, sources, "same file set in src/ and plugin/server/core/");
  for (const name of sources) {
    assert.equal(
      readFileSync(join(coreDir, name), "utf8"),
      readFileSync(join(srcDir, name), "utf8"),
      `plugin/server/core/${name} differs from src/${name}`,
    );
  }
});

test("ensureGitShim generates the git wrapper beside factory-claim, rewriting only on change", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const pluginDir = join(repoRoot, "plugin");

  ensureGitShim(stateDir, pluginDir, "/daemon/node");
  const target = join(claimCliBinDir(stateDir), "git");
  const body = readFileSync(target, "utf8");
  assert.match(body, /^#!\/bin\/sh/);
  assert.match(body, /FACTORY_STATE_DIR=/);
  assert.match(body, /git-shim\.mjs/);
  assert.equal(statSync(target).mode & 0o111, 0o111, "executable");

  const mtimeBefore = statSync(target).mtimeMs;
  ensureGitShim(stateDir, pluginDir, "/daemon/node");
  assert.equal(statSync(target).mtimeMs, mtimeBefore, "unchanged content is not rewritten");

  ensureGitShim(stateDir, pluginDir, "/daemon/node-v2");
  assert.match(readFileSync(target, "utf8"), /daemon\/node-v2/, "a moved node binary moves the wrapper");
});

test("the agent PATH surface contains factory-claim and policy shims — the factory CLI never rides it (US17's mechanical half)", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const pluginDir = join(repoRoot, "plugin");

  // Both wrappers the plugin's session_open hook ever generates.
  ensureClaimCli(stateDir, pluginDir, "/daemon/node");
  ensureGitShim(stateDir, pluginDir, "/daemon/node");
  assert.deepEqual(
    readdirSync(claimCliBinDir(stateDir)).sort(),
    ["agy", "copilot", "factory-claim", "gh", "git", "kill", "killall", "paseo", "pkill", ...HOST_EXECUTABLES].sort(),
    "the one dir injectClaimCliPath puts on every agent's PATH holds the claim CLI and the OS PATH shims — never the Owner CLI (factory.mjs), whose every wrapper would be an orchestration door",
  );
  // And the wrapper that IS there points at factory-claim.mjs, not factory.mjs.
  assert.match(readFileSync(join(claimCliBinDir(stateDir), "factory-claim"), "utf8"), /factory-claim\.mjs/);
});

test("ensureGitShim enforces supervisor-git-fence and lead-git-fence by PASEO_FACTORY_SEAT", (t) => {
  const dir = makeTempDir("git-shim-seat-fence-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const workspace = join(dir, "ws");
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(join(workspace, "docs", "adr"), { recursive: true });
  mkdirSync(join(workspace, ".scratch"), { recursive: true });
  writeFileSync(join(workspace, "src", "index.ts"), "export const v = 1;\n");
  writeFileSync(join(workspace, "CONTEXT.md"), "# Context\n");
  gitCommitAll(workspace, "initial");

  const pluginDir = join(repoRoot, "plugin");
  ensureGitShim(stateDir, pluginDir, process.execPath);
  const gitWrapper = join(claimCliBinDir(stateDir), "git");
  const pathWithShim = `${claimCliBinDir(stateDir)}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`;

  const runGit = (seat: string, argv: string[]) =>
    spawnSync(gitWrapper, argv, {
      cwd: workspace,
      encoding: "utf8",
      env: { ...process.env, FACTORY_STATE_DIR: stateDir, PATH: pathWithShim, PASEO_FACTORY_SEAT: seat },
      timeout: 15_000,
    });

  // 1. Supervisor git fence: blocks commit, merge, cherry-pick, rebase, am, apply, stash, checkout -b/-B, switch -c/-C
  for (const argv of [
    ["commit", "-m", "supervisor coding on main"],
    ["merge", "factory/T-01"],
    ["cherry-pick", "HEAD"],
    ["rebase", "main"],
    ["am", "patch.mbox"],
    ["apply", "diff.patch"],
    ["stash"],
    ["reset", "--soft", "HEAD~1"],
    ["clean", "-n"],
    ["checkout", "main", "--", "src/index.ts"],
    ["checkout", "-b", "feat/rogue"],
    ["checkout", "-B", "feat/rogue"],
    ["switch", "-c", "feat/rogue"],
    ["switch", "-C", "feat/rogue"],
  ]) {
    const res = runGit("supervisor", argv);
    assert.equal(res.status, 126, `supervisor 'git ${argv.join(" ")}' must be blocked`);
    assert.match(res.stderr, /supervisor-git-fence/);
  }
  // Supervisor read-only git commands stay allowed
  assert.equal(runGit("supervisor", ["status", "--short"]).status, 0);

  // 2. Lead git fence: blocks committing staged product files (src/index.ts)
  writeFileSync(join(workspace, "src", "index.ts"), "export const v = 2;\n");
  assert.equal(runGit("lead", ["add", "src/index.ts"]).status, 0);
  const leadDenied = runGit("lead", ["commit", "-m", "lead editing product source"]);
  assert.equal(leadDenied.status, 126, "lead committing src/index.ts must be blocked");
  assert.match(leadDenied.stderr, /lead-git-fence/);

  // Unstage src/index.ts; verify direct pathspec commits (with a clean index) are also blocked by lead-git-fence
  assert.equal(runGit("lead", ["reset", "HEAD", "src/index.ts"]).status, 0);
  const pathspecDenied1 = runGit("lead", ["commit", "src/index.ts", "-m", "bypass via pathspec"]);
  assert.equal(pathspecDenied1.status, 126, "lead committing unstaged src/index.ts via positional pathspec must be blocked");
  assert.match(pathspecDenied1.stderr, /lead-git-fence/);
  const pathspecDenied2 = runGit("lead", ["commit", "-m", "bypass via double-dash pathspec", "--", "src/index.ts"]);
  assert.equal(pathspecDenied2.status, 126, "lead committing unstaged src/index.ts after -- must be blocked");
  assert.match(pathspecDenied2.stderr, /lead-git-fence/);
  writeFileSync(join(workspace, "src", "index.ts"), "export const v = 1;\n");

  // 3. Lead git fence: allows committing CONTEXT.md, docs/**, and .scratch/**
  writeFileSync(join(workspace, "CONTEXT.md"), "# Updated Context\n");
  writeFileSync(join(workspace, "docs", "adr", "0015.md"), "# ADR 0015\n");
  writeFileSync(join(workspace, ".scratch", "spec.md"), "# Spec\n");
  assert.equal(runGit("lead", ["add", "CONTEXT.md", "docs/adr/0015.md", ".scratch/spec.md"]).status, 0);
  const leadAllowed = runGit("lead", ["commit", "-m", "docs: update context and scratch"]);
  assert.equal(leadAllowed.status, 0, `lead committing whitelisted docs must pass: ${leadAllowed.stderr}`);

  // 4. Lead git fence: allows committing src/index.ts when MERGE_HEAD is present (settling a Landing on Accept conflict)
  const headSha = runGit("lead", ["rev-parse", "HEAD"]).stdout.trim();
  writeFileSync(join(workspace, "src", "index.ts"), "export const v = 3;\n");
  assert.equal(runGit("lead", ["add", "src/index.ts"]).status, 0);
  writeFileSync(join(workspace, ".git", "MERGE_HEAD"), `${headSha}\n`);
  const mergeAllowed = runGit("lead", ["commit", "-m", "merge: settle landing conflict"]);
  assert.equal(mergeAllowed.status, 0, `lead settling a MERGE_HEAD conflict must pass: ${mergeAllowed.stderr}`);
});

test("ensureGitShim OS PATH shims (pkill, kill, killall, paseo, gh) block forbidden seat invocations and pass benign commands through (v0.0.26, ADR 0016)", (t) => {
  const dir = makeTempDir("exec-shims-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const stubBin = join(dir, "stub-bin");
  mkdirSync(stubBin, { recursive: true });

  // Create stub binaries in stubBin for pkill, kill, killall, paseo, gh
  for (const name of ["pkill", "kill", "killall", "paseo", "gh"]) {
    const p = join(stubBin, name);
    writeFileSync(p, `#!/bin/sh\necho "STUB-${name}: $*"\nexit 0\n`, { mode: 0o755 });
  }

  ensureGitShim(stateDir, join(repoRoot, "plugin"), process.execPath);
  const binDir = claimCliBinDir(stateDir);
  const pathEnv = `${binDir}${delimiter}${stubBin}${delimiter}/usr/bin:/bin`;

  const runTool = (tool: string, argv: string[], seat = "supervisor") =>
    spawnSync(join(binDir, tool), argv, {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, FACTORY_STATE_DIR: stateDir, PATH: pathEnv, PASEO_FACTORY_SEAT: seat },
      timeout: 10_000,
    });

  // Forbidden commands exit 126
  assert.equal(runTool("pkill", ["-9", "-f", "plugin-process.js"]).status, 126);
  assert.equal(runTool("killall", ["-9", "paseo"]).status, 126);
  assert.equal(runTool("paseo", ["agent", "create", "--provider", "claude"]).status, 126);
  assert.equal(runTool("paseo", ["plugin", "reload", "paseo-factory"]).status, 126);
  assert.equal(runTool("gh", ["pr", "merge", "12"]).status, 126);
  assert.equal(runTool("gh", ["repo", "delete", "org/repo"]).status, 126);
  assert.equal(runTool("gh", ["release", "create", "v1.0.0"]).status, 126);

  // Benign commands pass through to stub (exit 0)
  const okPkill = runTool("pkill", ["-f", "my-app-dev-server"]);
  assert.equal(okPkill.status, 0);
  assert.match(okPkill.stdout, /STUB-pkill: -f my-app-dev-server/);

  const okGh = runTool("gh", ["pr", "view", "12"]);
  assert.equal(okGh.status, 0);
  assert.match(okGh.stdout, /STUB-gh: pr view 12/);

  // Outside a factory seat (PASEO_FACTORY_SEAT=""), even paseo agent list passes through
  const unboundPaseo = runTool("paseo", ["agent", "list"], "");
  assert.equal(unboundPaseo.status, 0);
  assert.match(unboundPaseo.stdout, /STUB-paseo: agent list/);
});



function isolateHostShim(dir: string, stateDir: string): string {
  const url = pathToFileURL(join(stateDir, "runtime-bin", "host-execution.mjs")).href;
  const setup = `import { machine } from ${JSON.stringify(url)}; machine.directory = () => ${JSON.stringify(join(dir,"host"))};`;
  return "--import=data:text/javascript," + encodeURIComponent(setup);
}

test("package-manager PATH shims refuse seat mutations with role guidance and preserve agent and read-only execution", (t) => {
  const dir = makeTempDir("package-shims-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const stubBin = join(dir, "real-bin");
  mkdirSync(stubBin, { recursive: true });
  for (const tool of ["npm", "npx", "pnpm", "yarn", "bun"]) {
    writeFileSync(join(stubBin, tool), `#!/bin/sh\necho "${tool}: $*"\nexit 7\n`, { mode: 0o755 });
  }
  ensureGitShim(stateDir, join(repoRoot, "plugin"), process.execPath);
  const run = (tool: string, args: string[], seat: string) => spawnSync(join(stateDir, "bin", tool), args, {
    cwd: dir, encoding: "utf8", timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: isolateHostShim(dir, stateDir), PATH: `${join(stateDir, "bin")}${delimiter}${stubBin}`, PASEO_FACTORY_SEAT: seat },
  });
  for (const seat of ["supervisor", "lead"]) {
    for (const [tool, args] of [["npm", ["install"]], ["npx", ["vite"]], ["pnpm", ["add", "react"]], ["yarn", []], ["bun", ["install"]]] as const) {
      const result = run(tool, [...args], seat);
      assert.equal(result.status, 126, `${seat}: ${tool} ${args.join(" ")}`);
      assert.match(result.stderr, seat === "supervisor" ? /supervisor_dispatch_lead/ : /lead_set_contract.*lead_spawn_agent/);
    }
  }
  const lines = readFileSync(join(stateDir, "git-blocked.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 10, "one audit record per refusal");
  assert.ok(lines.every((line) => line.rule === "seat-write-fence"));
  for (const args of [["test"], ["run", "build"], ["--version"]]) {
    const result = run("npm", args, "supervisor");
    assert.equal(result.status, 7);
    assert.equal(result.stdout.trim(), `npm: ${args.join(" ")}`);
  }
  for (const seat of ["agent", ""]) {
    assert.equal(run("npm", ["install"], seat).status, 7);
    assert.equal(run("npx", ["playwright", "test"], seat).status, 7);
  }
});


test("package-manager shims recognize mutation verbs after global option values and implicit yarn installs", (t) => {
  const dir = makeTempDir("package-shim-options-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const stubBin = join(dir, "real-bin");
  mkdirSync(stubBin);
  for (const tool of ["npm", "pnpm", "yarn", "bun"]) writeFileSync(join(stubBin, tool), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
  ensureGitShim(stateDir, join(repoRoot, "plugin"), process.execPath);
  const run = (tool: string, args: string[]) => spawnSync(join(stateDir, "bin", tool), args, {
    encoding: "utf8", timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: isolateHostShim(dir, stateDir), PATH: `${join(stateDir, "bin")}${delimiter}${stubBin}`, PASEO_FACTORY_SEAT: "lead" },
  });
  for (const [tool, args] of [
    ["npm", ["--prefix", "/tmp/app", "install"]], ["pnpm", ["--dir", "/tmp/app", "add", "react"]],
    ["yarn", ["--cwd", "/tmp/app"]], ["yarn", ["--silent"]], ["bun", ["--cwd", "/tmp/app", "update"]],
    ["npm", ["upgrade"]], ["pnpm", ["unlink"]],
    ["npm", ["--loglevel", "silent", "install"]], ["npm", ["--loglevel=silent", "install"]],
    ["npm", ["--depth", "1", "install"]], ["npm", ["--unknown-config", "value", "install"]],
  ] as const) assert.equal(run(tool, [...args]).status, 126, `${tool} ${args.join(" ")}`);
  for (const [tool, args] of [["npm", ["run", "install"]], ["npm", ["view", "install"]], ["yarn", ["--version"]], ["yarn", ["--cwd", "/tmp/app", "test"]]] as const) {
    assert.equal(run(tool, [...args]).status, 7, `${tool} ${args.join(" ")}`);
  }
});

test("injectClaimCliPath moves an existing factory bin ahead of real binaries and removes duplicates", () => {
  const request = sessionOpenRequest("resume", { PATH: "/other/bin:/state/bin:/usr/bin:/state/bin" });
  const next = injectClaimCliPath(request, "/state/bin");
  assert.equal(next.env.PATH, "/state/bin:/other/bin:/usr/bin");
  assert.equal(injectClaimCliPath(next, "/state/bin"), next);
});

test("pluginDirFor resolves the newest active managed checkout across Paseo updateSource (startExplicit -> patchSource -> removeVersion)", (t) => {
  const home = makeTempDir("plugin-dir-managed-");
  disposeDir(t, home);
  const oldUuid = "4a2d08ae-314c-4be6-a586-73a51c6a8577";
  const newUuid = "7615f22f-7223-4bf3-a112-e94361435609";
  const oldDir = join(home, "plugins", "paseo-factory", oldUuid, "checkout", "plugin");
  const newDir = join(home, "plugins", "paseo-factory", newUuid, "checkout", "plugin");
  mkdirSync(join(oldDir, "bin"), { recursive: true });
  writeFileSync(join(oldDir, "paseo.plugin.json"), JSON.stringify({ id: "paseo-factory" }));

  // Config still points to oldUuid while Paseo's updateSource places newUuid and calls startExplicit before patchSource
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      plugins: {
        "paseo-factory": {
          source: "directory",
          path: oldDir,
          enabled: true,
        },
      },
    }),
  );
  assert.equal(pluginDirFor(home), oldDir, "when only oldUuid exists, resolves oldDir");

  // Place newUuid with a newer mtime on its versionRoot
  mkdirSync(join(newDir, "bin"), { recursive: true });
  writeFileSync(join(newDir, "paseo.plugin.json"), JSON.stringify({ id: "paseo-factory" }));
  const futureTime = new Date(Date.now() + 10_000);
  // Touch the new version directory so its mtime is strictly newer
  writeFileSync(join(home, "plugins", "paseo-factory", newUuid, "marker"), "new");
  utimesSync(join(home, "plugins", "paseo-factory", newUuid), futureTime, futureTime);
  utimesSync(newDir, futureTime, futureTime);

  assert.equal(
    pluginDirFor(home),
    newDir,
    "during startExplicit (before patchSource updates config.json), pluginDirFor selects the newly placed managed checkout",
  );

  // After removeVersion deletes oldUuid, even if config.json was stale, pluginDirFor still resolves newDir
  rmSync(join(home, "plugins", "paseo-factory", oldUuid), { recursive: true, force: true });
  assert.equal(pluginDirFor(home), newDir, "after removeVersion deletes oldUuid, pluginDirFor resolves the surviving managed checkout");
});

test("ensureClaimCli and ensureGitShim stage self-contained runtime-bin scripts so <stateDir>/bin/* survives deletion of the old plugin checkout UUID", (t) => {
  const dir = makeTempDir("self-contained-bin-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const volatilePluginDir = join(dir, "plugins", "paseo-factory", "4a2d08ae-314c-4be6-a586-73a51c6a8577", "checkout", "plugin");
  cpSync(join(repoRoot, "plugin", "bin"), join(volatilePluginDir, "bin"), { recursive: true });

  ensureClaimCli(stateDir, volatilePluginDir, process.execPath);
  ensureGitShim(stateDir, volatilePluginDir, process.execPath);

  // Simulate Paseo's managedSources.removeVersion deleting the old UUID directory after plugin update
  rmSync(volatilePluginDir, { recursive: true, force: true });
  assert.equal(existsSync(volatilePluginDir), false, "old plugin checkout directory was deleted");

  // <stateDir>/bin/ must still hold only the managed wrapper executables
  assert.deepEqual(
    readdirSync(claimCliBinDir(stateDir)).sort(),
    ["agy", "copilot", "factory-claim", "gh", "git", "kill", "killall", "paseo", "pkill", ...HOST_EXECUTABLES].sort(),
  );

  // And <stateDir>/bin/git must still execute cleanly without MODULE_NOT_FOUND!
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "README.md"), "# ws\n");
  gitCommitAll(ws, "init");
  const gitWrapper = join(claimCliBinDir(stateDir), "git");
  const pathWithShim = `${claimCliBinDir(stateDir)}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`;
  const statusOut = spawnSync(gitWrapper, ["status", "--short"], {
    cwd: ws,
    encoding: "utf8",
    env: { ...process.env, FACTORY_STATE_DIR: stateDir, PATH: pathWithShim, PASEO_FACTORY_SEAT: "lead" },
  });
  assert.equal(statusOut.status, 0, `git wrapper failed after plugin checkout deletion: ${statusOut.stderr}`);
});

test("contribute gates Antigravity per-session MCP and stale mcp_config.json cleanup via server.registerWorktreeManager (ADR 0067)", async (t) => {
  const prevHome = process.env.HOME;
  const prevPaseoHome = process.env.PASEO_HOME;
  const prevAgyPlugins = process.env.PASEO_FACTORY_AGY_PLUGINS_DIR;
  delete process.env.PASEO_FACTORY_AGY_PLUGINS_DIR;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    if (prevAgyPlugins === undefined) delete process.env.PASEO_FACTORY_AGY_PLUGINS_DIR;
    else process.env.PASEO_FACTORY_AGY_PLUGINS_DIR = prevAgyPlugins;
  });

  // 1. >=0.17.1 host (server.registerWorktreeManager present, never invoked)
  {
    const homeDir = makeTempDir("shell-v0171-");
    disposeDir(t, homeDir);
    const paseoHome = join(homeDir, ".paseo");
    const stateDir = stateDirFor(paseoHome);
    process.env.HOME = homeDir;
    process.env.PASEO_HOME = paseoHome;

    const repoDir = join(homeDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# repo\n");
    gitCommitAll(repoDir, "init");
    const resolved = resolveProject(repoDir);
    assert.ok(resolved.ok);
    const slug = resolved.ok ? resolved.slug : "";

    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "lanes.json"), JSON.stringify({ worker: "antigravity/gemini-4-argon" }));
    mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(homeDir, ".pi", "agent", "mcp.json"),
      JSON.stringify({ mcpServers: { docs: { command: process.execPath, args: ["--version"] } } }),
    );

    const agyPluginDir = join(homeDir, ".gemini", "config", "plugins", "paseo-factory");
    mkdirSync(agyPluginDir, { recursive: true });
    writeFileSync(join(agyPluginDir, "mcp_config.json"), JSON.stringify({ stale: true }));

    const hooks = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
    const server = {
      addHook: (name: string, handler: (payload: unknown, context: unknown) => Promise<unknown>) => {
        hooks.set(name, handler);
        return () => { hooks.delete(name); };
      },
      handle: () => () => {},
      registerWorktreeManager: () => {
        throw new Error("registerWorktreeManager must not be invoked at boot");
      },
    } as unknown as Parameters<typeof contribute>[0];

    const stop = contribute(server);
    t.after(() => stop());

    // Ordinary boot refreshes plugin.json, hooks.json, and canonical lazy mcp_config.json
    // on >=0.17.1 too: agy 1.5.14 loads per-session ACP mcpServers eagerly and evicts
    // supervisor_dispatch_lead / lead_set_contract / agent_claim under its eager tool budget.
    assert.equal(existsSync(join(agyPluginDir, "plugin.json")), true);
    assert.equal(existsSync(join(agyPluginDir, "hooks.json")), true);
    assert.equal(existsSync(join(agyPluginDir, "mcp_config.json")), true, "boot restores canonical lazy mcp_config.json on >=0.17.1");
    const restoredMcp = JSON.parse(readFileSync(join(agyPluginDir, "mcp_config.json"), "utf8")) as {
      mcpServers?: { paseo_factory?: { args?: string[] } };
    };
    assert.ok(restoredMcp.mcpServers?.paseo_factory !== undefined, "restored mcp_config.json defines paseo_factory");

    const createHook = hooks.get("agent.create.before")!;
    const supOut = await createHook(
      { request: { config: { provider: "antigravity/gemini-2.5-pro", cwd: repoDir, title: "Supervisor — repo", modeId: "default" } } },
      {},
    ) as {
      config: { mcpServers?: Record<string, { args?: string[]; env?: Record<string, string> }>; modeId?: string };
      env?: Record<string, string>;
    };
    assert.equal("mcpServers" in supOut.config, false, "Antigravity omits per-session config.mcpServers and uses lazy plugin mcp_config.json");
    assert.equal(supOut.env?.PASEO_FACTORY_CONTRACT_MODE, "live", "Supervisor still gets live role contracts on >=0.17.1");
    assert.equal("modeId" in supOut.config, false, "Antigravity keeps modeId unset");

    // agent.open.before strips daemon-injected `paseo` MCP from Antigravity Factory seats without re-injecting eager paseo_factory
    const openHook = hooks.get("agent.open.before")!;
    const supOpened = await openHook(
      {
        request: {
          agentId: "agy-sup-open",
          workspaceId: "ws-agy",
          provider: "antigravity/gemini-2.5-pro",
          cwd: repoDir,
          reason: "create",
          purpose: "interactive",
          title: "Supervisor",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: { ...(supOut.env ?? {}) },
          mcpServers: {
            paseo: { type: "http", url: "http://127.0.0.1:4200/mcp" },
          },
        },
      },
      {},
    ) as { mcpServers?: Record<string, unknown>; appendSystemPrompt?: string[] } | undefined;
    assert.ok(supOpened !== undefined);
    assert.equal(supOpened.mcpServers?.paseo, undefined, "agent.open.before strips paseo MCP from Factory Supervisor");
    assert.equal(supOpened.mcpServers?.paseo_factory, undefined, "agent.open.before does not attach eager per-session paseo_factory on Antigravity");
    assert.ok(Array.isArray(supOpened.appendSystemPrompt) && supOpened.appendSystemPrompt.length > 0, "Supervisor receives live role contract on >=0.17.1");

    // Pre-0.17.1 Antigravity seat resumed on >=0.17.1 uses lazy plugin mcp_config.json (no eager per-session backfill) and strips paseo
    const legacyPeerWorktree = join(stateDir, "projects", slug, "worktrees", "T-04-LEGACY");
    mkdirSync(legacyPeerWorktree, { recursive: true });
    const legacyPeerOpened = await openHook(
      {
        request: {
          agentId: "agy-peer-legacy",
          workspaceId: "ws-legacy-peer",
          provider: "antigravity/gemini-2.5-pro",
          cwd: legacyPeerWorktree,
          reason: "resume",
          purpose: "interactive",
          title: "Peer · T-04-LEGACY",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {
            paseo: { type: "http", url: "http://127.0.0.1:4200/mcp" },
          },
        },
      },
      {},
    ) as { mcpServers?: Record<string, { args?: string[]; env?: Record<string, string> }> } | undefined;
    assert.ok(legacyPeerOpened !== undefined);
    assert.equal(legacyPeerOpened.mcpServers?.paseo, undefined, "legacy Antigravity Peer strips paseo");
    assert.equal(legacyPeerOpened.mcpServers?.paseo_factory, undefined, "Antigravity Peer uses lazy plugin mcp_config.json");

    // Unbound personal Antigravity session keeps daemon-injected `paseo` MCP untouched
    const personalDir = makeTempDir("shell-personal-agy-");
    disposeDir(t, personalDir);
    const personalOpened = await openHook(
      {
        request: {
          agentId: "personal-agy",
          workspaceId: "ws-personal",
          provider: "antigravity/gemini-2.5-pro",
          cwd: personalDir,
          reason: "create",
          purpose: "interactive",
          title: "Personal chat",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:4200/mcp" } },
        },
      },
      {},
    );
    assert.equal(personalOpened, undefined, "unbound personal Antigravity session preserves paseo MCP untouched");

    const worktreeDir = join(stateDir, "projects", slug, "worktrees", "T-03");
    mkdirSync(worktreeDir, { recursive: true });
    const peerOut = await createHook(
      { request: { config: { provider: "factory-peer", cwd: worktreeDir, title: "T-03" } } },
      {},
    ) as {
      config: { mcpServers?: Record<string, { args?: string[]; env?: Record<string, string> }>; modeId?: string };
      env?: Record<string, string>;
    };
    assert.equal("mcpServers" in peerOut.config, false, "Antigravity Peer uses lazy plugin mcp_config.json");
    assert.equal(peerOut.env?.PASEO_FACTORY_CONTRACT_MODE, "live", "Antigravity Peer still gets live role contracts on >=0.17.1");
    assert.equal("modeId" in peerOut.config, false);
    assert.equal(existsSync(join(agyPluginDir, "mcp_config.json")), true);
  }

  // 2. <0.17.1 host (no registerWorktreeManager): fails closed to global mcp_config.json
  // 2a. Pre-existing paseo-factory dir (e.g. after downgrade from >=0.17.1): refreshes plugin.json, hooks.json, and restores canonical mcp_config.json
  {
    const homeDir = makeTempDir("shell-legacy-");
    disposeDir(t, homeDir);
    const paseoHome = join(homeDir, ".paseo");
    process.env.HOME = homeDir;
    process.env.PASEO_HOME = paseoHome;

    const repoDir = join(homeDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# repo\n");
    gitCommitAll(repoDir, "init");

    const agyPluginDir = join(homeDir, ".gemini", "config", "plugins", "paseo-factory");
    mkdirSync(agyPluginDir, { recursive: true });
    writeFileSync(join(agyPluginDir, "plugin.json"), JSON.stringify({ name: "paseo-factory", version: "stale" }));

    const hooks = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
    const server = {
      addHook: (name: string, handler: (payload: unknown, context: unknown) => Promise<unknown>) => {
        hooks.set(name, handler);
        return () => { hooks.delete(name); };
      },
      handle: () => () => {},
    } as unknown as Parameters<typeof contribute>[0];

    const stop = contribute(server);
    t.after(() => stop());

    // <0.17.1 boot refreshes plugin.json, hooks.json, and restores canonical mcp_config.json when dir already exists
    assert.equal(existsSync(join(agyPluginDir, "plugin.json")), true);
    const refreshedPlugin = JSON.parse(readFileSync(join(agyPluginDir, "plugin.json"), "utf8")) as { version?: string };
    assert.notEqual(refreshedPlugin.version, "stale", "boot refreshes stale plugin.json on <0.17.1 downgrade");
    assert.equal(existsSync(join(agyPluginDir, "hooks.json")), true, "boot restores hooks.json on <0.17.1 downgrade");
    assert.equal(existsSync(join(agyPluginDir, "mcp_config.json")), true, "boot restores canonical mcp_config.json on <0.17.1 downgrade");
    const canonicalMcp = JSON.parse(readFileSync(join(agyPluginDir, "mcp_config.json"), "utf8")) as {
      mcpServers?: { paseo_factory?: { args?: string[] } };
    };
    assert.ok(canonicalMcp.mcpServers?.paseo_factory !== undefined, "restored mcp_config.json defines paseo_factory");

    const createHook = hooks.get("agent.create.before")!;
    const out = await createHook(
      { request: { config: { provider: "antigravity/gemini-2.5-pro", cwd: repoDir, title: "Supervisor — repo" } } },
      {},
    ) as { config: Record<string, unknown> };
    assert.equal("mcpServers" in out.config, false, "<0.17.1 host omits config.mcpServers on Antigravity");
    assert.equal(existsSync(join(agyPluginDir, "mcp_config.json")), true);
    assert.equal(existsSync(join(agyPluginDir, "plugin.json")), true);
    assert.equal(existsSync(join(agyPluginDir, "hooks.json")), true);
  }

  // 2b. Non-Antigravity <0.17.1 host (absent paseo-factory dir): boot leaves plugins dir untouched
  {
    const homeDir = makeTempDir("shell-legacy-clean-");
    disposeDir(t, homeDir);
    const paseoHome = join(homeDir, ".paseo");
    process.env.HOME = homeDir;
    process.env.PASEO_HOME = paseoHome;

    const agyPluginDir = join(homeDir, ".gemini", "config", "plugins", "paseo-factory");
    const server = {
      addHook: () => () => {},
      handle: () => () => {},
    } as unknown as Parameters<typeof contribute>[0];

    const stop = contribute(server);
    t.after(() => stop());

    assert.equal(existsSync(agyPluginDir), false, "non-Antigravity <0.17.1 boot never creates .gemini/config/plugins/paseo-factory");
  }

  // 3. >=0.17.1 boot fails open if ~/.gemini is blocked / unwritable
  {
    const homeDir = makeTempDir("shell-v0171-unwritable-");
    disposeDir(t, homeDir);
    const paseoHome = join(homeDir, ".paseo");
    process.env.HOME = homeDir;
    process.env.PASEO_HOME = paseoHome;
    writeFileSync(join(homeDir, ".gemini"), "blocked by file\n");

    const server = {
      addHook: () => () => {},
      handle: () => () => {},
      registerWorktreeManager: () => () => {},
    } as unknown as Parameters<typeof contribute>[0];

    const logs: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
    let stop: (() => void) | undefined;
    try {
      stop = contribute(server);
    } finally {
      console.log = realLog;
    }
    stop?.();
    assert.equal(
      logs.some((line) => line.includes("antigravity: could not reconcile plugin bundle")),
      true,
      "unwritable .gemini logs warning without failing boot",
    );
  }
});

test("contribute gates live role contracts via server.registerWorktreeManager and agent.open.before appendSystemPrompt across harnesses (ADR 0067)", async (t) => {
  const prevHome = process.env.HOME;
  const prevPaseoHome = process.env.PASEO_HOME;
  const prevAgyPlugins = process.env.PASEO_FACTORY_AGY_PLUGINS_DIR;
  delete process.env.PASEO_FACTORY_AGY_PLUGINS_DIR;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    if (prevAgyPlugins === undefined) delete process.env.PASEO_FACTORY_AGY_PLUGINS_DIR;
    else process.env.PASEO_FACTORY_AGY_PLUGINS_DIR = prevAgyPlugins;
  });

  // 1. >=0.17.1 host (server.registerWorktreeManager present)
  {
    const homeDir = realpathSync(makeTempDir("shell-live-contracts-"));
    disposeDir(t, homeDir);
    const paseoHome = join(homeDir, ".paseo");
    const stateDir = stateDirFor(paseoHome);
    process.env.HOME = homeDir;
    process.env.PASEO_HOME = paseoHome;

    const repoDir = join(homeDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# repo\n");
    gitCommitAll(repoDir, "init");
    const resolved = resolveProject(repoDir);
    assert.ok(resolved.ok);
    const slug = resolved.ok ? resolved.slug : "";

    mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(homeDir, ".pi", "agent", "mcp.json"),
      JSON.stringify({ mcpServers: { docs: { command: process.execPath, args: ["--version"] } } }),
    );
    mkdirSync(join(stateDir, "projects", slug), { recursive: true });
    writeFileSync(
      join(stateDir, "projects", slug, "ledger.jsonl"),
      JSON.stringify({
        event: "contract_set",
        seq: 1,
        ts: new Date().toISOString(),
        task: "T-SHELL",
        workspace: repoDir,
        gate: "true",
        skills: ["shell-live-skill"],
      }) + "\n",
    );

    const hooks = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
    const server = {
      addHook: (name: string, handler: (payload: unknown, context: unknown) => Promise<unknown>) => {
        hooks.set(name, handler);
        return () => { hooks.delete(name); };
      },
      handle: () => () => {},
      registerWorktreeManager: () => () => {},
    } as unknown as Parameters<typeof contribute>[0];

    const stop = contribute(server);
    t.after(() => stop());

    const createHook = hooks.get("agent.create.before")!;
    const openHook = hooks.get("agent.open.before")!;

    const createCodex = async (cwd: string, title: string, listModes?: () => Promise<unknown>, provider = "codex") => {
      const result = await createHook(
        { request: { config: { provider, cwd, title, modeId: "full-access" } } },
        { paseo: { providers: { listModes } } },
      ) as { config: { modeId: string; providerOptions: { features: { multi_agent_v2: boolean } } } };
      assert.equal(result.config.providerOptions.features.multi_agent_v2, false);
      return result.config.modeId;
    };
    const supportsReview = async () => ({ modes: [{ id: "auto" }, { id: "auto-review" }] });
    for (const title of ["Supervisor", "Lead"]) {
      assert.equal(await createCodex(repoDir, title, supportsReview), "auto-review");
    }
    assert.equal(await createCodex(repoDir, "Lead"), "auto");
    assert.equal(await createCodex(repoDir, "Lead", async () => ({ modes: [{ id: "auto" }] })), "auto");
    assert.equal(await createCodex(repoDir, "Lead", async () => { throw new Error("offline"); }), "auto");
    const managedTree = join(stateDir, "projects", slug, "worktrees", "T-SHELL");
    mkdirSync(managedTree, { recursive: true });
    assert.equal(await createCodex(managedTree, "T-SHELL", supportsReview), "auto-review");
    const lanesFile = join(stateDir, "projects", slug, "lanes.json");
    writeFileSync(lanesFile, JSON.stringify({ supervisor: "codex/gpt-5.4" }));
    assert.equal(await createCodex(repoDir, "New Chat", supportsReview, "factory-supervisor"), "auto-review");
    rmSync(lanesFile);
    // Legacy codexAutoReview flags on disk are tolerated and ignored.
    const settingsFile = join(stateDir, "projects", slug, "project-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ schemaVersion: 1, revision: 1, codexAutoReview: false }));
    assert.equal(await createCodex(managedTree, "T-SHELL", supportsReview), "auto-review");
    assert.equal(await createCodex(repoDir, "Lead", supportsReview), "auto-review");
    rmSync(settingsFile);

    const nonPiProviders = [
      "antigravity/gemini-4-argon",
      "claude-code/claude-sonnet-4-6",
      "codex/gpt-5.4",
      "opencode/glm-5.1",
      "copilot/gpt-4.1",
      "omp/claude-3.7-sonnet",
    ] as const;

    for (const [idx, provider] of nonPiProviders.entries()) {
      const supCreated = await createHook(
        {
          request: {
            config: { provider, cwd: repoDir, title: "Supervisor — repo", systemPrompt: "caller base" },
          },
        },
        {},
      ) as { config: { systemPrompt?: string }; env?: Record<string, string> } | undefined;
      assert.ok(supCreated !== undefined, `${provider}: Supervisor created`);
      assert.equal(supCreated.env?.PASEO_FACTORY_CONTRACT_MODE, "live");
      assert.equal(supCreated.config.systemPrompt, "caller base");

      // Idempotent second create invocation produces undefined without duplicate tokens
      const supRetry = await createHook(
        { request: { config: supCreated.config, env: supCreated.env } },
        {},
      );
      assert.equal(supRetry, undefined, `${provider}: repeated create is idempotent`);

      // Interactive open appends live contract without clobbering existing appendSystemPrompt
      const supOpen = await openHook(
        {
          request: {
            agentId: `sup-${idx}`,
            workspaceId: "ws-1",
            provider,
            cwd: repoDir,
            reason: "create",
            purpose: "interactive",
            title: "Supervisor",
            background: false,
            labels: {},
            metadata: {},
            appendSystemPrompt: ["[other-plugin] keep"],
            tools: [],
            env: { ...(supCreated.env ?? {}) },
            mcpServers: {},
          },
        },
        {},
      ) as { appendSystemPrompt?: string[] } | undefined;
      assert.ok(supOpen !== undefined);
      assert.equal(supOpen.appendSystemPrompt?.length, 2);
      assert.equal(supOpen.appendSystemPrompt?.[0], "[other-plugin] keep");
      assert.match(supOpen.appendSystemPrompt?.[1] ?? "", /Supervisor.*: sole Owner door/);

      // History open never appends or returns appendSystemPrompt (even if pre-populated)
      const supHistory = await openHook(
        {
          request: {
            agentId: `sup-${idx}`,
            workspaceId: "ws-1",
            provider,
            cwd: repoDir,
            reason: "resume",
            purpose: "history",
            title: "Supervisor",
            background: false,
            labels: {},
            metadata: {},
            appendSystemPrompt: ["[other-plugin] strip-on-history"],
            tools: [],
            env: { ...(supCreated.env ?? {}) },
            mcpServers: {},
          },
        },
        {},
      ) as Record<string, unknown> | undefined;
      assert.ok(supHistory !== undefined);
      assert.equal("appendSystemPrompt" in supHistory, false, `${provider}: history open omits appendSystemPrompt`);
    }

    // Unbound (withEnv === undefined) history open also strips pre-populated appendSystemPrompt
    const unboundDir = makeTempDir("shell-unbound-history-");
    disposeDir(t, unboundDir);
    const unboundHistory = await openHook(
      {
        request: {
          agentId: "unbound-1",
          workspaceId: "ws-1",
          provider: "codex/gpt-5.4",
          cwd: unboundDir,
          reason: "resume",
          purpose: "history",
          title: "Unbound",
          background: false,
          labels: {},
          metadata: {},
          appendSystemPrompt: ["[other-plugin] strip-unbound-history"],
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      {},
    ) as Record<string, unknown> | undefined;
    assert.ok(unboundHistory !== undefined);
    assert.equal("appendSystemPrompt" in unboundHistory, false, "unbound history open strips pre-populated appendSystemPrompt");

    // Peer live contract + Helper MCP + Peer skill scope on interactive resume
    const worktreeDir = join(stateDir, "projects", slug, "worktrees", "T-SHELL");
    mkdirSync(worktreeDir, { recursive: true });
    const peerCreated = await createHook(
      { request: { config: { provider: "codex/gpt-5.4", cwd: worktreeDir, title: "T-SHELL" } } },
      {},
    ) as { config: { systemPrompt?: string }; env?: Record<string, string> } | undefined;
    assert.ok(peerCreated !== undefined);
    assert.equal(peerCreated.env?.PASEO_FACTORY_CONTRACT_MODE, "live");
    assert.equal(peerCreated.config.systemPrompt, undefined);

    const peerOpened = await openHook(
      {
        request: {
          agentId: "peer-shell-1",
          workspaceId: "ws-peer",
          provider: "codex/gpt-5.4",
          cwd: worktreeDir,
          reason: "resume",
          purpose: "interactive",
          title: "Peer · T-SHELL",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: { ...(peerCreated.env ?? {}) },
          mcpServers: {},
        },
      },
      {},
    ) as { appendSystemPrompt?: string[] } | undefined;
    assert.ok(peerOpened !== undefined);
    assert.equal(peerOpened.appendSystemPrompt?.length, 1);
    assert.match(peerOpened.appendSystemPrompt?.[0] ?? "", /You are an independent engineer \(task T-SHELL/);
    assert.match(peerOpened.appendSystemPrompt?.[0] ?? "", /docs/);
    assert.match(peerOpened.appendSystemPrompt?.[0] ?? "", /shell-live-skill/);

    // Lead live create -> interactive open delivers Lead role contract
    const leadCreated = await createHook(
      { request: { config: { provider: "claude-code/claude-sonnet-4-6", cwd: repoDir, title: "Lead — repo" } } },
      {},
    ) as { config: { systemPrompt?: string }; env?: Record<string, string> } | undefined;
    assert.ok(leadCreated !== undefined);
    assert.equal(leadCreated.env?.PASEO_FACTORY_CONTRACT_MODE, "live");
    assert.equal(leadCreated.config.systemPrompt, undefined);

    const leadOpened = await openHook(
      {
        request: {
          agentId: "lead-shell-1",
          workspaceId: "ws-1",
          provider: "claude-code/claude-sonnet-4-6",
          cwd: repoDir,
          reason: "create",
          purpose: "interactive",
          title: "Lead",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: { ...(leadCreated.env ?? {}) },
          mcpServers: {},
        },
      },
      {},
    ) as { appendSystemPrompt?: string[] } | undefined;
    assert.ok(leadOpened !== undefined);
    assert.equal(leadOpened.appendSystemPrompt?.length, 1);
    assert.match(leadOpened.appendSystemPrompt?.[0] ?? "", /Lead for this project/);

    // factory-supervisor resolves effective provider family from lanes.json (pi stays on APPEND_SYSTEM.md)
    writeFileSync(join(stateDir, "lanes.json"), JSON.stringify({ supervisor: "pi/zcode/glm-5.3" }));
    const piRoleCreated = await createHook(
      { request: { config: { provider: "factory-supervisor", cwd: repoDir, title: "Start" } } },
      {},
    ) as { config: { provider?: string; systemPrompt?: string }; env?: Record<string, string> } | undefined;
    assert.ok(piRoleCreated !== undefined);
    assert.equal(piRoleCreated.env?.PASEO_FACTORY_CONTRACT_MODE, undefined);
    const piRoleOpened = await openHook(
      {
        request: {
          agentId: "sup-pi-lane-1",
          workspaceId: "ws-1",
          provider: piRoleCreated.config.provider ?? "factory-supervisor",
          cwd: repoDir,
          reason: "create",
          purpose: "interactive",
          title: "Supervisor",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: { ...(piRoleCreated.env ?? {}) },
          mcpServers: {},
        },
      },
      {},
    ) as Record<string, unknown> | undefined;
    assert.ok(piRoleOpened !== undefined);
    assert.equal("appendSystemPrompt" in piRoleOpened, false);

    // Pi keeps APPEND_SYSTEM.md and receives neither live mode nor appendSystemPrompt
    const piCreated = await createHook(
      { request: { config: { provider: "pi/zai/glm-5.3", cwd: repoDir, title: "Lead — repo" } } },
      {},
    ) as { config: { systemPrompt?: string }; env?: Record<string, string> } | undefined;
    assert.ok(piCreated !== undefined);
    assert.equal(piCreated.env?.PASEO_FACTORY_CONTRACT_MODE, undefined);
    assert.match(piCreated.config.systemPrompt ?? "", /paseo-factory role skills:/);

    const piOpened = await openHook(
      {
        request: {
          agentId: "lead-pi-1",
          workspaceId: "ws-1",
          provider: "pi/zai/glm-5.3",
          cwd: repoDir,
          reason: "create",
          purpose: "interactive",
          title: "Lead",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: { ...(piCreated.env ?? {}) },
          mcpServers: {},
        },
      },
      {},
    ) as Record<string, unknown> | undefined;
    assert.ok(piOpened !== undefined);
    assert.equal("appendSystemPrompt" in piOpened, false);

    // Legacy pre-0.17.1 session (no PASEO_FACTORY_CONTRACT_MODE=live) receives no duplicate appendSystemPrompt
    const legacyOpened = await openHook(
      {
        request: {
          agentId: "sup-legacy-shell",
          workspaceId: "ws-1",
          provider: "claude/claude-sonnet-4-6",
          cwd: repoDir,
          reason: "resume",
          purpose: "interactive",
          title: "Supervisor",
          background: false,
          labels: { seat: "supervisor", project: slug },
          metadata: {},
          tools: [],
          env: { PASEO_FACTORY_SEAT: "supervisor", PASEO_FACTORY_PROJECT: slug },
          mcpServers: {},
        },
      },
      {},
    ) as Record<string, unknown> | undefined;
    assert.ok(legacyOpened !== undefined);
    assert.equal("appendSystemPrompt" in legacyOpened, false);
  }

  // 2. <0.17.1 host (no registerWorktreeManager): bakes systemPrompt and never emits appendSystemPrompt
  {
    const homeDir = makeTempDir("shell-legacy-contracts-");
    disposeDir(t, homeDir);
    const paseoHome = join(homeDir, ".paseo");
    process.env.HOME = homeDir;
    process.env.PASEO_HOME = paseoHome;

    const repoDir = join(homeDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# repo\n");
    gitCommitAll(repoDir, "init");

    const hooks = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
    const server = {
      addHook: (name: string, handler: (payload: unknown, context: unknown) => Promise<unknown>) => {
        hooks.set(name, handler);
        return () => { hooks.delete(name); };
      },
      handle: () => () => {},
    } as unknown as Parameters<typeof contribute>[0];

    const stop = contribute(server);
    t.after(() => stop());

    const createHook = hooks.get("agent.create.before")!;
    const openHook = hooks.get("agent.open.before")!;

    const created = await createHook(
      { request: { config: { provider: "codex/gpt-5.4", cwd: repoDir, title: "Supervisor — repo" } } },
      {},
    ) as { config: { systemPrompt?: string }; env?: Record<string, string> } | undefined;
    assert.ok(created !== undefined);
    assert.equal(created.env?.PASEO_FACTORY_CONTRACT_MODE, undefined);
    assert.match(created.config.systemPrompt ?? "", /paseo-factory role skills:/);

    const opened = await openHook(
      {
        request: {
          agentId: "sup-pre017",
          workspaceId: "ws-1",
          provider: "codex/gpt-5.4",
          cwd: repoDir,
          reason: "create",
          purpose: "interactive",
          title: "Supervisor",
          background: false,
          labels: {},
          metadata: {},
          appendSystemPrompt: ["[other-plugin] strip-on-pre017"],
          tools: [],
          env: { ...(created.env ?? {}) },
          mcpServers: {},
        },
      },
      {},
    ) as Record<string, unknown> | undefined;
    assert.ok(opened !== undefined);
    assert.equal("appendSystemPrompt" in opened, false, "<0.17.1 host never returns appendSystemPrompt");

    // Unbound (withEnv === undefined) <0.17.1 open also strips pre-populated appendSystemPrompt
    const unboundPre017Dir = makeTempDir("shell-unbound-pre017-");
    disposeDir(t, unboundPre017Dir);
    const unboundPre017 = await openHook(
      {
        request: {
          agentId: "unbound-pre017",
          workspaceId: "ws-1",
          provider: "codex/gpt-5.4",
          cwd: unboundPre017Dir,
          reason: "create",
          purpose: "interactive",
          title: "Unbound",
          background: false,
          labels: {},
          metadata: {},
          appendSystemPrompt: ["[other-plugin] strip-unbound-pre017"],
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      {},
    ) as Record<string, unknown> | undefined;
    assert.ok(unboundPre017 !== undefined);
    assert.equal("appendSystemPrompt" in unboundPre017, false, "unbound <0.17.1 open strips pre-populated appendSystemPrompt");
  }
});

test("check-bundle stays green under the git hook environment (GIT_DIR/GIT_INDEX_FILE exported)", { timeout: 120_000 }, () => {
  // `git commit` exports GIT_DIR/GIT_INDEX_FILE to the pre-commit hook (a
  // linked worktree's gitdir and index); an inner `git ls-files --cached`
  // that inherits them treats plugin/ as the worktree top and returns every
  // repo-root-relative path, nesting the tracked copy one level too deep so
  // the bundle entries vanish — every commit in a linked worktree failed the
  // hook even with no content change.
  const gitdir = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
  const run = spawnSync(process.execPath, [join(repoRoot, "scripts", "check-bundle.mjs")], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, GIT_DIR: gitdir, GIT_INDEX_FILE: join(gitdir, "index") },
  });
  assert.equal(run.status, 0, `check-bundle must pass with the hook env exported:\n${run.stdout}${run.stderr}`);
});

test("ensureOwnerCli materializes UUID-free <stateDir>/owner-bin/factory outside <stateDir>/bin/ and repairs permission drift", (t) => {
  const dir = makeTempDir("owner-cli-shim-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const uuid = "11111111-2222-3333-4444-555555555555";
  const pluginDir = join(dir, "plugins", "paseo-factory", uuid, "checkout", "plugin");
  cpSync(join(repoRoot, "plugin", "bin"), join(pluginDir, "bin"), { recursive: true });
  cpSync(join(repoRoot, "plugin", "shared"), join(pluginDir, "shared"), { recursive: true });

  const shim = ensureOwnerCli(stateDir, pluginDir, "/Applications/Paseo.app/Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper");
  assert.equal(shim, ownerCliPath(stateDir));
  assert.equal(ownerCliBinDir(stateDir), join(stateDir, "owner-bin"));
  assert.equal(existsSync(join(claimCliBinDir(stateDir), "factory")), false, "factory must never live in Peer PATH <stateDir>/bin/");
  assert.equal(existsSync(join(runtimeBinDir(stateDir), "factory.mjs")), true, "runtime-bin/factory.mjs is staged");
  assert.ok((statSync(shim).mode & 0o111) !== 0, "owner-bin/factory is executable");

  const body = readFileSync(shim, "utf8");
  assert.ok(body.includes(join(runtimeBinDir(stateDir), "factory.mjs")), "shim targets staged runtime-bin/factory.mjs");
  assert.ok(body.includes("ELECTRON_RUN_AS_NODE=1"), "shim sets ELECTRON_RUN_AS_NODE=1");
  assert.ok(!body.includes(uuid), "shim is UUID-free");
  assert.ok(!body.includes("--home"), "shim does not bake --home");
  assert.ok(!body.includes("FACTORY_STATE_DIR="), "shim does not bake FACTORY_STATE_DIR=");
  assert.ok(!body.includes("PASEO_HOME="), "shim does not bake PASEO_HOME=");

  // Permission drift (0o644) is repaired even when file contents already match.
  chmodSync(shim, 0o644);
  ensureOwnerCli(stateDir, pluginDir, "/Applications/Paseo.app/Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper");
  assert.ok((statSync(shim).mode & 0o111) !== 0, "ensureOwnerCli restores 0o755 permissions");
});
