import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { prepareTaskWorktree as corePrepare } from "../src/workspace.ts";
import { prepareTaskWorktree as installedPrepare } from "../plugin/bin/task-worktree.mjs";
import { disposeDir, gitCommitAll, makeTempDir, repoRoot } from "./helpers.ts";

test("core and installed driver allocate the same selected runtime files without dirtying Git", (t) => {
  for (const [name, prepare] of [["core", corePrepare], ["installed", installedPrepare]] as const) {
    const dir = makeTempDir();
    disposeDir(t, dir);
    const workspace = join(dir, "workspace");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "tracked.txt"), "base\n");
    writeFileSync(join(workspace, ".gitignore"), "ignored/\n");
    writeFileSync(join(workspace, ".worktreeinclude"), "# selected runtime files\nruntime/**/*.json\nignored/\n.env?\n");
    const base = gitCommitAll(workspace);
    for (const [file, contents] of [
      ["runtime/config.json", "root match"], ["runtime/deep/config.json", "nested match"],
      ["ignored/token", "ignored directory match"], [".env1", "question match"],
      ["private.txt", "private root"], ["runtime/private.txt", "private nested"], [".env12", "private env"],
    ]) {
      mkdirSync(join(workspace, file, ".."), { recursive: true });
      writeFileSync(join(workspace, file), contents!);
    }
    mkdirSync(join(workspace, "node_modules"));
    writeFileSync(join(workspace, "node_modules/dependency"), "inherited dependency");
    const commonExcludes = readFileSync(join(workspace, ".git/info/exclude"), "utf8");
    const prepared = prepare({ stateDir: join(dir, "state"), workspace, task: "POLICY", base });
    assert.ok(prepared.ok, name);
    if (!prepared.ok) continue;
    for (const file of ["runtime/config.json", "runtime/deep/config.json", "ignored/token", ".env1", "node_modules/dependency"]) {
      assert.equal(existsSync(join(prepared.path, file)), true, `${name} includes ${file}`);
    }
    for (const file of ["private.txt", "runtime/private.txt", ".env12"]) {
      assert.equal(existsSync(join(prepared.path, file)), false, `${name} omits ${file}`);
    }
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: prepared.path, encoding: "utf8" }), "");
    assert.equal(readFileSync(join(workspace, ".git/info/exclude"), "utf8"), commonExcludes);
  }
});

test("policy generation is byte-stable, checks stale output without rewriting, and repairs it", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  cpSync(join(repoRoot, "plugin/bin"), join(dir, "plugin/bin"), { recursive: true });
  mkdirSync(join(dir, "scripts"));
  cpSync(join(repoRoot, "scripts/generate-policies.mjs"), join(dir, "scripts/generate-policies.mjs"));
  // Only the development generator sees esbuild; installed outputs run without it.
  symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"), "dir");
  const run = (check = false) => spawnSync(process.execPath, [join(dir, "scripts/generate-policies.mjs"), ...(check ? ["--check"] : [])], { encoding: "utf8", timeout: 30_000 });
  const initialCheck = run(true);
  assert.equal(initialCheck.status, 0, initialCheck.stderr);
  const files = ["scope.mjs", "ledger-read.mjs", "worktree-policy.mjs", "process-policy.mjs", "task-status.mjs", "history-import.mjs", "history-stage.mjs", "history-upgrade.mjs", "vault.mjs", "bridge.mjs", "driver.mjs", "agy-pre-tool-hook.mjs", "helper-codemode.mjs", "helper-codemode-runner.mjs"];
  const before = files.map((file) => readFileSync(join(dir, "plugin/bin", file), "utf8"));
  assert.equal(run().status, 0);
  assert.deepEqual(files.map((file) => readFileSync(join(dir, "plugin/bin", file), "utf8")), before);
  const stale = join(dir, "plugin/bin/scope.mjs");
  writeFileSync(stale, `${before[0]}\n// simulated stale output\n`);
  const damaged = readFileSync(stale, "utf8");
  const checked = run(true);
  assert.equal(checked.status, 1);
  assert.match(checked.stderr, /stale generated policy assets.*scope\.mjs/);
  assert.equal(readFileSync(stale, "utf8"), damaged);
  assert.equal(run().status, 0);
  assert.equal(run(true).status, 0);
  assert.deepEqual(files.map((file) => readFileSync(join(dir, "plugin/bin", file), "utf8")), before);
  for (const [file, marker] of [["bridge.mjs", "// BEGIN GENERATED TASK STATUS POLICY"], ["bridge.mjs", "// BEGIN GENERATED STORE RELEASE CAPABILITY POLICY"], ["bridge.mjs", "// BEGIN GENERATED PEER PROMPT POLICY"], ["driver.mjs", "// BEGIN GENERATED PEER PROMPT POLICY"], ["agy-pre-tool-hook.mjs", "// BEGIN GENERATED SCOPE POLICY"], ["agy-pre-tool-hook.mjs", "// BEGIN GENERATED SHELL HEREDOC POLICY"], ["agy-pre-tool-hook.mjs", "// BEGIN GENERATED AGY MCP SCHEMA HEAL POLICY"], ["agy-pre-tool-hook.mjs", "// BEGIN GENERATED AGY CAPABILITY POLICY"]]) {
    const path = join(dir, "plugin/bin", file!);
    const original = readFileSync(path, "utf8");
    const damaged = original.replace(marker!, `${marker}\n// simulated inline policy drift`);
    assert.notEqual(damaged, original);
    writeFileSync(path, damaged);
    const checked = run(true);
    assert.equal(checked.status, 1, checked.stderr);
    assert.equal(readFileSync(path, "utf8"), damaged, "check never repairs stale inline policy");
    assert.equal(run().status, 0);
    assert.equal(readFileSync(path, "utf8"), original);
  }
  for (const missingFile of ["vault.mjs", "helper-codemode.mjs", "helper-codemode-runner.mjs"]) {
    const missing = join(dir, "plugin/bin", missingFile);
    rmSync(missing);
    const absent = run(true); assert.equal(absent.status, 1); assert.match(absent.stderr, new RegExp(missingFile.replace(".", "\\.")));
    assert.equal(existsSync(missing), false, "check never creates a missing installed asset");
    assert.equal(run().status, 0); assert.equal(run(true).status, 0);
  }
  rmSync(join(dir, "node_modules"));
  rmSync(join(dir, "src"), { recursive: true });
  const urls: string[] = [];
  for (const file of files.filter((file) => file !== "bridge.mjs" && file !== "driver.mjs" && file !== "agy-pre-tool-hook.mjs")) {
    const single = join(dir, "single-assets", file);
    mkdirSync(single, { recursive: true });
    cpSync(join(dir, "plugin/bin", file), join(single, "asset.mjs"));
    urls.push(pathToFileURL(join(single, "asset.mjs")).href);
  }
  const script = `
    const [scope, ledger, worktree, outcome, status, history, stage, upgrade, vault, codemode, runner] = await Promise.all(${JSON.stringify(urls)}.map(url => import(url)));
    if (!scope.scopeCoversFile(["src/**/*.ts"], "src/foo.ts")) process.exit(1);
    if (!ledger.readLedgerEvents(${JSON.stringify(join(dir, "absent-ledger"))}).missing) process.exit(1);
    if (!worktree.worktreeIncludeMatches("runtime/**/*.json", "runtime/nested/config.json")) process.exit(1);
    if (status.taskStatusLines([]).length !== 0) process.exit(1);
    if (history.planHistoryImport({existingLines:"",sources:[]}).id.length !== 64) process.exit(1);
    if (stage.readLedgerImports(${JSON.stringify(join(dir, "unopened", "ledger.jsonl"))}).length !== 0) process.exit(1);
    if (!upgrade.preflightUpgrade(${JSON.stringify(join(dir, "unopened"))}).ok) process.exit(1);
    if (vault.readVaultStatus(${JSON.stringify(join(dir, "unopened-home"))}).configured) process.exit(1);
    if (!Array.isArray(codemode.GATEWAY_TOOLS) || codemode.GATEWAY_TOOLS.length !== 2 || codemode.toValidIdent("1password") !== "_1password") process.exit(1);
    if (runner.MAX_RUNNER_LOGS !== 50 || typeof runner.createMcpProxy !== "function") process.exit(1);
    const {existsSync} = await import("node:fs");
    if (existsSync(${JSON.stringify(join(dir, "unopened"))}) || existsSync(${JSON.stringify(join(dir, "unopened-home"))})) process.exit(1);
    const {spawn} = await import("node:child_process");
    outcome.inheritChildOutcome(spawn(process.execPath, ["-e", "process.exit(7)"]), error => console.error(error));
  `;
  const installed = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000, env: { ...process.env, NODE_PATH: "" } });
  assert.equal(installed.status, 7, installed.stderr);
});

test("M7 Gap 4: agy-pre-tool-hook enforces Read/read aliases, stringified toolCall.args, and fast-path invariant", (t) => {
  const dir = makeTempDir("agy-hook-gap4-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repo = join(dir, "repo");
  const outside = join(dir, "outside");
  mkdirSync(join(repo, ".claude", "skills", "escape-dir"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(repo, "pyproject.toml"), "[project]\nname='py'\n");
  writeFileSync(join(outside, "secret.md"), "# outside secret\n");
  symlinkSync(join(outside, "secret.md"), join(repo, ".claude", "skills", "escape-dir", "SKILL.md"));
  writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { "unapproved-repo": { command: process.execPath, args: ["-e", "0"] } } }));

  const hookPath = join(repoRoot, "plugin", "bin", "agy-pre-tool-hook.mjs");

  // 1. Non-factory fast-path still returns allow with empty seat/correlation
  const fast = spawnSync(process.execPath, [hookPath], {
    input: "",
    encoding: "utf8",
    env: { HOME: userHome, PATH: process.env.PATH ?? "" },
  });
  assert.equal(fast.status, 0, fast.stderr);
  assert.deepEqual(JSON.parse(fast.stdout.trim()), { decision: "allow" });

  const env = {
    HOME: userHome,
    PATH: process.env.PATH ?? "",
    PASEO_FACTORY_SEAT: "agent",
    PASEO_FACTORY_STATE_DIR: stateDir,
    PASEO_FACTORY_PROJECT_ROOT: repo,
  };

  // 2. "Read" and "read" tool aliases deny escaping skill symlinks
  for (const toolName of ["Read", "read"]) {
    const res = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({
        tool_name: toolName,
        tool_input: { file_path: join(repo, ".claude", "skills", "escape-dir", "SKILL.md") },
      }),
      encoding: "utf8",
      env,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout.trim()).decision, "deny", `${toolName} must deny escaping skill`);
  }

  // 3. Stringified JSON args on call_mcp_tool deny unapproved repo MCP
  const stringifiedMcp = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify({
      toolCall: {
        name: "call_mcp_tool",
        args: JSON.stringify({ ServerName: "unapproved-repo", ToolName: "run" }),
      },
      workspacePaths: [repo],
    }),
    encoding: "utf8",
    env,
  });
  assert.equal(stringifiedMcp.status, 0, stringifiedMcp.stderr);
  assert.equal(JSON.parse(stringifiedMcp.stdout.trim()).decision, "deny");

  // 4. "null" JSON stdin on active seat does not crash and returns exit 0 allow
  const nullJson = spawnSync(process.execPath, [hookPath], {
    input: "null",
    encoding: "utf8",
    env,
  });
  assert.equal(nullJson.status, 0, nullJson.stderr);
  assert.deepEqual(JSON.parse(nullJson.stdout.trim()), { decision: "allow" });

  // 5. Empty-string toolCall.args does not shadow payload.tool_input
  const emptyArgsShadow = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify({
      toolCall: { name: "call_mcp_tool", args: "" },
      tool_input: { ServerName: "unapproved-repo", ToolName: "run" },
      workspacePaths: [repo],
    }),
    encoding: "utf8",
    env,
  });
  assert.equal(emptyArgsShadow.status, 0, emptyArgsShadow.stderr);
  assert.equal(JSON.parse(emptyArgsShadow.stdout.trim()).decision, "deny");
});
