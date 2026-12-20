import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DOCS_ALIGNMENT_PRE_SCAN_AGENTS_DRIFT_LINES,
  DOCS_ALIGNMENT_STATE_FILE,
  REPO_DOCS_PROFILE,
  REPO_MANIFEST_PATH,
  clearDocsAlignmentState,
  detectHasCodeOrBuildManifest,
  docsAlignmentStatePath,
  inspectProjectDocsAlignment,
  readDocsAlignmentState,
  recoverInterruptedDocsAlignmentState,
  repoManifestPath,
  scanRepoForDocsAlignment,
  stampRepoManifestProvenance,
  writeDocsAlignmentState,
} from "../src/docs-alignment.ts";
import type { DocsAlignmentState, RepoManifest } from "../src/docs-alignment.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

function initGitRepo(t: TestContext, files: Record<string, string> = {}, commit = true): string {
  const dir = makeTempDir("docs-alignment-inspect-");
  disposeDir(t, dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  if (commit) {
    gitCommitAll(dir, "base");
  } else {
    execFileSync("git", ["init", "-q"], { cwd: dir });
  }
  return dir;
}

function writeAlignedRepo(
  t: TestContext,
  options: {
    mode?: "bootstrap" | "aligned";
    withCode?: boolean;
    withArchitecture?: "ARCHITECTURE.md" | "CONTEXT.md";
    withProductSpec?: boolean;
    alignedAt?: string;
    extraFiles?: Record<string, string>;
  } = {},
): { repo: string; manifest: RepoManifest } {
  const files: Record<string, string> = {
    "AGENTS.md": "# Repo Rules\n- Keep changes small\n",
    "CLAUDE.md": "@AGENTS.md\n",
    ...options.extraFiles,
  };
  if (options.withArchitecture) {
    files[options.withArchitecture] = "# Architecture\nCore module.\n";
  }
  if (options.withProductSpec) {
    files["docs/product-spec.md"] = "# Product Spec\nFeature A.\n";
  }
  if (options.withCode) {
    files["package.json"] = JSON.stringify({ name: "sample", private: true });
    files["src/index.ts"] = "export const ok = true;\n";
  }

  const repo = initGitRepo(t, files, true);
  const baseManifest: RepoManifest = {
    schemaVersion: 1,
    docsProfile: REPO_DOCS_PROFILE,
    mode: options.mode ?? "aligned",
    alignedAt: options.alignedAt ?? "2026-12-20T09:00:00.000Z",
    docs: {
      entry: "AGENTS.md",
      claudeShim: "CLAUDE.md",
      ...(options.withArchitecture ? { architecture: options.withArchitecture } : {}),
      ...(options.withProductSpec ? { productSpec: "docs/product-spec.md" } : {}),
    },
    verification: options.mode === "bootstrap" ? {} : { fastSlice: "npm test" },
    defaults: {},
    docsDigest: "0".repeat(64),
  };
  const stamped = stampRepoManifestProvenance(baseManifest, repo, options.alignedAt ?? "2026-12-20T09:00:00.000Z");
  mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
  writeFileSync(repoManifestPath(repo), JSON.stringify(stamped, null, 2) + "\n", "utf8");
  return { repo, manifest: stamped };
}

test("detectHasCodeOrBuildManifest distinguishes docs-only repos from code or build-manifest repos", (t) => {
  const docsOnly = initGitRepo(
    t,
    {
      "README.md": "# Hello\n",
      "AGENTS.md": "# Rules\n",
      "CLAUDE.md": "@AGENTS.md\n",
      "ARCHITECTURE.md": "# Arch\n",
      "CONTEXT.md": "# Context\n",
      ".gitignore": "node_modules/\n",
      ".worktreeinclude": ".env\n",
      ".github/copilot-instructions.md": "# Copilot\n",
      "GEMINI.md": "# Gemini\n",
      ".cursorrules": "rule\n",
      "docs/product-spec.md": "# Spec\n",
      [REPO_MANIFEST_PATH]: "{}\n",
    },
    true,
  );
  assert.equal(detectHasCodeOrBuildManifest(docsOnly), false);

  for (const manifestFile of [
    "package.json",
    "Cargo.toml",
    "go.mod",
    "pyproject.toml",
    "Gemfile",
    "pubspec.yaml",
    "app.json",
    "Makefile",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Package.swift",
    "Demo.csproj",
  ]) {
    const dir = initGitRepo(t, { [manifestFile]: "# manifest\n" }, false);
    assert.equal(detectHasCodeOrBuildManifest(dir), true, `${manifestFile} should indicate code/build manifest`);
  }

  const sourceOnly = initGitRepo(t, { "src/main.ts": "console.log(1);\n" }, true);
  assert.equal(detectHasCodeOrBuildManifest(sourceOnly), true);
});

test("scanRepoForDocsAlignment detects legacy vendor docs read-only and emits warnings without modifying files", (t) => {
  const copilotBody = "# Copilot legacy instructions\nUse tabs.\n";
  const geminiBody = "# Gemini legacy instructions\n";
  const cursorBody = "legacy cursor rule\n";

  const { repo } = writeAlignedRepo(t, {
    extraFiles: {
      ".github/copilot-instructions.md": copilotBody,
      "GEMINI.md": geminiBody,
      ".cursorrules": cursorBody,
    },
  });

  const scan = scanRepoForDocsAlignment(repo);
  assert.equal(scan.isGitRepo, true);
  assert.equal(scan.hasCommits, true);
  assert.ok(scan.headSha && scan.headSha.length >= 7);
  assert.deepEqual([...scan.legacyVendorDocs].sort(), [
    ".cursorrules",
    ".github/copilot-instructions.md",
    "GEMINI.md",
  ]);
  assert.ok(scan.warnings.length >= 3);
  assert.ok(scan.warnings.some((w) => w.includes(".github/copilot-instructions.md")));
  assert.ok(scan.warnings.some((w) => w.includes("GEMINI.md")));
  assert.ok(scan.warnings.some((w) => w.includes(".cursorrules")));

  // Legacy vendor files remain untouched on disk
  assert.equal(readFileSync(join(repo, ".github/copilot-instructions.md"), "utf8"), copilotBody);
  assert.equal(readFileSync(join(repo, "GEMINI.md"), "utf8"), geminiBody);
  assert.equal(readFileSync(join(repo, ".cursorrules"), "utf8"), cursorBody);
});

test("inspectProjectDocsAlignment derives all 6 statuses, bootstrapHint, and failed survival semantics", (t) => {
  const stateDir = makeTempDir("docs-alignment-state-");
  disposeDir(t, stateDir);
  const slug = "demo-123456";

  // 1. not-aligned (no manifest)
  const unalignedRepo = initGitRepo(t, { "README.md": "# Empty\n" }, true);
  const notAligned = inspectProjectDocsAlignment(unalignedRepo, stateDir, slug);
  assert.equal(notAligned.status, "not-aligned");
  assert.equal(notAligned.bootstrapHint, null);
  assert.equal(notAligned.summary.includes("\n"), false);

  // 2a. bootstrap without code -> bootstrapHint is null
  const { repo: bootEmptyRepo } = writeAlignedRepo(t, { mode: "bootstrap", withCode: false });
  const bootEmpty = inspectProjectDocsAlignment(bootEmptyRepo, stateDir, slug);
  assert.equal(bootEmpty.status, "bootstrap");
  assert.equal(bootEmpty.bootstrapHint, null);

  // 2b. bootstrap with code -> bootstrapHint is non-null
  const { repo: bootCodeRepo } = writeAlignedRepo(t, { mode: "bootstrap", withCode: true });
  const bootWithCode = inspectProjectDocsAlignment(bootCodeRepo, stateDir, slug);
  assert.equal(bootWithCode.status, "bootstrap");
  assert.ok(typeof bootWithCode.bootstrapHint === "string" && bootWithCode.bootstrapHint.length > 0);

  // 3. aligned
  const { repo: alignedRepo } = writeAlignedRepo(t, {
    mode: "aligned",
    withCode: true,
    withArchitecture: "ARCHITECTURE.md",
    withProductSpec: true,
    alignedAt: "2026-12-20T10:00:00.000Z",
  });
  const aligned = inspectProjectDocsAlignment(alignedRepo, stateDir, slug);
  assert.equal(aligned.status, "aligned");
  assert.deepEqual(aligned.driftReasons, []);

  // 4. running (activeRun confirmed live via isRunActive)
  const runningState: DocsAlignmentState = {
    schemaVersion: 1,
    activeRun: {
      runId: "run-live-1",
      status: "running",
      mode: "aligned",
      startedAt: "2026-12-20T10:05:00.000Z",
      attempts: 1,
      lane: "codex/gpt-5.4",
      warnings: [],
    },
  };
  writeDocsAlignmentState(stateDir, slug, runningState);
  const running = inspectProjectDocsAlignment(alignedRepo, stateDir, slug, {
    isRunActive: (id) => id === "run-live-1",
  });
  assert.equal(running.status, "running");

  // 5a. failed survives when no newer aligned commit landed (alignedAt <= finishedAt)
  const failedState: DocsAlignmentState = {
    schemaVersion: 1,
    lastRun: {
      runId: "run-fail-1",
      status: "failed",
      mode: "aligned",
      startedAt: "2026-12-20T10:10:00.000Z",
      finishedAt: "2026-12-20T10:11:00.000Z",
      attempts: 3,
      lane: "codex/gpt-5.4",
      errorCode: "gate-failed",
      error: "Gate failed after 3 attempts",
      gateFailures: ["AGENTS.md exceeds 100 lines"],
      warnings: [],
    },
  };
  writeDocsAlignmentState(stateDir, slug, failedState);

  const stillFailedNoManifest = inspectProjectDocsAlignment(unalignedRepo, stateDir, slug);
  assert.equal(stillFailedNoManifest.status, "failed");

  const stillFailedOlderCommit = inspectProjectDocsAlignment(alignedRepo, stateDir, slug);
  assert.equal(stillFailedOlderCommit.status, "failed");

  // 5b. newer aligned commit (alignedAt > lastRun.finishedAt) clears failed -> aligned
  const { repo: newerAlignedRepo } = writeAlignedRepo(t, {
    mode: "aligned",
    withCode: true,
    alignedAt: "2026-12-20T10:15:00.000Z",
  });
  const recoveredToAligned = inspectProjectDocsAlignment(newerAlignedRepo, stateDir, slug);
  assert.equal(recoveredToAligned.status, "aligned");
});

test("inspectProjectDocsAlignment detects all 5 drift conditions with accurate driftReasons", (t) => {
  // 1. AGENTS.md missing, symlinked, or > 200 lines
  const { repo: missingAgents } = writeAlignedRepo(t);
  rmSync(join(missingAgents, "AGENTS.md"), { force: true });
  const resMissingAgents = inspectProjectDocsAlignment(missingAgents);
  assert.equal(resMissingAgents.status, "drifted");
  assert.ok(resMissingAgents.driftReasons.length > 0);

  const { repo: bloatedAgents } = writeAlignedRepo(t);
  const longAgents = Array.from(
    { length: DOCS_ALIGNMENT_PRE_SCAN_AGENTS_DRIFT_LINES + 5 },
    (_, i) => `line ${i + 1}`,
  ).join("\n");
  writeFileSync(join(bloatedAgents, "AGENTS.md"), longAgents + "\n", "utf8");
  const resBloated = inspectProjectDocsAlignment(bloatedAgents);
  assert.equal(resBloated.status, "drifted");
  assert.ok(resBloated.driftReasons.some((r) => /200|AGENTS\.md|lines|digest/i.test(r)));

  const { repo: symlinkAgents } = writeAlignedRepo(t, { extraFiles: { "other.md": "# Other\n" } });
  rmSync(join(symlinkAgents, "AGENTS.md"), { force: true });
  symlinkSync(join(symlinkAgents, "other.md"), join(symlinkAgents, "AGENTS.md"));
  const resSymAgents = inspectProjectDocsAlignment(symlinkAgents);
  assert.equal(resSymAgents.status, "drifted");

  // 2. CLAUDE.md missing, symlinked, or content mismatch
  const { repo: badShim } = writeAlignedRepo(t);
  writeFileSync(join(badShim, "CLAUDE.md"), "# Not a shim\n", "utf8");
  const resBadShim = inspectProjectDocsAlignment(badShim);
  assert.equal(resBadShim.status, "drifted");
  assert.ok(resBadShim.driftReasons.some((r) => /CLAUDE\.md|@AGENTS\.md|shim/i.test(r)));

  const { repo: missingShim } = writeAlignedRepo(t);
  rmSync(join(missingShim, "CLAUDE.md"), { force: true });
  assert.equal(inspectProjectDocsAlignment(missingShim).status, "drifted");

  // 3. manifest.docs.architecture or manifest.docs.productSpec missing or symlinked
  const { repo: missingArch } = writeAlignedRepo(t, { withArchitecture: "ARCHITECTURE.md" });
  rmSync(join(missingArch, "ARCHITECTURE.md"), { force: true });
  const resMissingArch = inspectProjectDocsAlignment(missingArch);
  assert.equal(resMissingArch.status, "drifted");
  assert.ok(resMissingArch.driftReasons.some((r) => /ARCHITECTURE\.md|missing/i.test(r)));

  const { repo: missingSpec } = writeAlignedRepo(t, { withProductSpec: true });
  rmSync(join(missingSpec, "docs/product-spec.md"), { force: true });
  const resMissingSpec = inspectProjectDocsAlignment(missingSpec);
  assert.equal(resMissingSpec.status, "drifted");
  assert.ok(resMissingSpec.driftReasons.some((r) => /product-spec\.md|missing/i.test(r)));

  // 4. docsDigest mismatch (content modified without updating manifest.docsDigest)
  const { repo: digestMismatch } = writeAlignedRepo(t, { withArchitecture: "CONTEXT.md" });
  writeFileSync(join(digestMismatch, "CONTEXT.md"), "# Context\nUpdated outside alignment.\n", "utf8");
  const resDigest = inspectProjectDocsAlignment(digestMismatch);
  assert.equal(resDigest.status, "drifted");
  assert.ok(resDigest.driftReasons.some((r) => /digest|mismatch|drift/i.test(r)));

  // 5. docsProfile mismatch (cannot stay aligned)
  const { repo: wrongProfile, manifest } = writeAlignedRepo(t);
  writeFileSync(
    repoManifestPath(wrongProfile),
    JSON.stringify({ ...manifest, docsProfile: "legacy-v0" }, null, 2),
    "utf8",
  );
  const resWrongProfile = inspectProjectDocsAlignment(wrongProfile);
  assert.notEqual(resWrongProfile.status, "aligned");
  assert.ok(resWrongProfile.status === "drifted" || resWrongProfile.status === "not-aligned");
});

test("docs-alignment.json state persistence, clear, corruption handling, and interrupted recovery work atomically outside ledger.jsonl", (t) => {
  const stateDir = makeTempDir("docs-alignment-state-io-");
  disposeDir(t, stateDir);
  const slug = "proj-abc123";

  assert.equal(docsAlignmentStatePath(stateDir, slug), join(stateDir, "projects", slug, DOCS_ALIGNMENT_STATE_FILE));
  assert.equal(readDocsAlignmentState(stateDir, slug), undefined);
  assert.equal(recoverInterruptedDocsAlignmentState(stateDir, slug), undefined);

  const runningState: DocsAlignmentState = {
    schemaVersion: 1,
    activeRun: {
      runId: "run-99",
      status: "running",
      mode: "aligned",
      startedAt: "2026-12-20T08:00:00.000Z",
      attempts: 2,
      lane: "codex/gpt-5.4",
      warnings: ["GEMINI.md exists"],
    },
  };
  writeDocsAlignmentState(stateDir, slug, runningState);
  assert.deepEqual(readDocsAlignmentState(stateDir, slug), runningState);
  assert.equal(existsSync(join(stateDir, "projects", slug, "ledger.jsonl")), false);

  const recovered = recoverInterruptedDocsAlignmentState(stateDir, slug, "2026-12-20T08:05:00.000Z");
  assert.ok(recovered !== undefined);
  assert.equal(recovered.activeRun, undefined);
  assert.equal(recovered.lastRun?.runId, "run-99");
  assert.equal(recovered.lastRun?.status, "failed");
  assert.equal(recovered.lastRun?.finishedAt, "2026-12-20T08:05:00.000Z");
  assert.match(recovered.lastRun?.error ?? "", /interrupted/i);
  assert.deepEqual(readDocsAlignmentState(stateDir, slug), recovered);

  // Calling recover again on already-settled state leaves it unchanged
  assert.deepEqual(recoverInterruptedDocsAlignmentState(stateDir, slug, "2026-12-20T09:00:00.000Z"), recovered);

  assert.equal(clearDocsAlignmentState(stateDir, slug), true);
  assert.equal(clearDocsAlignmentState(stateDir, slug), false);
  assert.equal(readDocsAlignmentState(stateDir, slug), undefined);

  // Corrupt JSON or wrong schemaVersion degrades to undefined
  mkdirSync(join(stateDir, "projects", slug), { recursive: true });
  writeFileSync(docsAlignmentStatePath(stateDir, slug), "{broken-json");
  assert.equal(readDocsAlignmentState(stateDir, slug), undefined);

  writeFileSync(docsAlignmentStatePath(stateDir, slug), JSON.stringify({ schemaVersion: 2 }));
  assert.equal(readDocsAlignmentState(stateDir, slug), undefined);
});
