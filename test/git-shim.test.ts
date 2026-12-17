import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createFactory } from "../src/factory.ts";
import { refuseGitArgv, refuseReleaseGhArgv, refuseReleaseGitArgv } from "../src/choke.ts";
import {
  refuseGitArgv as mirrorRefuseGitArgv,
  refuseReleaseGhArgv as mirrorRefuseReleaseGhArgv,
  refuseReleaseGitArgv as mirrorRefuseReleaseGitArgv,
} from "../plugin/bin/git-refusals.mjs";
import { ensureGitShim } from "../plugin/server/shell.ts";
import { disposeDir, gitCommitAll, gitCommitChanges, makeTempDir, repoRoot } from "./helpers.ts";
import { GIT_ARGV_CASES, RELEASE_GH_ARGV_CASES, RELEASE_GIT_ARGV_CASES } from "./choke-cases.ts";

/**
 * The git shim itself (`plugin/bin/git-shim.mjs`), hermetic: the "real git"
 * it passes through to is a stub script that records its argv and exits with a
 * scripted code — no daemon, no live git, no network. Plus the drift guard:
 * the plain-JS refusal mirror must answer the shared case table exactly as
 * `src/choke.ts` does.
 */

const shim = join(repoRoot, "plugin", "bin", "git-shim.mjs");
const REFUSAL_EXIT = 126;

interface Stage {
  dir: string;
  stateDir: string;
  workspace: string;
  fakeBin: string;
  /** Runs the shim with argv, in the workspace, with the fake bin on PATH. */
  run: (argv: string[]) => { status: number | null; stdout: string; stderr: string };
  logLines: () => unknown[];
}

/**
 * The stage: a state dir (the shim's log lands there), a workspace, and a
 * fakeBin holding the "real git" — an executable stub that appends its argv
 * to a file and exits 0 (or 7 with --exit-seven, to prove code passthrough).
 */
function stage(t: TestContext): Stage {
  const dir = makeTempDir("git-shim-test-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const workspace = join(dir, "ws");
  const fakeBin = join(dir, "fake-bin");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  const callsFile = join(dir, "stub-calls.log");
  const stub = join(fakeBin, "git");
  writeFileSync(
    stub,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${JSON.stringify(callsFile)}`,
      'if [ "$1" = "--exit-seven" ]; then exit 7; fi',
      "echo STUB-OK",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(stub, 0o755);
  const env = { ...process.env, FACTORY_STATE_DIR: stateDir, PATH: `${fakeBin}`, PASEO_AGENT_ID: "shim-test-agent" };
  return {
    dir,
    stateDir,
    workspace,
    fakeBin,
    run: (argv) => {
      const result = spawnSync(process.execPath, [shim, ...argv], { cwd: workspace, encoding: "utf8", env, timeout: 30_000 });
      return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    },
    logLines: () => {
      const path = join(stateDir, "git-blocked.log");
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8").trimEnd().split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
    },
  };
}

test("the plain-JS refusal mirror answers the shared table exactly as src/choke.ts does", () => {
  for (const { argv, rule } of GIT_ARGV_CASES) {
    const original = refuseGitArgv(argv);
    const mirror = mirrorRefuseGitArgv(argv);
    assert.equal(mirror?.rule ?? null, original?.rule ?? null, `"git ${argv.join(" ")}" — mirror and original disagree`);
    if (original !== undefined) {
      assert.equal(mirror?.reason, original.reason, `"git ${argv.join(" ")}" — mirror and original reasons disagree`);
    }
  }
});

test("a dangerous argv refuses pre-exec: exit 126, the refusal stderr, one log line", (t) => {
  const s = stage(t);
  const result = s.run(["push", "--force", "origin", "main"]);

  assert.equal(result.status, REFUSAL_EXIT, "the refusal exit is distinct from git's own 128 fatals");
  assert.match(result.stderr, /paseo-factory refused/);
  assert.match(result.stderr, /git:force-push/);
  assert.match(result.stderr, /nothing was executed/);

  const lines = s.logLines();
  assert.equal(lines.length, 1, "exactly one log line per refusal");
  const line = lines[0] as Record<string, string>;
  assert.equal(line.rule, "git:force-push");
  assert.equal(line.command, "git push --force origin main");
  assert.equal(line.cwd, realpathSync(s.workspace), "macOS resolves /var to /private/var — compare the real path");
  assert.equal(line.agent, "shim-test-agent");
  assert.match(line.id, /^[^-]+-[^-]+-/, "the line carries the ingestion dedupe id");
  assert.doesNotMatch(result.stderr, /STUB-OK/, "the real git stub never ran");
});

test("a benign argv passes through untouched: same argv at the real git, same exit code", (t) => {
  const s = stage(t);

  const ok = s.run(["status", "--short"]);
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /STUB-OK/);
  const calls = readFileSync(join(s.dir, "stub-calls.log"), "utf8").trimEnd().split("\n");
  assert.equal(calls.at(-1), "status --short", "the stub received the exact argv");
  assert.equal(s.logLines().length, 0, "no refusal, no log line");

  const failing = s.run(["--exit-seven", "push", "origin", "main"]);
  assert.equal(failing.status, 7, "the real git's exit code propagates through the shim");
  assert.equal(s.logLines().length, 0, "plain push never refuses");
});

test("the shim finds git by absolute fallback when PATH holds nothing but itself", (t) => {
  const s = stage(t);
  // The absolute fallbacks are real system paths (/opt/homebrew, /usr/local,
  // /usr/bin) — this machine and CI both carry /usr/bin/git. Prove the
  // fallback engaged by emptying PATH except the stub's own dir.
  const result = spawnSync(process.execPath, [shim, "--version"], {
    cwd: s.workspace,
    encoding: "utf8",
    env: { ...process.env, FACTORY_STATE_DIR: s.stateDir, PATH: join(s.dir, "empty-bin") },
    timeout: 30_000,
  });
  mkdirSync(join(s.dir, "empty-bin"), { recursive: true }); // created after, so PATH truly had nothing runnable
  assert.equal(result.status, 0, `a PATH with no git must still answer --version via the fallbacks: ${result.stderr}`);
  assert.match(result.stdout, /git version/);
});

test("the shim refuses to guess without FACTORY_STATE_DIR", () => {
  const result = spawnSync(process.execPath, [shim, "status"], {
    encoding: "utf8",
    env: { ...process.env, FACTORY_STATE_DIR: "", PATH: "/usr/bin:/bin" },
    timeout: 30_000,
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /FACTORY_STATE_DIR/);
});

test("two refusals append two independent lines — concurrent shims never interleave", (t) => {
  const s = stage(t);
  s.run(["reset", "--hard"]);
  s.run(["branch", "-D", "old"]);
  const lines = s.logLines() as Record<string, string>[];
  assert.deepEqual(lines.map((l) => l.rule), ["git:reset-hard", "git:branch-D"]);
  assert.notEqual(lines[0]!.id, lines[1]!.id);
});

test("the full refusal table refuses through the real shim, and nothing else does", (t) => {
  const s = stage(t);
  for (const { argv, rule } of GIT_ARGV_CASES) {
    rmSync(join(s.stateDir, "git-blocked.log"), { force: true });
    const result = s.run([...argv]);
    const lines = s.logLines() as Record<string, string>[];
    if (rule === null) {
      assert.equal(result.status, 0, `"git ${argv.join(" ")}" must pass through to the stub`);
      assert.equal(lines.length, 0, `"git ${argv.join(" ")}" writes no log line`);
    } else {
      assert.equal(result.status, REFUSAL_EXIT, `"git ${argv.join(" ")}" refuses at exec time`);
      assert.equal(lines.length, 1);
      assert.equal(lines[0]!.rule, rule, `"git ${argv.join(" ")}" refusal rule`);
    }
  }
});

test("through the generated wrapper, pass-through does not recurse into itself", (t) => {
  // The regression this pins: the wrapper execs the shim with argv[1] = the
  // script path, so the shim's own dir is NOT dirname(argv[1]) — it is the
  // wrapper's dir under FACTORY_STATE_DIR/bin. Without skipping it, the shim
  // resolves ITSELF as "real git" and recurses forever (found live: the
  // battery's control arm hung to its 60s timeout).
  const dir = makeTempDir("git-shim-recursion-test-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const stubBin = join(dir, "stub-bin");
  mkdirSync(stubBin, { recursive: true });
  const callsFile = join(dir, "stub-calls.log");
  const stub = join(stubBin, "git");
  writeFileSync(stub, `#!/bin/sh\necho STUB-OK\nprintf '%s\\n' "$*" >> ${JSON.stringify(callsFile)}\nexit 0\n`);
  chmodSync(stub, 0o755);
  ensureGitShim(stateDir, join(repoRoot, "plugin"), process.execPath);

  const result = spawnSync(join(stateDir, "bin", "git"), ["status", "--short"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: "--no-experimental-strip-types", PATH: `${join(stateDir, "bin")}${delimiter ?? ":"}${stubBin}` },
  });
  assert.equal(result.status, 0, `pass-through through the wrapper: ${result.stderr}`);
  assert.match(result.stdout ?? "", /STUB-OK/);
  assert.equal(readFileSync(callsFile, "utf8").trimEnd(), "status --short", "the stub — not the shim again — served the call");
});

test("the generated wrapper shape matches the claim CLI's law (shell wrapper, baked state dir)", (t) => {
  // Sanity on the generation contract tested further in shell.test.ts: the
  // shim must be reachable as plain `git` through a wrapper, which means the
  // shim itself never depends on cwd or a specific node — FACTORY_STATE_DIR
  // and argv are its whole world. Executed here through a wrapper literally
  // named `git` on a PATH, the way agents reach it.
  const dir = makeTempDir("git-shim-wrapper-test-");
  disposeDir(t, dir);
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const wrapper = join(binDir, "git");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 FACTORY_STATE_DIR=${JSON.stringify(join(dir, "state"))} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(shim)} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const refused = spawnSync(wrapper, ["clean", "-fd"], { env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin` }, encoding: "utf8" });
  assert.equal(refused.status, REFUSAL_EXIT, "the wrapper reaches the shim exactly as agents reach it");
  const lines = readFileSync(join(dir, "state", "git-blocked.log"), "utf8").trimEnd().split("\n");
  assert.equal((JSON.parse(lines[0]!) as Record<string, string>).rule, "git:clean-force");
});


test("installed agent git shim allows general code commits, fences AGENTS.md/CLAUDE.md/CONTEXT.md, and allows checkout/restore discard inside isolated Task worktrees (ADR 0028)", (t) => {
  const dir = makeTempDir("git-shim-scope-");
  disposeDir(t, dir);
  const workspace = join(dir, "ws");
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, "src", "main.ts"), "export const main = 1;\n");
  writeFileSync(join(workspace, "README.md"), "original\n");
  writeFileSync(join(workspace, "AGENTS.md"), "original rules\n");
  const base = gitCommitAll(workspace);
  const stateDir = join(dir, "state");
  const factory = createFactory({ stateDir });
  factory.setContract({ task: "GLOB", workspace, gate: "true", artifact: "src/main.ts", scope: ["src/**/*.ts"] });
  ensureGitShim(stateDir, join(repoRoot, "plugin"), process.execPath);
  const run = (args: string[], cwd = workspace) => spawnSync(join(stateDir, "bin", "git"), args, {
    cwd, encoding: "utf8", timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: "--no-experimental-strip-types", PASEO_FACTORY_SEAT: "agent", PASEO_FACTORY_TASK: "GLOB" },
  });

  // General code/doc files (even outside declared scope) commit cleanly without out-of-scope blocking (ADR 0028 §1)
  writeFileSync(join(workspace, "src", "main.ts"), "export const main = 2;\n");
  writeFileSync(join(workspace, "README.md"), "helper doc edit\n");
  execFileSync("git", ["add", "src/main.ts", "README.md"], { cwd: workspace });
  const allowedCodeCommit = run(["commit", "-m", "code and readme edit"]);
  assert.equal(allowedCodeCommit.status, 0, allowedCodeCommit.stderr);

  // Fenced memory files (AGENTS.md, CLAUDE.md, CONTEXT.md) are blocked unless explicitly in Contract.scope
  writeFileSync(join(workspace, "AGENTS.md"), "unauthorized memory edit\n");
  execFileSync("git", ["add", "AGENTS.md"], { cwd: workspace });
  const stagedMemory = run(["commit", "-m", "bad memory file"]);
  assert.equal(stagedMemory.status, 126, stagedMemory.stderr);
  assert.ok(stagedMemory.stderr.includes(`git restore --source=${base} -- AGENTS.md`), stagedMemory.stderr);
  assert.equal(run(["restore", `--source=${base}`, "--", "AGENTS.md"]).status, 0);
  const records = readFileSync(join(stateDir, "git-blocked.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.length, 1);
  assert.equal(records[0].rule, "memory-write-fenced");

  // Working-tree discard (git checkout -- / git restore) is refused on <project-root> but allowed inside isolated Task worktree (ADR 0028 §5)
  writeFileSync(join(workspace, "README.md"), "dirty on root\n");
  assert.equal(run(["checkout", "--", "README.md"], workspace).status, 126);
  execFileSync("git", ["restore", `--source=${base}`, "--", "README.md"], { cwd: workspace });

  const worktree = join(stateDir, "projects", "ws-slug", "worktrees", "GLOB");
  mkdirSync(join(stateDir, "projects", "ws-slug", "worktrees"), { recursive: true });
  execFileSync("git", ["worktree", "add", "-b", "factory/GLOB", worktree], { cwd: workspace, stdio: "pipe" });
  factory.requestSpawn({ task: "GLOB", provider: "claude", arity: 1, worktree });
  writeFileSync(join(worktree, "README.md"), "dirty in worktree\n");
  assert.equal(run(["checkout", "--", "README.md"], worktree).status, 0, "checkout -- allowed in isolated Task worktree");
  writeFileSync(join(worktree, "README.md"), "dirty in worktree 2\n");
  assert.equal(run(["restore", "README.md"], worktree).status, 0, "restore allowed in isolated Task worktree");
});

test("installed shim follows live worktree bindings through re-contract, replacement spawn, acceptance, and reset", (t) => {
  const dir = makeTempDir("git-shim-binding-");
  disposeDir(t, dir);
  const workspace = join(dir, "repo");
  const worktree = join(dir, "task");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "README.md"), "before\n");
  writeFileSync(join(workspace, "AGENTS.md"), "memory before\n");
  gitCommitAll(workspace);
  execFileSync("git", ["worktree", "add", "-b", "factory/BIND", worktree], { cwd: workspace, stdio: "pipe" });
  const stateDir = join(dir, "state");
  const factory = createFactory({ stateDir });
  const contract = () => factory.setContract({ task: "BIND", workspace, gate: "true", artifact: "README.md", scope: ["src"] });
  const spawn = (path?: string) => factory.requestSpawn({ task: "BIND", provider: "claude", arity: 1, ...(path ? { worktree: path } : {}) });
  contract();
  spawn(worktree);
  ensureGitShim(stateDir, join(repoRoot, "plugin"), process.execPath);
  writeFileSync(join(worktree, "AGENTS.md"), "staged fenced memory file\n");
  execFileSync("git", ["add", "AGENTS.md"], { cwd: worktree });
  const run = () => spawnSync(join(stateDir, "bin", "git"), ["commit", "--dry-run", "-m", "probe memory fence"], {
    cwd: worktree, encoding: "utf8", timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: "--no-experimental-strip-types", PASEO_FACTORY_SEAT: "agent", PASEO_FACTORY_TASK: "BIND" },
  });
  const expectStatus = (status: number, message: string) => {
    const result = run();
    assert.equal(result.status, status, `${message}: ${result.stderr}`);
  };
  contract();
  expectStatus(126, "re-contract inherits a surviving historical worktree");
  spawn();
  expectStatus(0, "a new spawn without worktree supersedes the historical binding");
  contract();
  expectStatus(0, "another re-contract cannot resurrect the superseded worktree");
  spawn(worktree);
  factory.ledger.append({ event: "attempt_accepted", task: "BIND", attempt: 1, landing: "pending-conflict" });
  expectStatus(126, "pending landing keeps the memory fence live");
  factory.ledger.append({ event: "attempt_accepted", task: "BIND", attempt: 1, landing: "landed" });
  expectStatus(0, "settled acceptance retires the binding");
  factory.resetProject(workspace);
  contract();
  expectStatus(0, "project reset discards historical worktrees");
});

test("the agent git shim refuses git commit inside a read-only disposition's Task worktree (ADR 0053 §3, ticket 05) — exit 126, one git-blocked.log line, reads and engineer commits pass", (t) => {
  const dir = makeTempDir("git-shim-readonly-");
  disposeDir(t, dir);
  const workspace = join(dir, "repo");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "README.md"), "original\n");
  const base = gitCommitAll(workspace);
  const stateDir = join(dir, "state");
  const factory = createFactory({ stateDir });
  const worktree = join(stateDir, "projects", "repo-slug", "worktrees", "RO-1");
  mkdirSync(join(stateDir, "projects", "repo-slug", "worktrees"), { recursive: true });
  execFileSync("git", ["worktree", "add", "-b", "factory/RO-1", worktree], { cwd: workspace, stdio: "pipe" });
  ensureGitShim(stateDir, join(repoRoot, "plugin"), process.execPath);
  const run = (args: string[]) => spawnSync(join(stateDir, "bin", "git"), args, {
    cwd: worktree, encoding: "utf8", timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: "--no-experimental-strip-types", PASEO_FACTORY_SEAT: "agent", PASEO_FACTORY_TASK: "RO-1" },
  });

  // A scout Contract with a live spawn binding over the worktree — no
  // artifact since ADR 0054 §1 (a read-only deliverable is the handoff).
  factory.setContract({ task: "RO-1", workspace, gate: "true", disposition: "scout" });
  factory.requestSpawn({ task: "RO-1", provider: "claude", arity: 1, worktree });
  writeFileSync(join(worktree, "README.md"), "an uncommitted recon edit\n");
  execFileSync("git", ["add", "README.md"], { cwd: worktree });
  const blocked = run(["commit", "-m", "recon should never commit"]);
  assert.equal(blocked.status, 126, `the read-only commit refuses pre-exec: ${blocked.stderr}`);
  assert.match(blocked.stderr, /read-only-disposition-fence/);
  assert.match(blocked.stderr, /scout/);
  assert.doesNotMatch(blocked.stdout, /STUB-OK/, "nothing was executed");
  const records = readFileSync(join(stateDir, "git-blocked.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.length, 1, "exactly one git-blocked.log line");
  assert.equal(records[0].rule, "read-only-disposition-fence");
  assert.equal(records[0].command, "git commit -m recon should never commit");

  // Reads never deny — a Scout's recon vocabulary stays fully legal.
  assert.equal(run(["status", "--short"]).status, 0, "git status passes");
  assert.equal(run(["diff"]).status, 0, "git diff passes");
  assert.equal(run(["log", "--oneline", "-1"]).status, 0, "git log passes");

  // The other read-only dispositions refuse identically; engineer (and an
  // omitted disposition) commits exactly as before — the fence adds no new
  // denial for writers.
  for (const disposition of ["architect", "reviewer"] as const) {
    factory.setContract({ task: "RO-1", workspace, gate: "true", disposition });
    const refused = run(["commit", "-m", `${disposition} boundary work`]);
    assert.equal(refused.status, 126, `${disposition} — commit refuses`);
    assert.match(refused.stderr, /read-only-disposition-fence/);
  }
  factory.setContract({ task: "RO-1", workspace, gate: "true", artifact: "README.md", disposition: "engineer" });
  const engineer = run(["commit", "-m", "engineer delivery"]);
  assert.equal(engineer.status, 0, `an engineer commit passes untouched: ${engineer.stderr}`);
  writeFileSync(join(worktree, "README.md"), "a second delivery\n");
  execFileSync("git", ["add", "README.md"], { cwd: worktree });
  factory.setContract({ task: "RO-1", workspace, gate: "true", artifact: "README.md" });
  const omitted = run(["commit", "-m", "default engineer delivery"]);
  assert.equal(omitted.status, 0, `an omitted disposition (the engineer default) commits untouched: ${omitted.stderr}`);

  // Only the three read-only refusals logged — the two engineer commits added none.
  const allRecords = readFileSync(join(stateDir, "git-blocked.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(allRecords.length, 3, "scout + architect + reviewer refusals, nothing else");
});

test("release-fence mirror matches src/choke.ts, blocks fenced git spellings for seats/correlations, allows tag listing, and lets operators (no seat env) pass", (t) => {
  for (const { argv, rule } of RELEASE_GIT_ARGV_CASES) {
    const original = refuseReleaseGitArgv(argv);
    const mirror = mirrorRefuseReleaseGitArgv(argv);
    assert.equal(mirror?.rule ?? null, rule, `release git table ${argv.join(" ")}`);
    assert.equal(mirror?.rule ?? null, original?.rule ?? null, `mirror disagrees on git ${argv.join(" ")}`);
  }
  for (const { argv, rule } of RELEASE_GH_ARGV_CASES) {
    const original = refuseReleaseGhArgv(argv);
    const mirror = mirrorRefuseReleaseGhArgv(argv);
    assert.equal(mirror?.rule ?? null, rule, `release gh table ${argv.join(" ")}`);
    assert.equal(mirror?.rule ?? null, original?.rule ?? null, `mirror disagrees on gh ${argv.join(" ")}`);
    assert.equal(mirror?.reason ?? null, original?.reason ?? null, `mirror reason disagrees on gh ${argv.join(" ")}`);
    if (rule !== null) {
      assert.match(original?.reason ?? "", /\(release-fence\)/);
      assert.match(original?.reason ?? "", /supervisor_setup_factory/);
      assert.match(original?.reason ?? "", /publish_github_private/);
      assert.match(original?.reason ?? "", /connect_github_origin/);
    }
  }

  const s = stage(t);
  const runWithSeat = (argv: string[], extraEnv: Record<string, string>) =>
    spawnSync(process.execPath, [shim, ...argv], {
      cwd: s.workspace,
      encoding: "utf8",
      env: { ...process.env, FACTORY_STATE_DIR: s.stateDir, PATH: s.fakeBin, ...extraEnv },
      timeout: 30_000,
    });

  for (const extraEnv of [
    { PASEO_FACTORY_SEAT: "supervisor" },
    { PASEO_FACTORY_SEAT: "lead" },
    { PASEO_FACTORY_SEAT: "agent" },
    { PASEO_FACTORY_CORRELATION: "cor_test_123" },
  ] as Record<string, string>[]) {
    for (const { argv, rule } of RELEASE_GIT_ARGV_CASES) {
      rmSync(join(s.stateDir, "git-blocked.log"), { force: true });
      const res = runWithSeat([...argv], extraEnv);
      if (rule === null) {
        assert.equal(res.status, 0, `${JSON.stringify(extraEnv)}: git ${argv.join(" ")} must pass: ${res.stderr}`);
        assert.equal(s.logLines().length, 0);
      } else {
        assert.equal(res.status, REFUSAL_EXIT, `${JSON.stringify(extraEnv)}: git ${argv.join(" ")} must refuse`);
        assert.match(res.stderr, /release-fence/);
        const lines = s.logLines() as Record<string, string>[];
        assert.equal(lines.length, 1);
        assert.equal(lines[0]!.rule, "release-fence");
      }
    }
  }

  // Operator (no seat env, no correlation env) passes every release-fence command through.
  for (const argv of [
    ["push", "origin", "main"],
    ["tag", "v0.14.0"],
    ["tag", "-a", "v0.14.0", "-m", "rel"],
    ["tag", "-d", "v0.14.0"],
  ]) {
    rmSync(join(s.stateDir, "git-blocked.log"), { force: true });
    const res = runWithSeat(argv, { PASEO_FACTORY_SEAT: "", PASEO_FACTORY_CORRELATION: "" });
    assert.equal(res.status, 0, `operator git ${argv.join(" ")} must pass: ${res.stderr}`);
    assert.equal(s.logLines().length, 0);
  }
});
