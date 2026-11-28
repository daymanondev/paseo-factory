import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  agentFate,
  contractFromLedger,
  createTaskAgent,
  driverSpawnRequest,
  effectiveCreateLane,
  GRACE_MS,
  leadDecision,
  MAX_ATTEMPTS,
  observeTasks,
  postSpawnLife,
  prepareWorkspace,
  readDriverLedger,
  RE_STALL_MS,
  renderBrief,
  renderRunBanner,
  repokeText,
  splitProvider,
  taskOutcome,
  verdictOfThisRun,
  idleIsFinish,
  supersededRun,
} from "../plugin/bin/driver.mjs";
import { prepareTaskWorkspace, prepareTaskWorktree, parseTaskWorktreePath } from "../plugin/bin/task-worktree.mjs";
import { resolveProject } from "../plugin/bin/project.mjs";
import { lanesPath, projectLanesPath, resolveRunProvider, saveLanes } from "../plugin/bin/lanes-config.mjs";
import { copyFixture, disposeDir, gitCommitAll, gitCommitChanges, makeTempDir, repoRoot } from "./helpers.ts";
import { awaitReply, submit } from "../plugin/bin/spool-client.mjs";

/**
 * `factory run`'s driver — the pure pieces, plus (v0.0.10) the Lead rider's
 * loop wiring against a fake snapshot lane and the REAL spool+factory: the
 * re-poke's one-spend law and the needs-human line are proven through the
 * plugin's own request handling, never a mock of it. The daemon-RPC half
 * (hello, agent.create, snapshot polling) is exercised end to end on the
 * trial home by ticket 04's live runs, not here: a fake daemon would need a
 * WebSocket server, and the zero-dep law keeps one out of the CLIs' world.
 */

test("renderBrief bakes the task and the driver's PATH into the runbook template, verbatim otherwise", () => {
  const brief = renderBrief("live05-driver", "/custom/bin:/usr/bin");

  assert.ok(brief.includes("Do the assigned work on branch `live05-driver`."), "keeps canonical branch header");
  assert.ok(brief.includes("fast slice checks during TDD (never pre-run the full cumulative Gate)"), "instructs slice checks rather than pre-running the full Gate");
  assert.ok(brief.includes("`factory-claim --task live05-driver --sha <sha>`"));
  assert.ok(brief.includes("end your turn immediately once `queued`"));
  assert.ok(brief.includes("If the result is RED: read the note line, fix, make a NEW commit, claim"));
  assert.ok(brief.includes("Never edit tests just to make them green."));
  assert.ok(brief.includes('export\nPATH="/custom/bin:/usr/bin" first.'), "the PATH-export line carries the baked value, not the runbook's hardcoded nvm path");
  assert.ok(!brief.includes("v24.21.0"), "the hardcoded nvm wart is gone");
  assert.ok(!brief.includes("<branch>") && !brief.includes("<task-id>") && !brief.includes("<path>"), "no placeholder survives");
});

test("renderBrief carries the contract's description ahead of the fixed body (the description-slot rider)", () => {
  const withDescription = renderBrief("live06-a", "/custom/bin", "Extract the duplicated ledger read into a shared sibling, plugin/bin/ledger-read.mjs.");
  assert.ok(
    withDescription.startsWith("Task: Extract the duplicated ledger read into a shared sibling, plugin/bin/ledger-read.mjs.\n\n"),
    "the assignment rides first, the fixed body follows unchanged",
  );
  assert.ok(withDescription.includes("Do the assigned work on branch `live06-a`."), "the fixed body is intact below the header");

  // No description AND no skills: byte-identical to v0.0.5's brief.
  assert.equal(renderBrief("live06-a", "/custom/bin"), renderBrief("live06-a", "/custom/bin", undefined));
});

test("renderBrief renders Contract.skills at the very top with the SKILL.md path (v0.0.16, ADR 0011)", () => {
  const brief = renderBrief("live16-a", "/custom/bin", "Tighten the pad helper.", ["frontend-design"]);
  assert.ok(
    brief.startsWith(
      "Required skills to open first: frontend-design (read ~/.agents/skills/<skill>/SKILL.md or .agents/skills/<skill>/SKILL.md before starting)\n\n",
    ),
    "the mandate names the skill and where its SKILL.md lives — the agent's <available_skills> no longer preloads it (v0.0.16)",
  );
  assert.ok(brief.includes("Task: Tighten the pad helper.\n\n"), "the assignment follows the mandate");
  assert.ok(brief.includes("Do the assigned work on branch `live16-a`."), "the fixed body is intact below both headers");

  // Multiple skills stay comma-joined in one line, the parenthetical a generic path hint.
  const two = renderBrief("live16-b", "/custom/bin", "Tighten the pad helper.", ["tdd", "diagnosing-bugs"]);
  assert.ok(
    two.startsWith("Required skills to open first: tdd, diagnosing-bugs (read "),
    "the joined mandate keeps the path instruction on the same line",
  );
  assert.ok(two.includes("(read ~/.agents/skills/<skill>/SKILL.md or .agents/skills/<skill>/SKILL.md before starting)"));

  // Skills with no description: the mandate rides directly over the fixed body.
  const noDescription = renderBrief("live16-c", "/custom/bin", undefined, ["codebase-design"]);
  assert.ok(noDescription.startsWith("Required skills to open first: codebase-design (read ~/.agents/skills/"));
  assert.ok(!noDescription.includes("Task:"), "no assignment line is invented");

  // An empty mandate renders nothing — same as an omitted one.
  assert.equal(renderBrief("live16-d", "/custom/bin", undefined, []), renderBrief("live16-d", "/custom/bin"));
});

test("renderBrief names the worktree branch when the driver passes it (the task-worktree rider)", () => {
  const brief = renderBrief("live07-d", "/custom/bin", undefined, undefined, "factory/live07-d");
  assert.ok(brief.includes("Do the assigned work on branch `factory/live07-d`."), "the agent hears the branch it is already on");
  assert.ok(!brief.includes("`live07-d`."), "the bare task id is not offered as a branch to switch to");
});

test("renderBrief branches on the read-only dispositions (ticket 03, ADR 0054 §3): the session is fenced Read-Only, the claim invocation is named without commit/--sha, and the handoff carries the disposition's own evidence", () => {
  const evidence: Record<string, RegExp> = {
    architect: /alternatives considered/i,
    reviewer: /blocking defects/i,
    scout: /confidence/i,
  };
  for (const disposition of ["architect", "reviewer", "scout"] as const) {
    const brief = renderBrief("live03-ro", "/custom/bin", undefined, undefined, "factory/live03-ro", disposition);

    assert.ok(brief.includes(`Disposition: ${disposition}`), `${disposition}: the disposition header rides the brief`);
    assert.ok(brief.includes("Read-Only"), `${disposition}: the brief states the session is Read-Only`);
    assert.ok(brief.includes("read-only-disposition-fence"), `${disposition}: the fence is named`);
    assert.ok(brief.includes("forbids file edits and `git commit`"), `${disposition}: the fence forbids file edits and git commit by name`);
    assert.ok(
      brief.includes("`factory-claim --task live03-ro --outcome <complete|partial|blocked|reopen> --scope <text> --verification <text> --unknowns <text>`"),
      `${disposition}: the exact claim invocation is named with the four handoff fields and no commit/--sha`,
    );
    assert.ok(!brief.includes("--sha"), `${disposition}: no --sha anywhere in a read-only brief`);
    assert.ok(!brief.includes("When done: commit"), `${disposition}: the engineer's commit instruction never appears`);
    assert.ok(!brief.includes("make a NEW commit"), `${disposition}: the RED-recovery commit instruction never appears`);
    assert.match(brief, evidence[disposition], `${disposition}: the disposition's Paseo Room evidence expectation is stated`);
    assert.ok(brief.includes('PATH="/custom/bin" first.'), `${disposition}: the PATH export still bakes the driver's environment`);
  }
});

test("renderBrief keeps the engineer law byte-identical on the engineer and omitted dispositions (ticket 03)", () => {
  const explicit = renderBrief("live03-eng", "/custom/bin", undefined, undefined, "factory/live03-eng", "engineer");
  const omitted = renderBrief("live03-eng", "/custom/bin", undefined, undefined, "factory/live03-eng");
  assert.ok(explicit.includes("when done: commit, run\n`git rev-parse HEAD`, then `factory-claim --task live03-eng --sha <sha>`, and end your turn immediately once `queued`"));
  assert.equal(explicit, omitted, "an explicit engineer disposition renders byte-identically to the omitted default");
  assert.ok(!explicit.includes("Read-Only") && !explicit.includes("read-only-disposition-fence"), "no read-only fence leaks into the engineer brief");
});

test("splitProvider takes provider[/model] on the first slash", () => {
  assert.deepEqual(splitProvider("claude"), { provider: "claude", model: undefined });
  assert.deepEqual(splitProvider("claude/opus-4-8"), { provider: "claude", model: "opus-4-8" });
});

test("renderRunBanner echoes the invocation's provider exactly once", () => {
  assert.equal(renderRunBanner(["T1"], "claude"), "factory: run T1 (n=1) — provider claude");
  assert.equal(renderRunBanner(["T1", "T2"], "copilot/gpt-5.4"), "factory: run T1 T2 (n=2) — provider copilot/gpt-5.4");
});

test("readDriverLedger: missing ledger is empty, an unterminated tail is ignored, junk refuses", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");

  assert.deepEqual(readDriverLedger(stateDir), [], "no ledger yet — the plugin has never run");

  mkdirSync(stateDir, { recursive: true });
  const good = JSON.stringify({ seq: 1, ts: "2026-10-09T09:00:00.000Z", event: "contract_set", task: "T1", workspace: "/w", gate: "true", artifact: "a" });
  writeFileSync(join(stateDir, "ledger.jsonl"), `${good}\n{"seq":2,"ts":"2026-10-09T09`);
  assert.equal(readDriverLedger(stateDir).length, 1, "the unacknowledged tail never happened");

  writeFileSync(join(stateDir, "ledger.jsonl"), `${good}\nnot json\n`);
  assert.throws(() => readDriverLedger(stateDir), /not valid JSON/);
});

test("readDriverLedger resolves the target Project's isolated ledger when the root ledger is absent (v0.0.92, ADR 0045 §1)", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const slug = "driver-proj-abc123";
  const projectLedger = join(stateDir, "projects", slug, "ledger.jsonl");
  mkdirSync(join(stateDir, "projects", slug), { recursive: true });
  writeFileSync(join(stateDir, "projects", slug, "project.json"), `${JSON.stringify({ root: "/tmp/driver-proj", slug })}\n`);
  const contract = JSON.stringify({ seq: 1, ts: "2026-11-04T09:00:00.000Z", event: "contract_set", task: "T-01", workspace: "/tmp/driver-proj", gate: "true", artifact: "a" });
  writeFileSync(projectLedger, `${contract}\n`);

  // No root ledger exists anywhere — the pre-resolution read stays empty,
  // every resolution arm finds the Project's isolated stream.
  assert.equal(readDriverLedger(stateDir).length, 0, "the context-less read finds no root ledger");
  assert.equal(readDriverLedger(stateDir, { task: "T-01" }).length, 1, "the unique-Task lookup finds the Project's contract");
  assert.equal(readDriverLedger(stateDir, { project: slug }).length, 1, "the explicit slug reads the Project's ledger");
  assert.equal(readDriverLedger(stateDir, { tasks: ["T-01"] }).length, 1, "the wave's Task ids resolve too");
});

test("the driver's ledger views: the contract for pre-spawn, the outcome for the verdict line", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const ts = "2026-10-09T09:00:00.000Z";
  const events = [
    { seq: 1, ts, event: "spawn_dispatched", task: "D1", provider: "claude", arity: 2 },
    { seq: 2, ts, event: "contract_set", task: "D1", workspace: "/ws/one", gate: "npm test", artifact: "src/x.ts", scope: ["src"], description: "Fix the pad helper." },
    { seq: 3, ts, event: "claim_reported", task: "D1", attempt: 1, sha: "a1b2c3d", agent: "ag-1" },
    { seq: 4, ts, event: "gate_finished", task: "D1", attempt: 1, exit: 1, verdict: "red", note: "fail", sha: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0" },
    { seq: 5, ts, event: "report_written", task: "D1", attempt: 1, path: "/s/report-D1-1.md" },
    { seq: 6, ts, event: "permit_allowed", task: "D1", agent: "ag-1", name: "Bash", kind: "tool", command: "npm test" },
    { seq: 7, ts, event: "permit_denied", task: "D1", agent: "ag-1", name: "Bash", kind: "tool", command: "git push --force", rule: "policy:S1", reason: "r" },
    { seq: 8, ts, event: "claim_reported", task: "D1", attempt: 2, sha: "f1e2d3c", agent: "ag-1" },
    { seq: 9, ts, event: "gate_finished", task: "D1", attempt: 2, exit: 0, verdict: "green", note: "", sha: "f1e2d3c4b5a6987654321f0e1d2c3b4a5f6e7d8" },
    { seq: 10, ts, event: "report_written", task: "D1", attempt: 2, path: "/s/report-D1-2.md" },
    { seq: 11, ts, event: "git_blocked", task: "D1", command: "git reset --hard", rule: "git:reset-hard", reason: "r", cwd: "/ws/one", blockId: "b1" },
    { seq: 12, ts, event: "spawn_refused", task: "D2", provider: "claude", arity: 2, rule: "spawn:scope-mandatory", reason: "no scope" },
  ];

  const contract = contractFromLedger(events, "D1");
  assert.equal(contract?.workspace, "/ws/one");
  assert.equal(contract?.description, "Fix the pad helper.", "the driver reads the assignment from the contract line (the rider's source)");
  assert.equal(contractFromLedger(events, "NOPE"), undefined);

  const outcome = taskOutcome(events, "D1");
  assert.equal(outcome.attempt, 2, "the last attempt on record");
  assert.equal(outcome.verdict, "green");
  assert.equal(outcome.sha?.slice(0, 7), "f1e2d3c");
  assert.equal(outcome.reportPath, "/s/report-D1-2.md");
  assert.deepEqual([outcome.allowed, outcome.denied, outcome.blocked], [1, 1, 1], "the choke counts the verdict line prints");
  assert.equal(outcome.accepted, false);
});

test("prepareWorkspace: clean tree gets the task's branch, re-run switches to it, dirty or missing refuses", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const workspace = join(dir, "ws");
  copyFixture("sample-workspace", workspace);
  gitCommitAll(workspace);

  const first = prepareWorkspace(workspace, "live05-a");
  assert.deepEqual(first, { ok: true, branchExisted: false });
  const again = prepareWorkspace(workspace, "live05-a");
  assert.deepEqual(again, { ok: true, branchExisted: true }, "a re-run switches to the existing branch instead of failing");

  writeFileSync(join(workspace, "src", "format.ts"), "export const dirty = 1;\n");
  const dirty = prepareWorkspace(workspace, "live05-b");
  assert.equal(dirty.ok, false);
  if (!dirty.ok) assert.match(dirty.reason, /tree not clean/);

  const missing = prepareWorkspace(join(dir, "not-there"), "live05-c");
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.reason, /does not exist/);
});

// ---- the Task worktree (v0.0.14, ADR 0010 §4): allocation, reset, .worktreeinclude ----------------

/** One git fact about a checkout, asserted as a string — the worktree tests' own `git rev-parse` shorthand. */
function gitAt(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("prepareTaskWorktree: linked worktree at <projectStateDir>/worktrees/<task> on branch factory/<task> at the contract base", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const workspace = join(dir, "ws");
  copyFixture("sample-workspace", workspace);
  const base = gitCommitAll(workspace);
  const stateDir = join(dir, "state");
  const project = resolveProject(workspace);
  assert.equal(project.ok, true);

  const prepared = prepareTaskWorktree({ stateDir, workspace, task: "WT1", base });
  assert.equal(prepared.ok, true, prepared.ok ? "" : prepared.reason);
  if (!prepared.ok) return;
  const path = join(stateDir, "projects", project.ok ? project.slug : "", "worktrees", "WT1");
  assert.equal(prepared.path, path, "the worktree sits in the Project's isolated state tree");
  assert.equal(prepared.branch, "factory/WT1");
  assert.equal(prepared.reset, false, "first allocation is a create, not a reset");
  assert.equal(gitAt(path, ["rev-parse", "HEAD"]), base, "checked out at the Contract's base commit");
  assert.equal(gitAt(path, ["rev-parse", "--abbrev-ref", "HEAD"]), "factory/WT1");
  assert.ok(gitAt(workspace, ["worktree", "list"]).includes(path), "a linked worktree of the project checkout");
  // The project root is untouched — its branch, its HEAD, its clean tree.
  assert.equal(gitAt(workspace, ["rev-parse", "HEAD"]), base);
  assert.equal(gitAt(workspace, ["status", "--porcelain"]), "");
});

test("Task allocators inherit root dependencies without copying or dirtying either checkout", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const workspace = join(dir, "ws");
  copyFixture("sample-workspace", workspace);
  writeFileSync(join(workspace, ".gitignore"), "node_modules/\n");
  writeFileSync(join(workspace, ".worktreeinclude"), "secret.txt\n");
  const base = gitCommitAll(workspace);
  const dependencies = join(workspace, "node_modules");
  mkdirSync(join(dependencies, ".bin"), { recursive: true });
  writeFileSync(join(dependencies, ".bin", "vite"), "root installation\n");
  writeFileSync(join(workspace, "secret.txt"), "local secret\n");
  const commonExclude = readFileSync(join(workspace, ".git", "info", "exclude"), "utf8");
  const stateDir = join(dir, "state");

  const direct = prepareTaskWorktree({ stateDir, workspace, task: "deps-direct", base });
  if (!direct.ok) return void assert.fail(direct.reason);
  const routed = prepareTaskWorkspace(stateDir, { workspace, base }, "deps-workspace");
  if (!routed.ok) return void assert.fail(routed.reason);
  for (const path of [direct.path, routed.cwd]) {
    assert.equal(lstatSync(join(path, "node_modules")).isSymbolicLink(), true);
    assert.equal(realpathSync(join(path, "node_modules")), realpathSync(dependencies));
    assert.equal(readFileSync(join(path, "node_modules", ".bin", "vite"), "utf8"), "root installation\n");
    assert.equal(readFileSync(join(path, "secret.txt"), "utf8"), "local secret\n");
    assert.equal(gitAt(path, ["status", "--porcelain"]), "", "the symlink and include stay excluded together");
  }
  assert.equal(gitAt(workspace, ["status", "--porcelain"]), "?? secret.txt", "root visibility stays unchanged");
  assert.equal(readFileSync(join(workspace, ".git", "info", "exclude"), "utf8"), commonExclude);
  assert.equal(readFileSync(join(workspace, ".gitignore"), "utf8"), "node_modules/\n");
});

test("prepareTaskWorktree: a re-run resets the worktree back to base — committed or dirty fragments are gone", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const workspace = join(dir, "ws");
  copyFixture("sample-workspace", workspace);
  const base = gitCommitAll(workspace);
  const stateDir = join(dir, "state");

  const first = prepareTaskWorktree({ stateDir, workspace, task: "WT2", base });
  if (!first.ok) return void assert.fail(first.reason);
  // The agent "worked": a commit on factory/WT2 plus an uncommitted fragment.
  writeFileSync(join(first.path, "src", "format.ts"), "export const dirty = 1;\n");
  const moved = gitCommitChanges(first.path, "agent work");

  const again = prepareTaskWorktree({ stateDir, workspace, task: "WT2", base });
  assert.equal(again.ok, true, again.ok ? "" : again.reason);
  if (!again.ok) return;
  assert.equal(again.reset, true, "the second allocation is a reset");
  assert.equal(gitAt(again.path, ["rev-parse", "HEAD"]), base, "back at base — the re-run starts clean");
  assert.equal(gitAt(again.path, ["status", "--porcelain"]), "");
  assert.equal(readFileSync(join(again.path, "src", "format.ts"), "utf8"), readFileSync(join(workspace, "src", "format.ts"), "utf8"), "base content restored");
  assert.notEqual(moved, base);
});

test("prepareTaskWorktree copies .worktreeinclude-matched untracked files without dirtying the worktree", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const workspace = join(dir, "ws");
  copyFixture("sample-workspace", workspace);
  // The include file is tracked config; the matched files are untracked — one
  // gitignored (.env.local), one merely untracked (secret.txt).
  writeFileSync(join(workspace, ".gitignore"), "node_modules/\n.env*\n");
  writeFileSync(join(workspace, ".worktreeinclude"), "# local env only\n.env*\nsecret.txt\n");
  const base = gitCommitAll(workspace);
  writeFileSync(join(workspace, ".env.local"), "TOKEN=abc\n");
  writeFileSync(join(workspace, "secret.txt"), "do not commit me\n");
  const stateDir = join(dir, "state");

  const prepared = prepareTaskWorktree({ stateDir, workspace, task: "WT3", base });
  if (!prepared.ok) return void assert.fail(prepared.reason);
  assert.equal(readFileSync(join(prepared.path, ".env.local"), "utf8"), "TOKEN=abc\n", "the ignored untracked file rides over");
  assert.equal(readFileSync(join(prepared.path, "secret.txt"), "utf8"), "do not commit me\n", "the non-ignored untracked file rides over too");
  assert.equal(
    gitAt(prepared.path, ["status", "--porcelain"]),
    "",
    "the copies are per-worktree excluded — a Claim's clean-tree station stays honest",
  );
  // A file the include does not match stays behind.
  writeFileSync(join(workspace, ".env.prod"), "TOKEN=prod\n");
  const other = prepareTaskWorktree({ stateDir, workspace, task: "WT4", base });
  if (!other.ok) return void assert.fail(other.reason);
  assert.equal(existsSync(join(other.path, ".env.prod")), true, ".env* matches .env.prod as well");
  const notListed = prepareTaskWorktree({ stateDir, workspace, task: "WT5", base });
  if (!notListed.ok) return void assert.fail(notListed.reason);
  assert.equal(existsSync(join(notListed.path, "unmatched.bin")), false, "no catch-all copy ever happens");
});

test("a subdirectory workspace keeps the legacy single-checkout path — no worktree, the agent's cwd is the subdir", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const root = join(dir, "ws");
  copyFixture("sample-workspace", root);
  gitCommitAll(root);
  // A monorepo package: the contract's workspace is a repo SUBDIRECTORY, not
  // the project root (Implementation Decision 5 conditions the worktree on
  // the workspace BEING <project-root>).
  const pkg = join(root, "src");
  const stateDir = join(dir, "state");

  const routed = prepareTaskWorkspace(stateDir, { workspace: pkg, base: undefined }, "WT9");
  assert.equal(routed.ok, true, routed.ok ? "" : routed.reason);
  if (!routed.ok) return;
  assert.equal(routed.cwd, pkg, "the agent's cwd stays the contracted subdirectory");
  assert.equal(routed.branch, "WT9", "the legacy path's branch is the bare task id, not factory/<task>");
  assert.equal(routed.legacy, true, "the dispatcher names the routing so the driver can branch in place");
  assert.equal(routed.worktree, undefined, "no worktree is allocated or carried on the spawn request");
  assert.equal(gitAt(root, ["worktree", "list"]).includes(join(stateDir, "projects")), false, "nothing was registered under <stateDir>/projects");
  // And the repo root itself keeps the worktree routing.
  const rooted = prepareTaskWorkspace(stateDir, { workspace: root, base: undefined }, "WT10");
  assert.equal(rooted.ok, true, rooted.ok ? "" : rooted.reason);
  if (rooted.ok) {
    assert.equal(rooted.cwd, rooted.worktree);
    assert.equal(rooted.branch, "factory/WT10");
    assert.notEqual(rooted.legacy, true);
  }
});

test("parseTaskWorktreePath owns the one <stateDir>/projects/<slug>/worktrees/<task> encoding — build and parse agree", () => {
  const stateDir = join("/h", "plugin-state", "paseo-factory");
  assert.deepEqual(parseTaskWorktreePath(stateDir, join(stateDir, "projects", "ws-b4921c", "worktrees", "T1")), { slug: "ws-b4921c", task: "T1" });
  assert.deepEqual(parseTaskWorktreePath(stateDir, join(stateDir, "projects", "ws-b4921c", "worktrees", "T1", "src")), { slug: "ws-b4921c", task: "T1" }, "a cwd inside the worktree names the worktree");
  assert.equal(parseTaskWorktreePath(stateDir, join(stateDir, "projects", "ws-b4921c", "ledger.jsonl")), null, "project state that is not a worktree is not ours");
  assert.equal(parseTaskWorktreePath(stateDir, "/tmp/somewhere-else"), null);
  assert.equal(parseTaskWorktreePath(stateDir, stateDir), null);
});

test("prepareTaskWorktree refuses a non-git workspace by name; the dispatcher never falls back to the shared checkout", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const plain = join(dir, "plain");
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(plain, "x.txt"), "not a repo\n");
  const stateDir = join(dir, "state");

  const refused = prepareTaskWorktree({ stateDir, workspace: plain, task: "WT6", base: "0".repeat(40) });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.reason, /does not resolve to a git Project/);

  // The dispatcher: a git workspace routes to the worktree path; a non-git
  // one is refused (never switched to a branch-in-checkout fallback — that
  // would dirty the root the worktree law protects).
  const ws = join(dir, "ws");
  copyFixture("sample-workspace", ws);
  const base = gitCommitAll(ws);
  const routed = prepareTaskWorkspace(stateDir, { workspace: ws, base }, "WT7");
  assert.equal(routed.ok, true, routed.ok ? "" : routed.reason);
  if (routed.ok) {
    assert.equal(routed.worktree !== undefined, true, "the git workspace got a managed worktree");
    assert.equal(routed.cwd, routed.worktree);
    assert.equal(routed.branch, "factory/WT7");
  }
  const nonGit = prepareTaskWorkspace(stateDir, { workspace: plain, base: undefined }, "WT8");
  assert.equal(nonGit.ok, false, "the non-git workspace cannot be prepared either way");
  if (!nonGit.ok) assert.match(nonGit.reason, /does not resolve to a git Project/);
});

test("agentFate reads a snapshot the way ticket 03 §5 settled it", () => {
  assert.deepEqual(agentFate({ status: "running", pendingPermissions: [] }), { terminal: false });
  assert.deepEqual(agentFate({ status: "initializing" }), { terminal: false });
  assert.deepEqual(agentFate({ status: "idle", attentionReason: "finished", pendingPermissions: [] }), { terminal: true, fate: "finished" });
  assert.deepEqual(
    agentFate({ status: "idle", attentionReason: undefined, lastUserMessageAt: "2026-10-09T09:00:00.000Z", pendingPermissions: [] }),
    { terminal: true, fate: "finished" },
    "idle with the prompt consumed and nothing pending counts as finished even when attention was cleared elsewhere",
  );
  assert.deepEqual(agentFate({ status: "idle", attentionReason: "permission", pendingPermissions: [{ id: "p1" }] }), { terminal: false }, "parked on an ask — the choke answers, the driver waits");
  const died = agentFate({ status: "error", lastError: "provider exploded" });
  assert.equal(died.terminal && died.fate, "died");
  if (died.terminal) assert.match(died.reason ?? "", /provider exploded/);
  const closed = agentFate({ status: "closed" });
  assert.equal(closed.terminal && closed.fate, "closed");
});

test("DaemonRpc routes a response to its waiter by requestId AND response type (the E2E regression)", async () => {
  const { DaemonRpc, DaemonConnectionError } = await import("../plugin/bin/driver.mjs");
  const rpc = new DaemonRpc("/no-home-needed");
  const sent: string[] = [];
  // A fake OPEN socket: connect() is bypassed, only the request/deliver seam runs.
  const asInner = rpc as unknown as { ws: unknown; deliver(msg: unknown): void };
  asInner.ws = { readyState: 1, send: (frame: string) => sent.push(frame) };

  const pending = rpc.request({ type: "probe.request" }, { responseType: "probe.response", timeoutMs: 5_000 });

  // An update-style frame with no requestId of ours, then the wrong type, then
  // the right one — only the last may settle the waiter.
  const requestId = (JSON.parse(sent[0]) as { message: { requestId: string } }).message.requestId;
  asInner.deliver({ type: "probe.update", payload: { idempotencyKey: "k" } });
  asInner.deliver({ type: "other.response", payload: { requestId } });
  asInner.deliver({ type: "probe.response", payload: { requestId, value: 42 } });

  assert.deepEqual(await pending, { requestId, value: 42 });

  // rpc_error rejects with its code attached.
  const failing = rpc.request({ type: "probe.request" }, { responseType: "probe.response", timeoutMs: 5_000 });
  const failingId = (JSON.parse(sent[1]) as { message: { requestId: string } }).message.requestId;
  asInner.deliver({ type: "rpc_error", payload: { requestId: failingId, error: "nope", code: "agent_request_key_conflict" } });
  await assert.rejects(failing, (err: unknown) => err instanceof Error && (err as { code?: string }).code === "agent_request_key_conflict");

  // A socket death rejects whatever is still pending.
  const hanging = rpc.request({ type: "probe.request" }, { responseType: "probe.response", timeoutMs: 60_000 });
  rpc.rejectAllPending(new DaemonConnectionError("test close"));
  await assert.rejects(hanging, DaemonConnectionError);
  rpc.close();
});

// ---- the Lead rider (v0.0.10, ticket 03): the predicate table, then the loop wiring ----

test("repokeText is the design's fixed template — only the task and the denial's rule interpolate", () => {
  assert.equal(
    repokeText("lead1-a", "policy:S1-git-vocabulary"),
    "Your permit ask for task lead1-a was denied (rule policy:S1-git-vocabulary). The turn ended without a Claim. " +
      "Continue by a route that needs no denied permission and make your Claim — or call `agent_ask` with the blocking constraint instead of guessing.",
  );
  assert.equal(GRACE_MS, 30_000, "the denial-stall grace is fixed in code, not configuration (design §1)");
  assert.equal(RE_STALL_MS, 10 * 60_000, "the re-stall window rides the STALL_WARN precedent's size (design §3)");
});

/** One task's slice, seqs in order, ts as offsets from a fixed now. */
function slice(entries: [string, number][], task = "T1", extra: Record<string, unknown> = {}): Record<string, unknown>[] {
  const NOW = Date.parse("2026-10-12T12:00:00.000Z");
  return entries.map(([event, tsOffset], i) => ({
    seq: i + 1,
    ts: new Date(NOW + tsOffset).toISOString(),
    event,
    task,
    ...extra,
  }));
}

test("leadDecision's true/false table — the denial-stall predicate and its two named ends (design §1 + §3)", () => {
  const NOW = Date.parse("2026-10-12T12:00:00.000Z");

  // TRUE: the last task event is a denial, grace spent, no poke yet.
  const stall = slice([
    ["contract_set", -90_000],
    ["spawn_dispatched", -80_000],
    ["permit_denied", -60_000],
  ]);
  const poke = leadDecision(stall, "T1", NOW);
  assert.equal(poke.act, "poke", "a denial in last position past the grace spends the poke");
  if (poke.act === "poke") assert.equal(poke.denial.seq, 3, "the poke answers the denial in last position");

  // FALSE: grace not yet spent.
  assert.equal(leadDecision(slice([["permit_denied", -10_000]]), "T1", NOW).act, "watch", "the grace window is pending");

  // FALSE: an absorbed denial — the agent continued to an allowed ask.
  assert.equal(
    leadDecision(slice([["permit_denied", -60_000], ["permit_allowed", -50_000]]), "T1", NOW).act,
    "clear",
    "an absorbed denial is displaced from last position",
  );

  // FALSE: spawn-then-silence — no denial evidence at all (the later row's lane).
  assert.equal(leadDecision(slice([["spawn_dispatched", -60_000]]), "T1", NOW).act, "clear");

  // FALSE: post-claim denial — a claim after the denial displaces it.
  assert.equal(
    leadDecision(slice([["permit_denied", -60_000], ["claim_reported", -50_000]]), "T1", NOW).act,
    "clear",
    "post-claim denials fail the claim test (design §1's own negative)",
  );

  // The meter line never displaces a denial (design §1's ignore set).
  assert.equal(leadDecision(slice([["permit_denied", -60_000], ["meter_written", -40_000]]), "T1", NOW).act, "poke");

  // Poke spent, denial still last, within the re-stall window → hold.
  const within = slice([["permit_denied", -9 * 60_000], ["repoke_dispatched", -8 * 60_000]]);
  assert.equal(leadDecision(within, "T1", NOW).act, "watch", "the re-stall window is pending");

  // Poke spent, silence since it past RE_STALL_MS → silent-after-repoke.
  const silent = leadDecision(slice([["permit_denied", -12 * 60_000], ["repoke_dispatched", -11 * 60_000]]), "T1", NOW);
  assert.equal(silent.act, "needs-human");
  if (silent.act === "needs-human") {
    assert.equal(silent.reason, "silent-after-repoke");
    assert.deepEqual(silent.evidence, { denial: 1, repoke: 2 }, "the evidence names the stall's denial and the spend");
  }

  // A NEW denial after the spend, grace spent on it → denied-again.
  const again = leadDecision(
    slice([["permit_denied", -12 * 60_000], ["repoke_dispatched", -11 * 60_000], ["permit_denied", -60_000]]),
    "T1",
    NOW,
  );
  assert.equal(again.act, "needs-human");
  if (again.act === "needs-human") {
    assert.equal(again.reason, "denied-again");
    assert.deepEqual(again.evidence, { denial: 3, repoke: 2 }, "the evidence names the NEW denial and the spend");
  }

  // The same shape inside the new denial's grace → hold.
  assert.equal(
    leadDecision(slice([["permit_denied", -12 * 60_000], ["repoke_dispatched", -11 * 60_000], ["permit_denied", -10_000]]), "T1", NOW).act,
    "watch",
  );

  // Activity after the poke (a claim, an ask) closes the Lead's window — the
  // answer arrived, ordinary classification proceeds.
  assert.equal(
    leadDecision(slice([["permit_denied", -60_000], ["repoke_dispatched", -50_000], ["claim_reported", -40_000]]), "T1", NOW).act,
    "clear",
    "the poke worked — a claim after it is the Lead's all-clear",
  );
  assert.equal(
    leadDecision(slice([["permit_denied", -60_000], ["repoke_dispatched", -50_000], ["permit_allowed", -40_000]]), "T1", NOW).act,
    "clear",
    "an ask after the poke is activity too — and activity-then-silence stays the later row's lane in v1",
  );

  // A refusal does not spend: the refusal line is ignored, the ask stands.
  assert.equal(leadDecision(slice([["permit_denied", -60_000], ["repoke_refused", -50_000]]), "T1", NOW).act, "poke");

  // Another task's events never enter the slice.
  const mine = slice([["permit_denied", -60_000]]);
  const withTheirs = [...mine, { seq: 9, ts: new Date(NOW - 30_000).toISOString(), event: "permit_allowed", task: "OTHER" }];
  assert.equal(leadDecision(withTheirs, "T1", NOW).act, "poke", "the predicate is task-scoped");
});

test("postSpawnLife and verdictOfThisRun — the death fix's ledger arithmetic and the null lane's finish signal", () => {
  const spawnOnly = slice([["contract_set", -90_000], ["spawn_dispatched", -80_000]]);
  assert.equal(postSpawnLife(spawnOnly, "T1"), false, "spawn-then-silence: zero post-spawn evidence of life");
  assert.equal(
    postSpawnLife(slice([["spawn_dispatched", -80_000], ["meter_written", -40_000]]), "T1"),
    false,
    "the driver's own meter line is not life",
  );
  assert.equal(
    postSpawnLife(slice([["spawn_dispatched", -80_000], ["repoke_dispatched", -40_000]]), "T1"),
    false,
    "the Lead's own lines are not life",
  );
  assert.equal(
    postSpawnLife(slice([["spawn_dispatched", -80_000], ["spawn_refused", -40_000]]), "T1"),
    false,
    "a refused re-invocation is the operator's act, not agent life",
  );
  assert.equal(postSpawnLife(slice([["spawn_dispatched", -80_000], ["permit_denied", -60_000]]), "T1"), true, "a denial is life");
  assert.equal(postSpawnLife(slice([["permit_allowed", -60_000], ["spawn_dispatched", -40_000]]), "T1"), false, "pre-spawn asks do not count — the window anchors at THIS run's spawn");

  const thisRun = verdictOfThisRun(slice([["spawn_dispatched", -80_000], ["gate_finished", -60_000]]), "T1");
  assert.equal((thisRun as { seq?: number } | undefined)?.seq, 2, "a gate_finished after this run's spawn is this run's verdict");
  assert.equal(verdictOfThisRun(slice([["gate_finished", -90_000], ["spawn_dispatched", -80_000]]), "T1"), undefined, "a previous run's verdict is not this run's");
  assert.equal(verdictOfThisRun(spawnOnly, "T1"), undefined, "no verdict yet");
});

test("ADR 0008 pure functions: MAX_ATTEMPTS, leadDecision attempt-ceiling, respawn anchoring in postSpawnLife/verdictOfThisRun, and createTaskAgent idempotencyKey", async () => {
  const NOW = Date.parse("2026-10-12T12:00:00.000Z");
  assert.equal(MAX_ATTEMPTS, 3, "the Attempt ceiling is fixed at 3 in code");

  // leadDecision ignores respawn_dispatched / respawn_refused when checking denial in last position
  assert.equal(
    leadDecision(slice([["permit_denied", -60_000], ["respawn_refused", -40_000]]), "T1", NOW).act,
    "poke",
  );

  // leadDecision returns clear after red Attempts 1 and 2, and needs-human ("attempt-ceiling") when Attempt 3 finishes red
  const twoRed = [
    { seq: 1, ts: new Date(NOW - 90_000).toISOString(), event: "gate_finished", task: "T1", attempt: 1, verdict: "red" },
    { seq: 2, ts: new Date(NOW - 50_000).toISOString(), event: "gate_finished", task: "T1", attempt: 2, verdict: "red" },
  ];
  assert.equal(leadDecision(twoRed, "T1", NOW).act, "clear");

  const threeRed = [
    ...twoRed,
    { seq: 7, ts: new Date(NOW - 20_000).toISOString(), event: "gate_finished", task: "T1", attempt: 3, verdict: "red" },
  ];
  assert.deepEqual(leadDecision(threeRed, "T1", NOW), {
    act: "needs-human",
    reason: "attempt-ceiling",
    evidence: { attempt: 3, gate: 7 },
  });

  // Attempt 3 green is NOT attempt-ceiling
  const thirdGreen = [
    ...twoRed,
    { seq: 7, ts: new Date(NOW - 20_000).toISOString(), event: "gate_finished", task: "T1", attempt: 3, verdict: "green" },
  ];
  assert.equal(leadDecision(thirdGreen, "T1", NOW).act, "clear");

  // postSpawnLife and verdictOfThisRun anchor on the latest spawn_dispatched OR respawn_dispatched
  const afterRespawnSilence = slice([
    ["spawn_dispatched", -90_000],
    ["permit_allowed", -80_000],
    ["gate_finished", -70_000],
    ["respawn_dispatched", -50_000],
    ["respawn_refused", -40_000],
  ]);
  assert.equal(postSpawnLife(afterRespawnSilence, "T1"), false, "Agent 1's life and respawn_refused do not count as life after Agent 2's respawn_dispatched");
  assert.equal(verdictOfThisRun(afterRespawnSilence, "T1"), undefined, "Agent 1's gate_finished before respawn_dispatched is not Agent 2's verdict");

  const afterRespawnLifeAndVerdict = [
    ...afterRespawnSilence,
    { seq: 6, ts: new Date(NOW - 30_000).toISOString(), event: "claim_reported", task: "T1", attempt: 2 },
    { seq: 7, ts: new Date(NOW - 20_000).toISOString(), event: "gate_finished", task: "T1", attempt: 2, verdict: "green" },
  ];
  assert.equal(postSpawnLife(afterRespawnLifeAndVerdict, "T1"), true, "Agent 2's claim after respawn_dispatched is post-spawn life");
  assert.equal((verdictOfThisRun(afterRespawnLifeAndVerdict, "T1") as { seq?: number } | undefined)?.seq, 7);

  // createTaskAgent uses idempotencyKey when provided, falling back to task
  const sent: Record<string, unknown>[] = [];
  const fakeRpc = {
    features: { creationLifecycle: true },
    async request(msg: Record<string, unknown>) {
      sent.push(msg);
      return { agent: { id: `ag-${sent.length}` } };
    },
  };
  await createTaskAgent(fakeRpc as unknown as Parameters<typeof createTaskAgent>[0], {
    task: "T1",
    provider: "claude",
    cwd: "/ws",
    brief: "b",
  });
  await createTaskAgent(fakeRpc as unknown as Parameters<typeof createTaskAgent>[0], {
    task: "T1",
    idempotencyKey: "T1-respawn-12",
    provider: "claude",
    cwd: "/ws",
    brief: "b",
  });
  assert.equal(sent[0].idempotencyKey, "T1");
  assert.equal(sent[1].idempotencyKey, "T1-respawn-12");
});

/**
 * The loop-wiring harness (v0.0.10): a fake snapshot lane over the REAL
 * spool and factory, so the Lead's two acts run through the plugin's own
 * request handling — the one-spend law and the needs-human line are proven
 * at the protocol, never mocked. The fake rpc answers fetch/send from
 * `respond`/`timeline` callbacks the test mutates; `timeline` is the death
 * oracle's seam (v0.0.11): the probe's three shapes — answering-parked,
 * answering-growing, or the not-found rpc error. The ledger evolves by
 * direct appends at the seams the live system would fill (the choke's
 * denial, the agent's claim). The window knobs (graceMs, reStallMs,
 * missingDeadMs) are the loop's test seams — the code defaults are the
 * fixed laws.
 */
const stillTimeline = (seqEnd = 45) => (): Record<string, unknown> => ({ requestId: "r", entries: [{ seqEnd }] });
const growingTimeline = (): (() => Record<string, unknown>) => {
  let seqEnd = 44;
  return () => {
    seqEnd += 1;
    return { requestId: "r", entries: [{ seqEnd }] };
  };
};
// The live daemon (0.11) resolves the timeline's failure as an `error` field
// on the response — not an rpc_error envelope. This is the shape the v0.0.11
// judged run witnessed on arm B's delete (ticket 03's central finding): the
// ticket-02 tests pinned the thrown envelope below, and the fast door they
// proved green was unreachable live. The payload seam is the live seam.
const payloadErrorTimeline = (message: string) => (): Record<string, unknown> => ({ requestId: "r", error: message });
const notFoundTimeline = () => payloadErrorTimeline("Agent not found: ag-lead1");
const rpcErrorTimeline = (message: string) => (): Record<string, unknown> => {
  const err = new Error(message) as Error & { rpc: boolean };
  err.rpc = true;
  throw err;
};

async function leadHarness(
  t: TestContext,
  respond: (agentId?: string) => Record<string, unknown> | null,
  timeline: (agentId?: string) => Record<string, unknown> = stillTimeline(),
) {
  const dir = makeTempDir("paseo-factory-lead-");
  disposeDir(t, dir);
  const workspace = join(dir, "ws");
  copyFixture("sample-workspace", workspace);
  gitCommitAll(workspace);
  const stateDir = join(dir, "state");
  const { createFactory } = await import("../plugin/server/core/factory.ts");
  const { startSpool, spoolRootFor } = await import("../plugin/server/spool.ts");
  const factory = createFactory({ stateDir });
  factory.setContract({ task: "LEAD1", workspace, gate: "true", artifact: "src/format.ts" });
  factory.requestSpawn({ task: "LEAD1", provider: "claude", arity: 1 });
  const spoolRoot = spoolRootFor(stateDir);
  const spool = startSpool(stateDir, factory, { pollMs: 20 });

  const sent: Record<string, unknown>[] = [];
  let fetches = 0;
  let createdCount = 1;
  const rpc = {
    connected: true,
    features: { creationLifecycle: true },
    async request(message: Record<string, unknown>) {
      sent.push(message);
      if (message.type === "fetch_agent_request") {
        fetches += 1;
        return { requestId: "r", agent: respond(message.agentId as string | undefined) };
      }
      if (message.type === "fetch_agent_timeline_request") {
        return timeline(message.agentId as string | undefined); // the oracle's shapes: answers, or the error-named payload the live daemon resolves
      }
      if (message.type === "agent.create.request") {
        createdCount += 1;
        return { requestId: "r", agent: { id: `ag-lead${createdCount}` } };
      }
      if (message.type === "send_agent_message_request") return { requestId: "r", accepted: true, error: null };
      return { requestId: "r" };
    },
    close() {},
  };
  const denial = (reason: string) =>
    factory.ledger.append({
      event: "permit_denied",
      task: "LEAD1",
      agent: "ag-lead1",
      name: "Bash",
      kind: "tool",
      command: "git reset --hard",
      rule: "policy:S1-git-vocabulary",
      reason,
    });
  const claimGreen = (agent = "ag-lead1") => {
    factory.ledger.append({ event: "claim_reported", task: "LEAD1", attempt: 1, sha: "a1b2c3d", agent });
    factory.ledger.append({ event: "gate_finished", task: "LEAD1", attempt: 1, exit: 0, verdict: "green", note: "", sha: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0" });
  };
  const processedKinds = (): string[] =>
    readdirSync(join(spoolRoot, "processed"))
      .filter((name) => name.endsWith(".json"))
      .map((name) => (JSON.parse(readFileSync(join(spoolRoot, "processed", name), "utf8")) as { kind: string }).kind)
      .sort();
  return {
    workspace,
    stateDir,
    spoolRoot,
    factory,
    rpc,
    sent,
    denial,
    claimGreen,
    processedKinds,
    get fetches() {
      return fetches;
    },
    stop() {
      spool.stop();
    },
  };
}

test("the amended finished-pin: idle + prompt-consumed + no-pending with a ledger denial-stall pokes instead of finishing silently", async (t) => {
  const harness = await leadHarness(t, () => ({ status: "idle", attentionReason: "finished", pendingPermissions: [] }));
  try {
    // The stall lands on the ledger while the loop classifies idle: the
    // denial's grace is a test window (10ms), so the poke fires on the
    // first or second tick and the finished commit is held from then on.
    harness.denial("caught");
    const terminals: { fate?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      graceMs: 10,
      log: () => {},
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string }) });
      },
    });

    await until_(() => assert.ok(harness.sent.some((m) => m.type === "send_agent_message_request")), 5000);
    const send = harness.sent.find((m) => m.type === "send_agent_message_request") as { text?: string; messageId?: string };
    assert.equal(send.messageId, "factory-repoke-LEAD1", "the deterministic message id rides the daemon's send receipts");
    assert.equal(send.text, repokeText("LEAD1", "policy:S1-git-vocabulary"), "the fixed text, answering the denial's own rule");
    assert.equal(terminals.length, 0, "a ledger stall is not a silent finish — the commit is held");
    assert.equal(harness.factory.ledger.events.filter((e) => e.event === "repoke_dispatched").length, 1, "exactly one spend through the real spool");

    // The agent takes the allowed route and claims: activity after the poke
    // closes the Lead's window and the ordinary finish proceeds.
    harness.claimGreen();
    await run;
    assert.deepEqual(terminals.map((x) => x.fate), ["finished"]);
    assert.deepEqual(harness.processedKinds(), ["repoke"], "the poke through the real spool — the meter is runDriver's terminal callback, not the loop's");
    assert.equal(harness.factory.ledger.events.filter((e) => e.event === "repoke_refused").length, 0, "no second ask, so no refusal line — idempotency measured across the held ticks, not assumed");
  } finally {
    harness.stop();
  }
});

test("v0.8.5: an idle Peer with no Claim on the ledger (the Owner's Esc) is not finished — no meter, no archive — until its verdict lands", async (t) => {
  const harness = await leadHarness(t, () => ({ status: "idle", attentionReason: "finished", lastUserMessageAt: "2026-11-14T03:00:00.000Z", pendingPermissions: [] }));
  try {
    const terminals: { fate?: string }[] = [];
    const logs: string[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      log: (line: string) => logs.push(line),
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string }) });
      },
    });
    await until_(() => assert.ok(harness.fetches >= 5), 5000);
    assert.equal(terminals.length, 0, "idle without a Claim holds the task open");
    assert.equal(harness.sent.filter((m) => m.type === "archive_agent_request").length, 0, "the paused Peer is never archived");
    assert.equal(logs.filter((line) => /idle with no Claim or verdict/.test(line)).length, 1, "the hold is logged once, not every poll");

    // The Owner resumes; the Peer claims and its gate lands green.
    harness.claimGreen();
    await run;
    assert.deepEqual(terminals.map((x) => x.fate), ["finished"]);
    assert.equal(harness.sent.filter((m) => m.type === "archive_agent_request").length, 1, "archived once, after the verdict");
  } finally {
    harness.stop();
  }
});

test("v0.8.5: a held idle Peer whose task was re-spawned ends its watch as superseded — never a respawn over the newer run", async (t) => {
  const harness = await leadHarness(t, () => ({ status: "idle", attentionReason: "finished", lastUserMessageAt: "2026-11-14T03:00:00.000Z", pendingPermissions: [] }));
  try {
    const runSeq = harness.factory.ledger.events.findLast((e) => e.event === "spawn_dispatched")!.seq;
    const terminals: { fate?: string; reason?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1", runSeq }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      provider: "claude",
      log: () => {},
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
      },
    });
    await until_(() => assert.ok(harness.fetches >= 3), 5000);
    assert.equal(terminals.length, 0, "held while it is still the task's run");
    harness.factory.ledger.append({ event: "spawn_dispatched", task: "LEAD1", provider: "claude", arity: 1 });
    await run;
    assert.deepEqual(terminals, [{ terminal: true, fate: "closed", reason: "superseded by a newer spawn of the task" }]);
    assert.equal(harness.sent.filter((m) => m.type === "agent.create.request").length, 0, "no respawn");
  } finally {
    harness.stop();
  }
});

test("v0.8.5 agentFate: an archived agent is closed, not idle", () => {
  assert.deepEqual(agentFate({ status: "idle", archivedAt: "2026-11-14T03:00:00.000Z", lastUserMessageAt: "x", pendingPermissions: [] }), { terminal: true, fate: "closed", reason: "the agent was archived" });
  assert.equal(supersededRun([{ task: "T", event: "spawn_dispatched", seq: 4 }], "T", 4), false);
  assert.equal(supersededRun([{ task: "T", event: "respawn_dispatched", seq: 9 }], "T", 4), true);
  assert.equal(supersededRun([{ task: "T", event: "spawn_dispatched", seq: 9 }], "T", undefined), false, "a bare observe is never superseded");
});

test("v0.8.5 idleIsFinish: only a Peer-terminal ledger fact since the latest spawn lets idle finish", () => {
  const ev = (seq: number, event: string, extra: Record<string, unknown> = {}) => ({ seq, task: "T", event, ts: "2026-11-14T00:00:00.000Z", ...extra });
  assert.equal(idleIsFinish([], "T"), true, "never spawned: the snapshot alone decides (bare observe)");
  assert.equal(idleIsFinish([ev(1, "contract_set"), ev(2, "spawn_dispatched")], "T"), false, "spawned, nothing since");
  assert.equal(idleIsFinish([ev(2, "spawn_dispatched"), ev(3, "claim_reported"), ev(4, "gate_finished", { verdict: "red" })], "T"), false, "a red Attempt below the ceiling is not an outcome");
  assert.equal(idleIsFinish([ev(2, "spawn_dispatched"), ev(4, "gate_finished", { verdict: "green" })], "T"), true);
  assert.equal(idleIsFinish([ev(2, "spawn_dispatched"), ev(4, "needs_human")], "T"), true);
  assert.equal(idleIsFinish([ev(2, "spawn_dispatched"), ev(4, "task_closed")], "T"), true);
  assert.equal(idleIsFinish([ev(2, "spawn_dispatched"), ev(4, "gate_finished", { verdict: "green" }), ev(5, "contract_set")], "T"), false, "an in-place re-contract reopens the preserved Peer's work");
  assert.equal(idleIsFinish([ev(2, "spawn_dispatched"), ev(4, "gate_finished", { verdict: "green" }), ev(5, "respawn_dispatched")], "T"), false, "a respawn starts a new run");
});

test("the needs-human terminal (null lane, denied-again): a second denial after the spent poke ends the watch with its evidence on the ledger", async (t) => {
  const harness = await leadHarness(t, () => null, growingTimeline());
  try {
    harness.denial("caught");
    const terminals: { fate?: string; reason?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      graceMs: 10,
      missingDeadMs: 60, // the timeline grows — the life signal keeps the slow door shut
      log: () => {},
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
      },
    });

    await until_(() => assert.ok(harness.factory.ledger.events.some((e) => e.event === "repoke_dispatched")), 5000);
    assert.equal(terminals.length, 0, "the watch survives the null lane — growth is the life signal and the denial is the Lead's to answer (missingDeadMs=60 and many ticks in)");
    // The agent re-attempts the denied act only once the old death window is
    // well past — the survival itself is what this stretch proves, so the
    // second denial must not race it. 500ms, not a tighter "well past the
    // 60ms window" margin: under the full parallel suite a 10ms poll loop can
    // be starved past 150ms whole (measured while landing v0.0.20 ticket 06 —
    // the base suite sat just under the cliff), and the stretch only needs
    // the denial later than the death window for `fetches > 3` to stay an
    // honest survival claim on a loaded box.
    setTimeout(() => harness.denial("caught again"), 500);
    await run;

    const line = harness.factory.ledger.events.find((e) => e.event === "needs_human") as { reason: string; evidence: { denial: number; repoke: number } };
    const spend = harness.factory.ledger.events.find((e) => e.event === "repoke_dispatched") as { seq: number };
    const denials = harness.factory.ledger.events.filter((e) => e.event === "permit_denied") as { seq: number }[];
    assert.equal(line.reason, "denied-again");
    assert.deepEqual(line.evidence, { denial: denials[1].seq, repoke: spend.seq }, "the evidence names the NEW denial and the spend");
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].fate, "needs-human");
    assert.match(terminals[0].reason ?? "", /denied-again/);
    assert.ok(harness.fetches > 3, "the null lane kept polling past the old death window — life beat the null (design §5)");
    assert.deepEqual(harness.processedKinds(), ["needs_human", "repoke"], "poke and named end through the real spool");
  } finally {
    harness.stop();
  }
});

test("the needs-human terminal (null lane, silent-after-repoke): silence since the spent poke is the named end", async (t) => {
  const harness = await leadHarness(t, () => null);
  try {
    harness.denial("caught");
    const terminals: { fate?: string; reason?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      graceMs: 10,
      reStallMs: 150,
      log: () => {},
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
      },
    });
    await run;

    const line = harness.factory.ledger.events.find((e) => e.event === "needs_human") as { reason: string; evidence: { denial: number; repoke: number } };
    const spend = harness.factory.ledger.events.find((e) => e.event === "repoke_dispatched") as { seq: number };
    const denialSeq = (harness.factory.ledger.events.find((e) => e.event === "permit_denied") as { seq: number }).seq;
    assert.equal(line.reason, "silent-after-repoke");
    assert.deepEqual(line.evidence, { denial: denialSeq, repoke: spend.seq }, "the evidence names the stall's own denial and the spend");
    assert.equal(terminals[0].fate, "needs-human");
    assert.match(terminals[0].reason ?? "", /silent-after-repoke/);
  } finally {
    harness.stop();
  }
});

test("the null lane's finish signal: after the poke, a claim on the ledger ends the task green (the readme2 arc)", async (t) => {
  const harness = await leadHarness(t, () => null, growingTimeline());
  try {
    harness.denial("caught");
    const terminals: { fate?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      graceMs: 10,
      log: () => {},
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string }) });
      },
    });
    await until_(() => assert.ok(harness.factory.ledger.events.some((e) => e.event === "repoke_dispatched")), 5000);
    harness.claimGreen();
    await run;
    assert.deepEqual(terminals.map((x) => x.fate), ["finished"], "the verdict on the ledger is the null lane's finish — the watch survived to witness it");
  } finally {
    harness.stop();
  }
});

test("the slow door: null snapshots, a timeline that answers but never grows past the bound is substrate death, the meter landing at that terminal; the Lead never fires", async (t) => {
  const harness = await leadHarness(t, () => null, stillTimeline(45));
  try {
    const terminals: { fate?: string; reason?: string }[] = [];
    await observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      missingDeadMs: 80,
      log: () => {},
      onTerminal: async (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
        // runDriver's own terminal callback, verbatim in shape: the captured
        // usage rides one meter request through the real spool.
        const request = { id: `meter-${entry.task}`, kind: "meter", task: entry.task, provider: "claude", usage: entry.usage ?? {}, agent: entry.agentId };
        submit(harness.spoolRoot, request);
        await awaitReply(harness.spoolRoot, request.id, 5000);
      },
    });
    assert.equal(terminals.length, 1, "onTerminal fired exactly once");
    assert.equal(terminals[0].fate, "died");
    assert.match(terminals[0].reason ?? "", /no timeline growth for \d+s — substrate death \(the slow door\)/);
    const meter = harness.factory.ledger.events.findLast((e) => e.event === "meter_written") as { usage?: Record<string, unknown> } | undefined;
    assert.ok(meter, "the meter lands at the real death terminal — through the real spool, the plugin appending the line");
    assert.deepEqual(meter?.usage ?? {}, {}, "the honest empty capture — the null lane reported nothing to a dead agent's poll");
    assert.deepEqual(harness.processedKinds(), ["meter"], "the meter is the death terminal's one spool act — no Lead line ever fires");
    assert.equal(harness.factory.ledger.events.filter((e) => e.event === "repoke_dispatched").length, 0, "no denial evidence, no poke — visible-but-unactionable");
  } finally {
    harness.stop();
  }
});

test("the fast door opens only on the not-found answer: another rpc error never kills, and the ledger finish still runs (the thrown rpc_error envelope)", async (t) => {
  const harness = await leadHarness(t, () => null, rpcErrorTimeline("daemon exploded"));
  try {
    const logs: string[] = [];
    const terminals: { fate?: string; reason?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      log: (message) => logs.push(message),
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
      },
    });
    setTimeout(() => harness.claimGreen(), 120);
    await run;
    assert.deepEqual(terminals.map((x) => x.fate), ["finished"], "an un-understood daemon answer defers the death question — it never opens the door, and the verdict still finishes the task");
    assert.ok(logs.some((m) => /timeline read failed \(daemon exploded\) — retrying next poll/.test(m)), "the odd answer is visible in the log, retried every poll");
  } finally {
    harness.stop();
  }
});

test("the fast door opens only on the not-found answer: an error-named PAYLOAD never kills either — the live daemon's failure shape, logged and retried (the judged run's central finding)", async (t) => {
  const harness = await leadHarness(t, () => null, payloadErrorTimeline("daemon exploded"));
  try {
    const logs: string[] = [];
    const terminals: { fate?: string; reason?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      log: (message) => logs.push(message),
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
      },
    });
    setTimeout(() => harness.claimGreen(), 120);
    await run;
    assert.deepEqual(terminals.map((x) => x.fate), ["finished"], "a resolved error payload defers the death question exactly like the envelope — never a death, never folded as no-growth");
    assert.ok(logs.some((m) => /timeline read failed \(daemon exploded\) — retrying next poll/.test(m)), "the odd answer is visible in the log, retried every poll");
  } finally {
    harness.stop();
  }
});

test("the fast door: the timeline's own not-found answer at zero ledger life is substrate death, the daemon's words verbatim — through the RESOLVED payload the live daemon sends", async (t) => {
  const harness = await leadHarness(t, () => null, notFoundTimeline());
  try {
    const terminals: { fate?: string; reason?: string }[] = [];
    await observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      log: () => {},
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
      },
    });
    assert.equal(terminals.length, 1, "the door is immediate — no window is waited out");
    assert.equal(terminals[0].fate, "died");
    assert.match(terminals[0].reason ?? "", /Agent not found: ag-lead1 — substrate death \(the fast door: the timeline's own answer\)/);
    assert.deepEqual(harness.processedKinds(), [], "no Lead act fires — the probe's bogus-UUID shape, nothing to answer");
  } finally {
    harness.stop();
  }
});

test("the contradiction (defense-in-depth, ADR 0007 §4): timeline not-found BUT post-spawn ledger life — the watch survives on the ledger predicate, v0.0.10's arc whole", async (t) => {
  const harness = await leadHarness(t, () => null, notFoundTimeline());
  try {
    harness.denial("caught");
    const terminals: { fate?: string; reason?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      graceMs: 10,
      missingDeadMs: 60, // the fast door never opens while the ledger contradicts it — the bound is moot
      log: () => {},
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
      },
    });
    await until_(() => assert.ok(harness.factory.ledger.events.some((e) => e.event === "repoke_dispatched")), 5000);
    assert.equal(terminals.length, 0, "not-found + ledger life is not a death — the denial is the Lead's to answer");
    harness.claimGreen();
    await run;
    assert.deepEqual(terminals.map((x) => x.fate), ["finished"], "the watch survived to witness the claim — exactly the v0.0.10 continuation");
  } finally {
    harness.stop();
  }
});

test("growth resets the slow door's clock: death lands a full bound after the LAST growth, not the first stillness", async (t) => {
  const MISSING = 300;
  let fetches = 0;
  let seqEnd = 45;
  let lastGrowthAt = 0;
  const harness = await leadHarness(t, () => null, () => {
    fetches += 1;
    // fetch 1 is the birth growth (-1 -> 45); fetches 2+ sit still, except
    // a mid-window spurt (fetches 5-9) that must restart the clock.
    if (fetches >= 5 && fetches <= 9) {
      seqEnd += 1;
      lastGrowthAt = Date.now();
    }
    return { requestId: "r", entries: [{ seqEnd }] };
  });
  try {
    const terminals: { fate?: string; reason?: string }[] = [];
    let deathAt = 0;
    await observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      missingDeadMs: MISSING,
      log: () => {},
      onTerminal: (entry) => {
        deathAt = Date.now();
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
      },
    });
    assert.equal(terminals[0].fate, "died", "stillness after the spurt still kills — the door only ever opens on true stillness");
    assert.match(terminals[0].reason ?? "", /the slow door/);
    assert.ok(lastGrowthAt > 0, "the spurt was observed");
    assert.ok(deathAt - lastGrowthAt >= MISSING, `death came a full bound after the last growth (${deathAt - lastGrowthAt}ms >= ${MISSING}ms) — a stuck clock would have died inside the first window`);
  } finally {
    harness.stop();
  }
});

test("healthy ask-less work: null snapshots + a growing timeline, the claim finishes green — zero Lead lines, growth beats the bound", async (t) => {
  const harness = await leadHarness(t, () => null, growingTimeline());
  try {
    const terminals: { fate?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      missingDeadMs: 80, // the claim lands at ~150ms — past the bound the v0.0.10 null-death would have eaten
      log: () => {},
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string }) });
      },
    });
    setTimeout(() => harness.claimGreen(), 150);
    await run;
    assert.deepEqual(terminals.map((x) => x.fate), ["finished"], "the verdict on the ledger is the null lane's finish — the growing timeline kept the watch alive past the bound");
    assert.deepEqual(harness.processedKinds(), [], "zero Lead acts through the real spool — no denial ever landed");
    assert.equal(
      harness.factory.ledger.events.filter((e) => e.event === "repoke_dispatched" || e.event === "repoke_refused" || e.event === "needs_human").length,
      0,
      "the ledger carries no Lead line — the Arm A discipline",
    );
  } finally {
    harness.stop();
  }
});

test("multi-attempt survival on the null lane (ADR 0008 §1 / Q2): continueOnLedger keeps watching after Attempt 1 finishes red and commits finished only when Attempt 2 finishes green", async (t) => {
  const harness = await leadHarness(t, () => null, growingTimeline());
  try {
    const terminals: { fate?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      missingDeadMs: 200,
      log: () => {},
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string }) });
      },
    });

    // Attempt 1 lands red on the ledger: the null lane must NOT exit early.
    harness.factory.ledger.append({ event: "claim_reported", task: "LEAD1", attempt: 1, sha: "a1b2c3d", agent: "ag-lead1" });
    harness.factory.ledger.append({ event: "gate_finished", task: "LEAD1", attempt: 1, exit: 1, verdict: "red", note: "test failed", sha: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0" });

    await until_(() => assert.ok(harness.fetches >= 3), 5000);
    assert.equal(terminals.length, 0, "a red Attempt 1 (< MAX_ATTEMPTS) must not end the watch — the agent is still fixing its branch");

    // Attempt 2 lands green: now the watch commits fate: "finished".
    harness.factory.ledger.append({ event: "claim_reported", task: "LEAD1", attempt: 2, sha: "f1e2d3c", agent: "ag-lead1" });
    harness.factory.ledger.append({ event: "gate_finished", task: "LEAD1", attempt: 2, exit: 0, verdict: "green", note: "", sha: "f1e2d3c4b5a6987654321f0e1d2c3b4a5f6e7d8" });

    await run;
    assert.deepEqual(terminals.map((x) => x.fate), ["finished"]);
    assert.equal(harness.factory.ledger.events.filter((e) => e.event === "needs_human").length, 0);
  } finally {
    harness.stop();
  }
});

test("the attempt-ceiling terminal (ADR 0008 §1): when Attempt 3 finishes red, observeTasks writes needs_human (attempt-ceiling) with { attempt: 3, gate } evidence and ends", async (t) => {
  const harness = await leadHarness(t, () => null, growingTimeline());
  try {
    const terminals: { fate?: string; reason?: string }[] = [];
    const run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      missingDeadMs: 200,
      log: () => {},
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
      },
    });

    // Attempts 1 and 2 finish red; the watch keeps going.
    for (const attempt of [1, 2]) {
      harness.factory.ledger.append({ event: "claim_reported", task: "LEAD1", attempt, sha: "a1b2c3d", agent: "ag-lead1" });
      harness.factory.ledger.append({ event: "gate_finished", task: "LEAD1", attempt, exit: 1, verdict: "red", note: "red", sha: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0" });
    }
    await until_(() => assert.ok(harness.fetches >= 3), 5000);
    assert.equal(terminals.length, 0, "Attempts 1 and 2 red do not trip attempt-ceiling");

    // Attempt 3 finishes red: attempt-ceiling fires through the real spool.
    harness.factory.ledger.append({ event: "claim_reported", task: "LEAD1", attempt: 3, sha: "a1b2c3d", agent: "ag-lead1" });
    const gate3 = harness.factory.ledger.append({
      event: "gate_finished",
      task: "LEAD1",
      attempt: 3,
      exit: 1,
      verdict: "red",
      note: "still red",
      sha: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
    });

    await run;
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].fate, "needs-human");
    assert.match(terminals[0].reason ?? "", new RegExp(`attempt-ceiling \\(attempt 3, gate seq ${gate3.seq}\\)`));
    const nh = harness.factory.ledger.events.find((e) => e.event === "needs_human") as { reason: string; evidence: { attempt: number; gate: number } } | undefined;
    assert.ok(nh, "needs_human landed on the ledger through the real spool");
    assert.equal(nh?.reason, "attempt-ceiling");
    assert.deepEqual(nh?.evidence, { attempt: 3, gate: gate3.seq });
  } finally {
    harness.stop();
  }
});

test("automatic Respawn on Substrate death (ADR 0008 §2): meters dead Agent 1, cleans uncommitted worktree fragments, keys agent.create.request by respawn_dispatched.seq, and watches Agent 2 to green", async (t) => {
  let seqEnd = 50;
  const harness = await leadHarness(
    t,
    () => null,
    (agentId) => {
      if (agentId === "ag-lead1") return { requestId: "r", error: "Agent not found: ag-lead1" };
      seqEnd += 1;
      return { requestId: "r", entries: [{ seqEnd }] };
    },
  );
  try {
    // Dirty the workspace with an uncommitted tracked edit and an untracked file left by dead Agent 1.
    const trackedPath = join(harness.workspace, "src", "format.ts");
    const originalTracked = readFileSync(trackedPath, "utf8");
    writeFileSync(trackedPath, "half-written broken edit\n");
    const untrackedPath = join(harness.workspace, "src", "leftover.tmp");
    writeFileSync(untrackedPath, "untracked leftover\n");

    const terminals: { fate?: string; agentId?: string }[] = [];
    const entry = { task: "LEAD1", agentId: "ag-lead1", workspace: harness.workspace, provider: "claude/pm-frozen" };
    const run = observeTasks(harness.rpc, [entry], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      provider: "claude/opus-4-7",
      log: () => {},
      onTerminal: (e) => {
        terminals.push({ ...(e.terminal as { fate?: string }), agentId: e.agentId });
      },
    });

    // Wait for the respawn_dispatched line and the replacement agent creation.
    await until_(() => {
      assert.ok(harness.factory.ledger.events.some((e) => e.event === "respawn_dispatched"));
      assert.equal(entry.agentId, "ag-lead2");
    }, 5000);

    // Dead Agent 1 was metered before the replacement started.
    const metersAfterRespawn = harness.factory.ledger.events.filter((e) => e.event === "meter_written") as { agent?: string; provider?: string }[];
    assert.equal(metersAfterRespawn.length, 1, "dead Agent 1 metered before Respawn");
    assert.equal(metersAfterRespawn[0].agent, "ag-lead1");
    assert.equal(metersAfterRespawn[0].provider, "claude/pm-frozen");

    // Uncommitted worktree fragments were cleaned before Agent 2 was created.
    assert.equal(readFileSync(trackedPath, "utf8"), originalTracked, "git checkout -- . restored tracked file");
    assert.ok(!readdirSync(join(harness.workspace, "src")).includes("leftover.tmp"), "git clean -fd removed untracked file");

    // Replacement agent create was keyed by LEAD1-respawn-<seq>.
    const respawnEvt = harness.factory.ledger.events.find((e) => e.event === "respawn_dispatched") as { seq: number; died_agent: string; provider: string } | undefined;
    assert.equal(respawnEvt?.died_agent, "ag-lead1");
    assert.equal(respawnEvt?.provider, "claude/pm-frozen", "respawn preserves the entry's bound lane over the CLI default");
    const createMsg = harness.sent.find((m) => m.type === "agent.create.request") as { idempotencyKey?: string } | undefined;
    assert.equal(createMsg?.idempotencyKey, `LEAD1-respawn-${respawnEvt?.seq}`);

    // Now replacement Agent 2 claims green and finishes the task.
    harness.claimGreen("ag-lead2");
    await run;
    assert.deepEqual(terminals, [{ fate: "finished", agentId: "ag-lead2" }]);
  } finally {
    harness.stop();
  }
});

test("the died-after-respawn terminal (ADR 0008 §2): when replacement Agent 2 also dies, observeTasks meters Agent 2, writes needs_human (died-after-respawn), and ends without a second respawn", async (t) => {
  const harness = await leadHarness(
    t,
    () => null,
    (agentId) => ({ requestId: "r", error: `Agent not found: ${agentId}` }),
  );
  try {
    const terminals: { fate?: string; reason?: string }[] = [];
    const entry = { task: "LEAD1", agentId: "ag-lead1", workspace: harness.workspace };
    await observeTasks(harness.rpc, [entry], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      provider: "claude/opus-4-7",
      log: () => {},
      onTerminal: (e) => {
        terminals.push({ ...(e.terminal as { fate?: string; reason?: string }) });
      },
    });

    const spawnEvt = harness.factory.ledger.events.find((e) => e.event === "spawn_dispatched") as { seq: number };
    const respawnEvts = harness.factory.ledger.events.filter((e) => e.event === "respawn_dispatched") as { seq: number; died_agent: string }[];
    assert.equal(respawnEvts.length, 1, "exactly one automatic Respawn dispatched");
    assert.equal(respawnEvts[0].died_agent, "ag-lead1");

    // Both dead agents (ag-lead1 and ag-lead2) were metered.
    const meters = harness.factory.ledger.events.filter((e) => e.event === "meter_written") as { agent?: string }[];
    assert.deepEqual(
      meters.map((m) => m.agent),
      ["ag-lead1", "ag-lead2"],
      "both dead agents metered in order",
    );

    // needs_human (died-after-respawn) landed with { spawn, respawn } evidence.
    const nh = harness.factory.ledger.events.find((e) => e.event === "needs_human") as
      | { reason: string; evidence: { spawn: number; respawn: number } }
      | undefined;
    assert.ok(nh, "needs_human written on second death");
    assert.equal(nh?.reason, "died-after-respawn");
    assert.deepEqual(nh?.evidence, { spawn: spawnEvt.seq, respawn: respawnEvts[0].seq });

    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].fate, "needs-human");
    assert.match(
      terminals[0].reason ?? "",
      new RegExp(`died-after-respawn \\(spawn seq ${spawnEvt.seq}, respawn seq ${respawnEvts[0].seq}\\)`),
    );
  } finally {
    harness.stop();
  }
});

/** Waits (bounded) until the assertion holds — the spool answers asynchronously by design. */
async function until_(assertion: () => void, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      assertion();
      return;
    } catch (err) {
      if (Date.now() >= deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

test("v0.0.23 (ADR 0015 §6): createTaskAgent and observeTasks pass parent: leadAgentId, workspaceId, labels: { seat: 'agent', project, task }, and auto-archive superseded/finished workers", async (t) => {
  const sent: Record<string, unknown>[] = [];
  const fakeRpcModern = {
    features: { creationLifecycle: true },
    async request(msg: Record<string, unknown>) {
      sent.push(msg);
      return { agent: { id: `ag-${sent.length}` } };
    },
  };
  await createTaskAgent(fakeRpcModern as unknown as Parameters<typeof createTaskAgent>[0], {
    task: "T-04",
    provider: "opencode",
    model: "glm-5.1",
    cwd: "/ws/t04",
    brief: "do T-04",
    parent: "lead-agent-1",
    workspaceId: "ws-wt-t04",
    projectSlug: "repo-123456",
  });
  assert.equal(sent[0].type, "agent.create.request");
  assert.equal(sent[0].parent, "lead-agent-1");
  assert.equal(sent[0].workspaceId, "ws-wt-t04");
  assert.deepEqual(sent[0].labels, { seat: "agent", project: "repo-123456", task: "T-04" });

  const fakeRpcLegacy = {
    features: { creationLifecycle: false },
    async request(msg: Record<string, unknown>) {
      sent.push(msg);
      return { agent: { id: `ag-${sent.length}` } };
    },
  };
  await createTaskAgent(fakeRpcLegacy as unknown as Parameters<typeof createTaskAgent>[0], {
    task: "T-04",
    provider: "opencode",
    cwd: "/ws/t04",
    brief: "do T-04",
    parentAgentId: "lead-agent-1",
    workspaceId: "ws-wt-t04",
    projectSlug: "repo-123456",
  });
  assert.equal(sent[1].type, "create_agent_request");
  assert.equal(sent[1].parent, "lead-agent-1", "parentAgentId parameter maps to parent on the create request");
  assert.equal(sent[1].workspaceId, "ws-wt-t04");
  assert.deepEqual(sent[1].labels, { seat: "agent", project: "repo-123456", task: "T-04" });

  // End-to-end through observeTasks: respawn forwards leadAgentId, workspaceId, projectSlug from spool reply and archives died/finished agents.
  let seqEnd = 50;
  const harness = await leadHarness(
    t,
    () => null,
    (agentId) => {
      if (agentId === "ag-lead1") return { requestId: "r", error: "Agent not found: ag-lead1" };
      seqEnd += 1;
      return { requestId: "r", entries: [{ seqEnd }] };
    },
  );
  try {
    const { resolveProject, writeProjectRegistration } = await import("../plugin/server/core/project.ts");
    const resolved = resolveProject(harness.workspace);
    assert.ok(resolved.ok);
    writeProjectRegistration(harness.stateDir, resolved.slug, {
      root: resolved.root,
      lead: "lead-seat-99",
      workspaceId: "ws-proj-99",
      paseoProjectId: "prj-99",
      taskWorkspaces: { LEAD1: "ws-wt-lead1" },
    });

    const entry = { task: "LEAD1", agentId: "ag-lead1", workspace: harness.workspace };
    const run = observeTasks(harness.rpc, [entry], {
      pollMs: 10,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      provider: "claude/opus-4-7",
      log: () => {},
      onTerminal: () => {},
    });

    await until_(() => {
      assert.equal(entry.agentId, "ag-lead2");
    }, 5000);

    const createMsg = harness.sent.find((m) => m.type === "agent.create.request");
    assert.ok(createMsg, "respawn sent agent.create.request");
    assert.equal(createMsg.parent, "lead-seat-99");
    assert.equal(createMsg.workspaceId, "ws-wt-lead1");
    assert.deepEqual(createMsg.labels, { seat: "agent", project: resolved.slug, task: "LEAD1" });

    harness.claimGreen("ag-lead2");
    await run;

    const archivedIds = harness.sent
      .filter((m) => m.type === "archive_agent_request")
      .map((m) => m.agentId);
    assert.ok(archivedIds.includes("ag-lead1"), "superseded dead worker ag-lead1 archived");
    assert.ok(archivedIds.includes("ag-lead2"), "settled replacement worker ag-lead2 archived");
  } finally {
    harness.stop();
  }
});

test("leadDecision and taskOutcome scope to the task's current Contract epoch (v0.0.24)", () => {
  const ts = "2026-06-01T00:00:00.000Z";
  const events = [
    { seq: 1, ts, event: "contract_set", task: "T-01", workspace: "/w", gate: "false", artifact: "a" },
    { seq: 2, ts, event: "spawn_dispatched", task: "T-01", provider: "opencode/m", arity: 1 },
    { seq: 3, ts, event: "gate_finished", task: "T-01", attempt: 3, exit: 1, verdict: "red", note: "fail", sha: "deadbeef" },
    { seq: 4, ts, event: "report_written", task: "T-01", attempt: 3, path: "/r/report-T-01-3.md" },
    { seq: 5, ts, event: "permit_denied", task: "T-01", agent: "ag-1", name: "Bash", kind: "tool", rule: "policy:S1", reason: "r" },
    { seq: 6, ts, event: "repoke_dispatched", task: "T-01", agent: "ag-1" },
    { seq: 7, ts, event: "needs_human", task: "T-01", reason: "attempt-ceiling", evidence: { attempt: 3, gate: 3 } },
    { seq: 8, ts, event: "contract_set", task: "T-01", workspace: "/w", gate: "true", artifact: "a" },
  ];
  assert.deepEqual(leadDecision(events, "T-01", Date.parse(ts) + 60_000), { act: "clear" });
  assert.deepEqual(taskOutcome(events, "T-01"), {
    attempt: 0,
    verdict: undefined,
    sha: undefined,
    reportPath: undefined,
    allowed: 0,
    denied: 0,
    blocked: 0,
    accepted: false,
  });
});


// ---- the run provider's Project scoping (v0.0.38, ADR 0026 §3) --------------------------------

test("resolveRunProvider threads projectSlug: the Project's worker lane wins over the machine table, an explicit --provider still wins, and a broken project override is a named refusal", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const workspace = join(dir, "ws");
  copyFixture("sample-workspace", workspace);
  gitCommitAll(workspace);
  const resolved = resolveProject(workspace);
  assert.ok(resolved.ok, resolved.ok ? "" : resolved.reason);
  const slug = resolved.ok ? resolved.slug : "";

  // Machine table names one worker; the Project's override names another.
  saveLanes(stateDir, { worker: "claude/claude-opus-4-6" });
  saveLanes(stateDir, { worker: "opencode/glm-5.1" }, slug);

  assert.deepEqual(resolveRunProvider(stateDir, undefined, slug), { ok: true, provider: "opencode/glm-5.1" }, "the Project's worker override is honored (v0.0.38)");
  assert.deepEqual(resolveRunProvider(stateDir, undefined), { ok: true, provider: "claude/claude-opus-4-6" }, "no slug keeps the machine table (the v0.0.13 law)");
  assert.deepEqual(resolveRunProvider(stateDir, "copilot/gpt-5.4", slug), { ok: true, provider: "copilot/gpt-5.4" }, "an explicit --provider still wins (ADR 0009 §3 precedence)");

  // A broken project override is a named refusal naming the Project's file.
  writeFileSync(projectLanesPath(stateDir, slug), "{ broken");
  const broken = resolveRunProvider(stateDir, undefined, slug);
  assert.ok(!broken.ok);
  assert.match(broken.reason, new RegExp(slug));
  assert.equal(existsSync(lanesPath(stateDir)), true, "the machine file stands untouched by the refusal");
});

/** Runs the Owner CLI as a child process — the test/cli.test.ts pattern, plus the cwd knob the run resolver's fallback anchor reads. */
function runOwnerCli(args: string[], extraEnv: Record<string, string>, options: { cwd?: string } = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const ownerCli = join(repoRoot, "plugin", "bin", "factory.mjs");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ownerCli, ...args], { env: { ...process.env, ...extraEnv }, ...(options.cwd === undefined ? {} : { cwd: options.cwd }) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const killer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("close", (status) => {
      clearTimeout(killer);
      resolve({ status, stdout, stderr });
    });
  });
}

test("factory run resolves the first task's Contract.workspace Project when --provider is omitted, and falls back to the cwd Project when no contract names one (v0.0.38, ADR 0026 §3)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const workspace = join(dir, "ws");
  copyFixture("sample-workspace", workspace);
  gitCommitAll(workspace);
  const second = join(dir, "ws2");
  copyFixture("sample-workspace", second);
  gitCommitAll(second);

  const { createFactory } = await import("../plugin/server/core/factory.ts");
  const factory = createFactory({ stateDir });
  factory.setContract({ task: "RUNSCOPE1", workspace, gate: "true", artifact: "src/format.ts" });

  // Machine worker vs the first task's Project worker — the banner names which one resolved.
  saveLanes(stateDir, { worker: "claude/claude-opus-4-6" });
  const slug = resolveProject(workspace);
  const slug2 = resolveProject(second);
  assert.ok(slug.ok && slug2.ok);
  saveLanes(stateDir, { worker: "opencode/glm-5.1" }, slug.ok ? slug.slug : "");
  saveLanes(stateDir, { worker: "claude/claude-haiku-4-5" }, slug2.ok ? slug2.slug : "");
  const env = { PASEO_HOME: home };

  // No daemon lives here — the run dies right after the banner, which is the seam under test.
  const scoped = await runOwnerCli(["run", "RUNSCOPE1"], env);
  assert.equal(scoped.status, 2);
  assert.match(scoped.stdout, /cannot reach the daemon/);
  assert.match(scoped.stdout, /— provider opencode\/glm-5\.1/, "the first task's Contract.workspace Project worker lane resolved");

  const explicit = await runOwnerCli(["run", "RUNSCOPE1", "--provider", "copilot/gpt-5.4"], env);
  assert.equal(explicit.status, 2);
  assert.match(explicit.stdout, /— provider copilot\/gpt-5\.4/, "an explicit --provider overrides the Project lane (ADR 0009 §3)");

  // No contract for the task: the cwd's Project is the anchor (here ws2 via the child's cwd).
  const cwdAnchored = await runOwnerCli(["run", "NOLANE1"], env, { cwd: second });
  assert.equal(cwdAnchored.status, 2);
  assert.match(cwdAnchored.stdout, /— provider claude\/claude-haiku-4-5/, "the current working directory's Project worker lane resolved");
});


test("pre-contracted wave starts at the landed checkpoint unless its current epoch already claimed", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const workspace = join(dir, "repo");
  copyFixture("sample-workspace", workspace);
  const base = gitCommitAll(workspace);
  writeFileSync(join(workspace, "foundation.txt"), "wave one landed\n");
  const checkpoint = gitCommitChanges(workspace, "land foundation");
  const contract = { workspace, base, seq: 10 };
  const stateDir = join(dir, "state");
  for (const [name, events, expected] of [
    ["next-wave", [{ seq: 11, event: "attempt_accepted", task: "T-01" }], checkpoint],
    ["claimed", [{ seq: 11, event: "claim_reported", task: "claimed" }, { seq: 12, event: "attempt_accepted", task: "T-01" }], base],
    ["old-accept", [{ seq: 9, event: "attempt_accepted", task: "T-01" }], base],
    ["new-epoch", [{ seq: 9, event: "claim_reported", task: "new-epoch" }, { seq: 11, event: "attempt_accepted", task: "T-01" }], checkpoint],
    ["unrelated-claim", [{ seq: 11, event: "claim_reported", task: "other" }, { seq: 12, event: "attempt_accepted", task: "T-01" }], checkpoint],
    ["no-events", [], base],
  ] as const) {
    const prepared = prepareTaskWorkspace(stateDir, contract, name, events);
    assert.ok(prepared.ok, prepared.ok ? "" : prepared.reason);
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: prepared.cwd, encoding: "utf8" }).trim(), expected, name);
    assert.equal(existsSync(join(prepared.cwd, "foundation.txt")), expected === checkpoint, name);
  }
});

// ---- per-dispatch thinking effort riding the driver's spawn submission (v0.5.0 ticket 04, ADR 0054 §4) ----

test("driverSpawnRequest carries the per-dispatch thinking tier and its reason onto the spawn submission — and omits both when absent", () => {
  const withTier = driverSpawnRequest({
    id: "sp-th-1",
    task: "TH-D",
    provider: "zcode/GLM-5.3:high",
    arity: 1,
    worktree: "/tmp/worktrees/TH-D",
    thinking: "xhigh",
    thinkingReason: "Two subsystems move together — heavy verification burden.",
  });
  assert.deepEqual(withTier, {
    id: "sp-th-1",
    kind: "spawn",
    task: "TH-D",
    provider: "zcode/GLM-5.3:high",
    arity: 1,
    worktree: "/tmp/worktrees/TH-D",
    thinking: "xhigh",
    thinkingReason: "Two subsystems move together — heavy verification burden.",
  });
  // The ordinary run is byte-identical to today: no tier, no reason, no fields.
  const bare = driverSpawnRequest({ id: "sp-th-2", task: "TH-D2", provider: "pi/zai/glm-5.3", arity: 2 });
  assert.deepEqual(bare, { id: "sp-th-2", kind: "spawn", task: "TH-D2", provider: "pi/zai/glm-5.3", arity: 2 });
});

test("effectiveCreateLane prefers the spool's thinking-resolved lane when a tier was requested", () => {
  assert.equal(
    effectiveCreateLane({ resolvedProvider: "zcode/GLM-5.3:max", provider: "zcode/GLM-5.3:high" }),
    "zcode/GLM-5.3:max",
    "the driver's own agent create honors the plugin's provider-adaptive resolution",
  );
  assert.equal(
    effectiveCreateLane({ resolvedProvider: undefined, provider: "pi/zai/glm-5.3" }),
    "pi/zai/glm-5.3",
    "without a tier the configured lane the driver resolved locally stands",
  );
});

test("ADR 0068 idleIsFinish and observeTasks hold an idle Peer peacefully while gate_queued is open until settlement", async (t) => {
  const mk = (seq: number, event: string, extra: Record<string, unknown> = {}) =>
    ({ seq, event, task: "LEAD1", ts: "2026-11-22T00:00:00.000Z", ...extra }) as never;
  assert.equal(
    idleIsFinish([mk(1, "contract_set"), mk(2, "spawn_dispatched"), mk(3, "gate_queued", { attempt: 1, sha: "abc" })], "LEAD1"),
    false,
    "open gate_queued is NOT a Peer-terminal outcome — idle Peer stays held",
  );

  const harness = await leadHarness(
    t,
    () => ({ status: "idle", attentionReason: "finished", pendingPermissions: [] }),
    () => ({ entries: [] }),
  );
  let settled = false;
  let run: Promise<unknown> | undefined;
  try {
    harness.factory.ledger.append({ event: "gate_queued", task: "LEAD1", attempt: 1, sha: "deadbeef", id: "gq-drv-1", agent: "ag-lead1" });
    const logs: string[] = [];
    const terminals: { fate?: string; reason?: string }[] = [];
    run = observeTasks(harness.rpc, [{ task: "LEAD1", agentId: "ag-lead1" }], {
      pollMs: 15,
      stateDir: harness.stateDir,
      spoolRoot: harness.spoolRoot,
      graceMs: 10,
      missingDeadMs: 80,
      log: (message) => logs.push(message),
      onTerminal: (entry) => {
        terminals.push({ ...(entry.terminal as { fate?: string; reason?: string }) });
      },
    });
    await new Promise((r) => setTimeout(r, 150));
    const holdsCount = terminals.length;
    const processed = harness.processedKinds();
    harness.claimGreen();
    settled = true;
    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        run,
        new Promise<never>((_, reject) => {
          guardTimer = setTimeout(() => reject(new Error("observeTasks did not settle after claimGreen")), 3_000);
        }),
      ]);
    } finally {
      clearTimeout(guardTimer);
    }
    assert.equal(holdsCount, 0, "idle Peer held past missingDeadMs while gate_queued is open");
    assert.deepEqual(processed, [], "driver submits no repoke/needs_human while gate_queued is open");
    assert.ok(logs.some((m) => /Gate is queued\/running/i.test(m)), `expected Gate queued hold log, got: ${logs.join(" | ")}`);
    assert.deepEqual(terminals.map((x) => x.fate), ["finished"]);
  } finally {
    if (!settled) {
      harness.claimGreen();
      await run?.catch(() => {});
    }
    harness.stop();
  }
});
