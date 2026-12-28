import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitSeatMemoryOnRoot, createFactory, resolveProject } from "../src/index.ts";
import { disposeDir, factoryErrorCode, gitCommitAll, gitCommitChanges, makeTempDir } from "./helpers.ts";

function landingFixture(t: TestContext) {
  const dir = makeTempDir("factory-landing-");
  disposeDir(t, dir);
  const workspace = join(dir, "repo");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "app.txt"), "before\n");
  writeFileSync(join(workspace, "package.json"), '{"name":"landing-fixture"}\n');
  const base = gitCommitAll(workspace);
  const factory = createFactory({ stateDir: join(dir, "state") });
  const task = "LAND";
  const worktree = join(dir, "worktree");
  execFileSync("git", ["worktree", "add", "-b", `factory/${task}`, worktree, base], { cwd: workspace, stdio: "pipe" });
  factory.setContract({ task, workspace, gate: "true", artifact: "app.txt" });
  assert.equal(factory.requestSpawn({ task, provider: "claude", arity: 1, worktree }).outcome, "dispatched");
  writeFileSync(join(worktree, "app.txt"), "after\n");
  const claimed = gitCommitChanges(worktree, "implement application");
  return { dir, factory, task, workspace, worktree, base, claimed };
}

test("untracked test outputs in root and worktree do not block claim or landing", async (t) => {
  const { factory, task, workspace, worktree, claimed } = landingFixture(t);
  for (const cwd of [workspace, worktree]) {
    for (const name of ["playwright-report", "test-results", "coverage", ".nyc_output", "app-snapshots", "artifacts/playwright-report", "results/nested/test-results", "nested/node_modules/pkg"]) {
      mkdirSync(join(cwd, name), { recursive: true });
      writeFileSync(join(cwd, name, "output.txt"), "test output\n");
    }
  }
  assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
  assert.equal((await factory.accept({ task, attempt: 1 })).landing, "landed");
  assert.equal(readFileSync(join(workspace, "app.txt"), "utf8"), "after\n");
  assert.equal(existsSync(worktree), false);
});

test("accept retries a pending landing after root cleanup and settles it exactly once", async (t) => {
  const { factory, task, workspace, worktree, claimed } = landingFixture(t);
  assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
  writeFileSync(join(workspace, "owner.txt"), "owner edit\n");
  assert.equal((await factory.accept({ task, attempt: 1 })).landing, "pending-conflict");
  assert.equal(existsSync(worktree), true);
  rmSync(join(workspace, "owner.txt"));
  assert.equal((await factory.accept({ task, attempt: 1 })).landing, "landed");
  const acceptances = factory.ledger.eventsFor(task).filter((e) => e.event === "attempt_accepted");
  assert.deepEqual(acceptances.map((e) => e.landing), ["pending-conflict", "landed"]);
  await assert.rejects(factory.accept({ task, attempt: 1 }), factoryErrorCode("already-accepted"));
  assert.equal(existsSync(worktree), false);
});

test("pending landing retries preserve newer task commits even when the old claim already landed", async (t) => {
  const { factory, task, workspace, worktree, claimed } = landingFixture(t);
  assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
  writeFileSync(join(workspace, "owner.txt"), "owner edit\n");
  assert.equal((await factory.accept({ task, attempt: 1 })).landing, "pending-conflict");
  writeFileSync(join(worktree, "followup.txt"), "resolved additional work\n");
  const tip = gitCommitChanges(worktree, "finish conflict repair");
  rmSync(join(workspace, "owner.txt"));
  execFileSync("git", ["merge", "--ff-only", claimed], { cwd: workspace, stdio: "pipe" });

  assert.equal((await factory.accept({ task, attempt: 1 })).landing, "landed");
  assert.equal(spawnSync("git", ["merge-base", "--is-ancestor", tip, "HEAD"], { cwd: workspace }).status, 0);
  assert.equal(readFileSync(join(workspace, "followup.txt"), "utf8"), "resolved additional work\n");
  assert.equal(existsSync(worktree), false);
});

test("pending landing can use the surviving task branch after its worktree was removed", async (t) => {
  const { factory, task, workspace, worktree, claimed } = landingFixture(t);
  factory.setContract({ task, workspace, gate: "true", artifact: "app.txt" });
  assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
  writeFileSync(join(workspace, "owner.txt"), "owner edit\n");
  assert.equal((await factory.accept({ task, attempt: 1 })).landing, "pending-conflict");
  writeFileSync(join(worktree, "followup.txt"), "branch repair\n");
  const tip = gitCommitChanges(worktree, "repair before worktree removal");
  execFileSync("git", ["worktree", "remove", "--force", worktree], { cwd: workspace, stdio: "pipe" });
  rmSync(join(workspace, "owner.txt"));
  assert.equal((await factory.accept({ task, attempt: 1 })).landing, "landed");
  assert.equal(spawnSync("git", ["merge-base", "--is-ancestor", tip, "HEAD"], { cwd: workspace }).status, 0);
});

test("a divergent pending task tip stays pending and preserves the worktree", async (t) => {
  const { factory, task, workspace, worktree, claimed, base } = landingFixture(t);
  assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
  writeFileSync(join(workspace, "owner.txt"), "owner edit\n");
  assert.equal((await factory.accept({ task, attempt: 1 })).landing, "pending-conflict");
  execFileSync("git", ["reset", "--hard", base], { cwd: worktree, stdio: "pipe" });
  writeFileSync(join(worktree, "unrelated.txt"), "different history\n");
  gitCommitChanges(worktree, "unrelated branch work");
  rmSync(join(workspace, "owner.txt"));
  const retried = await factory.accept({ task, attempt: 1 });
  assert.equal(retried.landing, "pending-conflict");
  assert.match(retried.landingNote ?? "", /diverged/);
  assert.equal(existsSync(worktree), true);
  assert.equal(readFileSync(join(worktree, "unrelated.txt"), "utf8"), "different history\n");
});

test("artifact exclusions preserve dirty checks for tracked edits and unrelated untracked files", async (t) => {
  await t.test("tracked output remains dirty", async (t) => {
    const { factory, task, worktree } = landingFixture(t);
    mkdirSync(join(worktree, "coverage"));
    writeFileSync(join(worktree, "coverage", "tracked.txt"), "tracked fixture\n");
    const claimed = gitCommitChanges(worktree, "track an output fixture");
    writeFileSync(join(worktree, "coverage", "tracked.txt"), "changed tracked fixture\n");
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "red");
  });
  await t.test("tracked dependency remains dirty", async (t) => {
    const { factory, task, worktree } = landingFixture(t);
    mkdirSync(join(worktree, "node_modules", "fixture"), { recursive: true });
    writeFileSync(join(worktree, "node_modules", "fixture", "index.js"), "tracked dependency\n");
    const claimed = gitCommitChanges(worktree, "track a dependency fixture");
    writeFileSync(join(worktree, "node_modules", "fixture", "index.js"), "changed dependency\n");
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "red");
  });
  await t.test("a regular file named coverage remains dirty", async (t) => {
    const { factory, task, worktree, claimed } = landingFixture(t);
    writeFileSync(join(worktree, "coverage"), "a file is not an output directory\n");
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "red");
  });
  await t.test("unrelated untracked file remains dirty", async (t) => {
    const { factory, task, worktree, claimed } = landingFixture(t);
    mkdirSync(join(worktree, "artifacts", "playwright-report"), { recursive: true });
    writeFileSync(join(worktree, "artifacts", "playwright-report", "index.html"), "ignored artifact\n");
    writeFileSync(join(worktree, "artifacts", "owner.txt"), "unrelated untracked file\n");
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "red");
  });
});

test("claim from a repository subdirectory still rejects untracked sibling dirt", async (t) => {
  const { factory, workspace } = landingFixture(t);
  factory.resetProject(workspace);
  const subdirectory = join(workspace, "app");
  mkdirSync(subdirectory);
  writeFileSync(join(subdirectory, "index.txt"), "nested application\n");
  const sha = gitCommitChanges(workspace, "add application subdirectory");
  factory.setContract({ task: "SUBDIR", workspace: subdirectory, gate: "true", artifact: "index.txt" });
  writeFileSync(join(workspace, "owner.txt"), "untracked sibling\n");
  assert.equal((await factory.claim({ task: "SUBDIR", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "red");
});

test("large untracked dependency trees do not overflow cleanliness inspection", async (t) => {
  const { factory, task, workspace, worktree, claimed } = landingFixture(t);
  for (const cwd of [workspace, worktree]) {
    // Expanded porcelain would exceed execFile's default 1 MiB buffer.
    for (let directory = 0; directory < 16; directory++) {
      const dependency = join(cwd, "node_modules", `package-${directory}-${"x".repeat(140)}`);
      mkdirSync(dependency, { recursive: true });
      for (let file = 0; file < 256; file++) {
        writeFileSync(join(dependency, `${file}-${"y".repeat(140)}.js`), "verified fixture\n");
      }
    }
  }
  assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
  assert.equal((await factory.accept({ task, attempt: 1 })).landing, "landed");
});

test("an untracked .scratch/notebook.md promotes into <projectStateDir> and never blocks the landing (ADR 0052 §1)", async (t) => {
  const { dir, factory, task, workspace, worktree, claimed } = landingFixture(t);
  const legacy = "## 1. Verification & Run Recipe\nnpm run check\n\n## 2. Recurrence Guard\n| ID | Cause |\n| --- | --- |\n| V-01 | c → e |\n";
  mkdirSync(join(workspace, ".scratch"), { recursive: true });
  writeFileSync(join(workspace, ".scratch", "notebook.md"), legacy);
  assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");

  const accepted = await factory.accept({ task, attempt: 1 });
  assert.equal(accepted.landing, "landed", `the legacy notebook must not produce pending-conflict (note: ${accepted.landingNote ?? "none"})`);
  assert.equal(existsSync(join(workspace, ".scratch", "notebook.md")), false, "the untracked working-tree copy is unlinked before the clean-tree check");
  const resolved = resolveProject(workspace);
  assert.ok(resolved.ok, "the fixture workspace must resolve");
  assert.equal(
    readFileSync(join(dir, "state", "projects", resolved.slug, "notebook.md"), "utf8"),
    legacy,
    "the promoted canonical notebook lives under <stateDir>/projects/<slug>/notebook.md",
  );
  assert.equal(existsSync(worktree), false);
});

test("large untracked .factory-dependencies-* staging trees do not overflow or block cleanliness checks", async (t) => {
  const { factory, task, workspace, worktree, claimed } = landingFixture(t);
  for (const cwd of [workspace, worktree]) {
    for (let directory = 0; directory < 16; directory++) {
      const staged = join(cwd, ".factory-dependencies-fixture", "installation", `package-${directory}-${"x".repeat(140)}`);
      mkdirSync(staged, { recursive: true });
      for (let file = 0; file < 256; file++) {
        writeFileSync(join(staged, `${file}-${"y".repeat(140)}.js`), "staged fixture\n");
      }
    }
  }
  assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
  assert.equal((await factory.accept({ task, attempt: 1 })).landing, "landed");
});

test("R5 pending-conflict retry preserves valid watchAck from priorAccept and rejects explicit invalid acknowledgeWatch", async (t) => {
  const dir = makeTempDir("factory-landing-watch-ack-");
  disposeDir(t, dir);
  const workspace = join(dir, "repo");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "app.txt"), "before\n");
  writeFileSync(join(workspace, "package.json"), '{"name":"landing-watch-ack"}\n');
  const base = gitCommitAll(workspace);
  const task = "LAND-WATCH";
  const worktree = join(dir, "worktree");
  execFileSync("git", ["worktree", "add", "-b", `factory/${task}`, worktree, base], { cwd: workspace, stdio: "pipe" });

  const factory = createFactory({
    stateDir: join(dir, "state"),
    fetchTimeline: async () => ({
      ok: true,
      entries: [{ seq: 1, item: { type: "assistant_message", text: "checked" } }],
    }),
    watchCopilotProbe: () => true,
    watchCopilotRunner: async () => ({
      code: 0,
      stdout: [
        "destructive-writes: 0",
        "test-weakened: 0.85",
        "stuck-loop: 0",
        "scope-creep: 0",
        "secret-leak: 0",
      ].join("\n"),
      stderr: "",
      timedOut: false,
    }),
  });
  factory.setContract({ task, workspace, gate: "true", artifact: "app.txt", watch: true });
  assert.equal(factory.requestSpawn({ task, provider: "claude", arity: 1, worktree }).outcome, "dispatched");
  writeFileSync(join(worktree, "app.txt"), "after\n");
  const claimed = gitCommitChanges(worktree, "implement application");
  const outcome = await factory.claim({ task, sha: claimed, agent: "peer-1", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(outcome.verdict, "green");

  // Dirty root triggers pending-conflict, and Watch soft-blocks until acknowledged.
  writeFileSync(join(workspace, "owner.txt"), "owner edit\n");
  await assert.rejects(() => factory.accept({ task, attempt: 1 }), factoryErrorCode("watch-soft-blocked"));

  const first = await factory.accept({ task, attempt: 1, acknowledgeWatch: "inspected test diff; safe" });
  assert.equal(first.landing, "pending-conflict");
  assert.equal(first.watchAck, "inspected test diff; safe");

  // Explicit invalid acknowledgeWatch on retry is rejected rather than silently falling back.
  await assert.rejects(() => factory.accept({ task, attempt: 1, acknowledgeWatch: "short" }), factoryErrorCode("watch-soft-blocked"));

  // Clean root and omit acknowledgeWatch on retry: priorAccept.watchAck is preserved!
  rmSync(join(workspace, "owner.txt"));
  const retried = await factory.accept({ task, attempt: 1 });
  assert.equal(retried.landing, "landed");
  assert.equal(retried.watchAck, "inspected test diff; safe");
});

test("untracked supabase/.temp CLI cache does not block claim, commitSeatMemoryOnRoot, or landing while tracked/sibling supabase files stay dirty", async (t) => {
  await t.test("untracked supabase/.temp/cli-latest (root and nested) is ignored across claim, commitSeatMemoryOnRoot, and accept", async (t) => {
    const { factory, task, workspace, worktree, claimed } = landingFixture(t);
    for (const cwd of [workspace, worktree]) {
      for (const dirPath of ["supabase/.temp", "apps/mobile/supabase/.temp"]) {
        mkdirSync(join(cwd, dirPath), { recursive: true });
        writeFileSync(join(cwd, dirPath, "cli-latest"), "2.58.5");
      }
    }
    writeFileSync(join(workspace, ".gitignore"), "node_modules/\n");
    assert.equal(commitSeatMemoryOnRoot(workspace), true, "commitSeatMemoryOnRoot commits whitelisted .gitignore despite untracked supabase/.temp");
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
    assert.equal((await factory.accept({ task, attempt: 1 })).landing, "landed");
    assert.equal(existsSync(worktree), false);
  });

  await t.test("tracked edit inside supabase/.temp remains dirty", async (t) => {
    const { factory, task, workspace, worktree } = landingFixture(t);
    mkdirSync(join(worktree, "supabase", ".temp"), { recursive: true });
    writeFileSync(join(worktree, "supabase", ".temp", "tracked.txt"), "tracked\n");
    const claimed = gitCommitChanges(worktree, "track file inside supabase/.temp");
    writeFileSync(join(worktree, "supabase", ".temp", "tracked.txt"), "modified\n");
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "red");
    writeFileSync(join(worktree, "supabase", ".temp", "tracked.txt"), "tracked\n");
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
    assert.equal((await factory.accept({ task, attempt: 2 })).landing, "landed");
    writeFileSync(join(workspace, "supabase", ".temp", "tracked.txt"), "dirty root\n");
    assert.equal(commitSeatMemoryOnRoot(workspace), false);
  });

  await t.test("a regular file named supabase/.temp remains dirty", async (t) => {
    const { factory, task, workspace, worktree, claimed } = landingFixture(t);
    mkdirSync(join(worktree, "supabase"), { recursive: true });
    writeFileSync(join(worktree, "supabase", ".temp"), "regular file\n");
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "red");
    rmSync(join(worktree, "supabase", ".temp"));
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
    mkdirSync(join(workspace, "supabase"), { recursive: true });
    writeFileSync(join(workspace, "supabase", ".temp"), "regular file\n");
    assert.equal((await factory.accept({ task, attempt: 2 })).landing, "pending-conflict");
  });

  await t.test("unrelated untracked supabase/orphan.sql remains dirty", async (t) => {
    const { factory, task, workspace, worktree, claimed } = landingFixture(t);
    mkdirSync(join(worktree, "supabase", ".temp"), { recursive: true });
    writeFileSync(join(worktree, "supabase", ".temp", "cli-latest"), "2.58.5");
    writeFileSync(join(worktree, "supabase", "orphan.sql"), "select 1;\n");
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "red");
    rmSync(join(worktree, "supabase", "orphan.sql"));
    assert.equal((await factory.claim({ task, sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
    mkdirSync(join(workspace, "supabase"), { recursive: true });
    writeFileSync(join(workspace, "supabase", "orphan.sql"), "select 1;\n");
    assert.equal((await factory.accept({ task, attempt: 2 })).landing, "pending-conflict");
  });
});

test("approval with a blocked merge holds writes, allows scouts and reports an open task", async t => {
  const { factory, task, workspace, claimed } = landingFixture(t);
  await factory.claim({ task, sha: claimed, mechanical: "lead_verify" });
  writeFileSync(join(workspace, "owner.txt"), "do not touch");
  await factory.accept({ task, attempt: 1 });
  const { projectTask } = await import("../src/task-state.ts");
  assert.equal(projectTask(factory.ledger.events, task).status, "merge-blocked");
  assert.throws(() => factory.setContract({ task: "NEXT", workspace, gate: "true" }), factoryErrorCode("merge-blocked"));
  factory.setContract({ task: "AUDIT", workspace, disposition: "scout", gate: "" });
  assert.equal(readFileSync(join(workspace, "owner.txt"), "utf8"), "do not touch");
});
