import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildVerdictDiffStat, formatClaimVerdictText, VERDICT_DIFF_STAT_MAX_BYTES } from "../plugin/server/spool.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

function initRepo(dir: string): { repo: string; baseSha: string } {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# init\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  return { repo, baseSha };
}

function commitFile(repo: string, relPath: string, content: string, message: string): string {
  writeFileSync(join(repo, relPath), content);
  execFileSync("git", ["add", relPath], { cwd: repo });
  execFileSync("git", ["commit", "-m", message], { cwd: repo });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
}

test("buildVerdictDiffStat summarizes single-commit and multi-commit ranges", (t) => {
  const dir = makeTempDir("verdict-diff-stat-");
  disposeDir(t, dir);
  const { repo, baseSha } = initRepo(dir);

  const sha1 = commitFile(repo, "alpha.ts", "export const alpha = 1;\n", "add alpha");
  const single = buildVerdictDiffStat({ cwd: repo, sha: sha1 });
  assert.match(single, /alpha\.ts/);
  assert.match(single, /1 file changed/);

  const sha2 = commitFile(repo, "beta.ts", "export const beta = 2;\nexport const gamma = 3;\n", "add beta");
  const multi = buildVerdictDiffStat({ cwd: repo, base: baseSha, sha: sha2 });
  assert.match(multi, /alpha\.ts/);
  assert.match(multi, /beta\.ts/);
  assert.match(multi, /2 files changed/);
});

test("buildVerdictDiffStat caps output to maxBytes while preserving summary line", (t) => {
  const dir = makeTempDir("verdict-diff-stat-cap-");
  disposeDir(t, dir);
  const { repo, baseSha } = initRepo(dir);

  for (let i = 0; i < 25; i += 1) {
    const name = `feature-module-number-${String(i).padStart(2, "0")}.ts`;
    writeFileSync(join(repo, name), `export const v${i} = ${i};\n`);
  }
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-m", "add 25 files"], { cwd: repo });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

  assert.equal(VERDICT_DIFF_STAT_MAX_BYTES, 2048);
  const capped = buildVerdictDiffStat({ cwd: repo, base: baseSha, sha: headSha, maxBytes: 350 });
  assert.ok(capped !== "");
  assert.ok(Buffer.byteLength(capped, "utf8") <= 350, `expected <= 350 bytes, got ${Buffer.byteLength(capped, "utf8")}`);
  assert.match(capped, /more file\(s\) omitted; capped at 350B/);
  assert.match(capped, /25 files changed/);
});

test("buildVerdictDiffStat fails safe on non-git dirs, invalid SHAs, and empty ranges", (t) => {
  const dir = makeTempDir("verdict-diff-stat-safe-");
  disposeDir(t, dir);
  const nonGit = join(dir, "plain");
  mkdirSync(nonGit, { recursive: true });
  assert.equal(buildVerdictDiffStat({ cwd: nonGit, sha: "deadbeef" }), "");

  const { repo, baseSha } = initRepo(dir);
  assert.equal(buildVerdictDiffStat({ cwd: repo, base: baseSha, sha: baseSha }), "");
  assert.equal(buildVerdictDiffStat({ cwd: repo, sha: "0000000000000000000000000000000000000000" }), "");
  assert.equal(buildVerdictDiffStat({ cwd: "", sha: baseSha }), "");
  assert.equal(buildVerdictDiffStat({ cwd: repo, sha: "" }), "");
});

test("formatClaimVerdictText attaches Diff Stat only for writable GREEN claims", (t) => {
  const dir = makeTempDir("verdict-mail-stat-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const { repo, baseSha } = initRepo(dir);
  const sha = commitFile(repo, "service.ts", "export const ok = true;\n", "add service");

  const factory = createFactory({ stateDir });
  factory.setContract({
    task: "T-write",
    workspace: repo,
    gate: "true",
    base: baseSha,
    disposition: "engineer",
  });
  factory.setContract({
    task: "T-scout",
    workspace: repo,
    gate: "",
    base: baseSha,
    disposition: "scout",
  });

  const makeOutcome = (verdict: "green" | "red") => ({
    attempt: 1,
    verdict,
    handoff: {
      outcome: "complete" as const,
      scope: "service.ts",
      verification: "unit tests passed",
      unknowns: "none",
    },
    gate: {
      exitCode: verdict === "green" ? 0 : 1,
      note: verdict === "green" ? "ok" : "failed",
      sha,
      outputPath: "",
    },
    reportPath: join(stateDir, "report.md"),
  });

  const greenWritable = formatClaimVerdictText({
    factory,
    task: "T-write",
    outcome: makeOutcome("green") as never,
    sha,
    workspace: repo,
  });
  assert.match(greenWritable, /6-Field Handoff:/);
  assert.match(greenWritable, /Diff Stat:/);
  assert.match(greenWritable, /service\.ts/);
  assert.match(greenWritable, /1 file changed/);

  const greenScout = formatClaimVerdictText({
    factory,
    task: "T-scout",
    outcome: makeOutcome("green") as never,
    sha,
    workspace: repo,
  });
  assert.doesNotMatch(greenScout, /Diff Stat:/);

  const redWritable = formatClaimVerdictText({
    factory,
    task: "T-write",
    outcome: makeOutcome("red") as never,
    sha,
    workspace: repo,
  });
  assert.doesNotMatch(redWritable, /Diff Stat:/);
});
