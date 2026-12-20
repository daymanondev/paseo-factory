import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DOCS_ALIGNMENT_AGENTS_MAX_BYTES,
  DOCS_ALIGNMENT_AGENTS_MAX_LINES,
  DOCS_ALIGNMENT_ARCH_MAX_BYTES,
  DOCS_ALIGNMENT_ARCH_MAX_LINES,
  DOCS_ALIGNMENT_TOPOLOGY_FORBIDDEN_TERMS,
  DOCS_ALIGNMENT_WORKTREES_DIR,
  REPO_DOCS_PROFILE,
  REPO_MANIFEST_PATH,
  docsAlignmentWorktreeDir,
  docsAlignmentWorktreePath,
  runMechanicalDocsGate,
} from "../src/docs-alignment.ts";
import { disposeDir, gitCommitAll, gitCommitChanges, makeTempDir } from "./helpers.ts";

function makeManifestJson(overrides: Record<string, unknown> = {}): string {
  const base = {
    schemaVersion: 1,
    docsProfile: REPO_DOCS_PROFILE,
    mode: "aligned",
    docs: {
      entry: "AGENTS.md",
      claudeShim: "CLAUDE.md",
      architecture: "ARCHITECTURE.md",
    },
    verification: {
      fastSlice: "npm run typecheck",
      fullGate: "npm run check",
    },
    defaults: {
      recommendedSkillPacks: [],
    },
    ...overrides,
  };
  return JSON.stringify(base, null, 2) + "\n";
}

function setupWorktreeRepo(
  t: TestContext,
  options: { hadContextMdAtBase?: boolean; writeProductSpec?: boolean } = {},
): { worktreePath: string; baseSha: string; hadContextMdAtBase: boolean } {
  const hadContextMdAtBase = options.hadContextMdAtBase ?? false;
  const dir = makeTempDir("docs-alignment-gate-");
  disposeDir(t, dir);

  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "gate-test", private: true }) + "\n");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/index.ts"), "export const x = 1;\n");
  if (hadContextMdAtBase) {
    writeFileSync(join(dir, "CONTEXT.md"), "# Context\nLegacy context.\n");
  }
  const baseSha = gitCommitAll(dir, "base");

  // Apply valid aligned docs changes on top of baseSha
  writeFileSync(join(dir, "AGENTS.md"), "# Repo Rules\n- Run `npm run typecheck`.\n");
  writeFileSync(join(dir, "CLAUDE.md"), "@AGENTS.md\n");
  const archFile = hadContextMdAtBase ? "CONTEXT.md" : "ARCHITECTURE.md";
  writeFileSync(join(dir, archFile), `# ${archFile}\nCore architecture.\n`);
  if (options.writeProductSpec) {
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs/product-spec.md"), "# Product Spec\nBehavior.\n");
  }
  mkdirSync(join(dir, ".paseo-factory"), { recursive: true });
  writeFileSync(
    join(dir, REPO_MANIFEST_PATH),
    makeManifestJson({
      docs: {
        entry: "AGENTS.md",
        claudeShim: "CLAUDE.md",
        architecture: archFile,
        ...(options.writeProductSpec ? { productSpec: "docs/product-spec.md" } : {}),
      },
    }),
  );

  return { worktreePath: dir, baseSha, hadContextMdAtBase };
}

test("docsAlignmentWorktreePath isolates worktrees outside worktrees/ and rejects traversal runIds", () => {
  const stateDir = "/tmp/paseo-state";
  const slug = "demo-123456";
  const wtDir = docsAlignmentWorktreeDir(stateDir, slug);
  assert.equal(wtDir, join(stateDir, "projects", slug, DOCS_ALIGNMENT_WORKTREES_DIR));
  assert.equal(wtDir.includes("/worktrees"), false);

  const wtPath = docsAlignmentWorktreePath(stateDir, slug, "run-42");
  assert.equal(wtPath, join(wtDir, "run-42"));

  for (const unsafeRunId of ["", "   ", "../escape", "a/b", "a\\b", "..", "./run"]) {
    assert.throws(() => docsAlignmentWorktreePath(stateDir, slug, unsafeRunId));
  }
});

test("runMechanicalDocsGate passes valid aligned changes with placeholder provenance for both ARCHITECTURE.md and CONTEXT.md repos", (t) => {
  const archRepo = setupWorktreeRepo(t, { hadContextMdAtBase: false, writeProductSpec: true });
  const archRes = runMechanicalDocsGate(archRepo);
  assert.equal(archRes.ok, true, `expected GREEN, got errors: ${archRes.errors.join("; ")}`);
  assert.deepEqual(archRes.errors, []);
  assert.ok(archRes.changedFiles.includes("AGENTS.md"));
  assert.ok(archRes.changedFiles.includes("CLAUDE.md"));
  assert.ok(archRes.changedFiles.includes("ARCHITECTURE.md"));
  assert.ok(archRes.changedFiles.includes("docs/product-spec.md"));
  assert.ok(archRes.changedFiles.includes(REPO_MANIFEST_PATH));
  assert.equal(archRes.parsedManifest?.mode, "aligned");

  const contextRepo = setupWorktreeRepo(t, { hadContextMdAtBase: true, writeProductSpec: false });
  const contextRes = runMechanicalDocsGate(contextRepo);
  assert.equal(contextRes.ok, true, `expected GREEN for CONTEXT.md repo, got: ${contextRes.errors.join("; ")}`);
  assert.equal(contextRes.parsedManifest?.docs.architecture, "CONTEXT.md");
});

test("Gate Check 1 (scope lock): enforces --untracked-files=all, CONTEXT.md vs ARCHITECTURE.md mutual exclusion, empty diff, and committed out-of-scope edits", (t) => {
  // 1. Empty diff fails
  const emptyDir = makeTempDir("docs-alignment-gate-empty-");
  disposeDir(t, emptyDir);
  writeFileSync(join(emptyDir, "README.md"), "# Empty\n");
  const emptyBase = gitCommitAll(emptyDir, "base");
  const emptyRes = runMechanicalDocsGate({ worktreePath: emptyDir, baseSha: emptyBase, hadContextMdAtBase: false });
  assert.equal(emptyRes.ok, false);

  // 2. Untracked sibling inside .paseo-factory/ is caught via --untracked-files=all
  const extraFactory = setupWorktreeRepo(t);
  writeFileSync(join(extraFactory.worktreePath, ".paseo-factory/extra.json"), "{}\n");
  const extraFactoryRes = runMechanicalDocsGate(extraFactory);
  assert.equal(extraFactoryRes.ok, false);
  assert.ok(extraFactoryRes.errors.some((e) => /scope-violation|\.paseo-factory\/extra\.json/i.test(e)));

  // 3. Out-of-scope uncommitted files (src/, README.md, legacy vendor doc, docs/other.md)
  for (const forbiddenFile of ["src/evil.ts", "README.md", "GEMINI.md", "docs/other.md"]) {
    const repo = setupWorktreeRepo(t);
    mkdirSync(join(repo.worktreePath, forbiddenFile, ".."), { recursive: true });
    writeFileSync(join(repo.worktreePath, forbiddenFile), "touched\n");
    const res = runMechanicalDocsGate(repo);
    assert.equal(res.ok, false, `out-of-scope file ${forbiddenFile} must fail Check 1`);
    assert.ok(res.errors.some((e) => /scope-violation/i.test(e)), `expected scope-violation for ${forbiddenFile}`);
  }

  // 4. Committed out-of-scope change on top of baseSha is caught via baseSha..HEAD
  const committedRepo = setupWorktreeRepo(t);
  writeFileSync(join(committedRepo.worktreePath, "src/index.ts"), "export const x = 2;\n");
  gitCommitChanges(committedRepo.worktreePath, "worker touched code");
  const committedRes = runMechanicalDocsGate(committedRepo);
  assert.equal(committedRes.ok, false);
  assert.ok(committedRes.errors.some((e) => /scope-violation|src\/index\.ts/i.test(e)));

  // 5. Mutual exclusion: CONTEXT.md disallowed when hadContextMdAtBase === false
  const noCtx = setupWorktreeRepo(t, { hadContextMdAtBase: false });
  writeFileSync(join(noCtx.worktreePath, "CONTEXT.md"), "# Sneaky\n");
  const noCtxRes = runMechanicalDocsGate(noCtx);
  assert.equal(noCtxRes.ok, false);
  assert.ok(noCtxRes.errors.some((e) => /scope-violation|CONTEXT\.md/i.test(e)));

  // 6. Mutual exclusion: ARCHITECTURE.md disallowed when hadContextMdAtBase === true
  const hasCtx = setupWorktreeRepo(t, { hadContextMdAtBase: true });
  writeFileSync(join(hasCtx.worktreePath, "ARCHITECTURE.md"), "# Sneaky\n");
  const hasCtxRes = runMechanicalDocsGate(hasCtx);
  assert.equal(hasCtxRes.ok, false);
  assert.ok(hasCtxRes.errors.some((e) => /scope-violation|ARCHITECTURE\.md/i.test(e)));
});

test("Gate Check 2 (anti-bloat caps): enforces exact line and UTF-8 byte limits on AGENTS.md, ARCHITECTURE.md, and CONTEXT.md", (t) => {
  // AGENTS.md at exact 100 lines passes; 101+ lines fails; > 6144 bytes fails
  const agentsOk = setupWorktreeRepo(t);
  const hundredLines = Array.from({ length: DOCS_ALIGNMENT_AGENTS_MAX_LINES }, (_, i) => `L${i + 1}`).join("\n");
  writeFileSync(join(agentsOk.worktreePath, "AGENTS.md"), hundredLines);
  assert.equal(runMechanicalDocsGate(agentsOk).ok, true);

  const agentsTooManyLines = setupWorktreeRepo(t);
  const overLines = Array.from({ length: DOCS_ALIGNMENT_AGENTS_MAX_LINES + 2 }, (_, i) => `L${i + 1}`).join("\n");
  writeFileSync(join(agentsTooManyLines.worktreePath, "AGENTS.md"), overLines);
  assert.equal(runMechanicalDocsGate(agentsTooManyLines).ok, false);

  const agentsTooManyBytes = setupWorktreeRepo(t);
  const heavyLines = Array.from({ length: 10 }, () => "x".repeat(700)).join("\n");
  assert.ok(Buffer.byteLength(heavyLines, "utf8") > DOCS_ALIGNMENT_AGENTS_MAX_BYTES);
  writeFileSync(join(agentsTooManyBytes.worktreePath, "AGENTS.md"), heavyLines);
  assert.equal(runMechanicalDocsGate(agentsTooManyBytes).ok, false);

  // ARCHITECTURE.md at 160 lines passes; > 160 lines fails; > 12288 bytes fails
  const archOk = setupWorktreeRepo(t, { hadContextMdAtBase: false });
  const arch160 = Array.from({ length: DOCS_ALIGNMENT_ARCH_MAX_LINES }, (_, i) => `A${i + 1}`).join("\n");
  writeFileSync(join(archOk.worktreePath, "ARCHITECTURE.md"), arch160);
  assert.equal(runMechanicalDocsGate(archOk).ok, true);

  const archOverLines = setupWorktreeRepo(t, { hadContextMdAtBase: false });
  const arch162 = Array.from({ length: DOCS_ALIGNMENT_ARCH_MAX_LINES + 2 }, (_, i) => `A${i + 1}`).join("\n");
  writeFileSync(join(archOverLines.worktreePath, "ARCHITECTURE.md"), arch162);
  assert.equal(runMechanicalDocsGate(archOverLines).ok, false);

  const archOverBytes = setupWorktreeRepo(t, { hadContextMdAtBase: false });
  const archHeavy = Array.from({ length: 20 }, () => "y".repeat(700)).join("\n");
  assert.ok(Buffer.byteLength(archHeavy, "utf8") > DOCS_ALIGNMENT_ARCH_MAX_BYTES);
  writeFileSync(join(archOverBytes.worktreePath, "ARCHITECTURE.md"), archHeavy);
  assert.equal(runMechanicalDocsGate(archOverBytes).ok, false);

  // CONTEXT.md enforces the same 160-line / 12288-byte cap when hadContextMdAtBase === true
  const ctxOverLines = setupWorktreeRepo(t, { hadContextMdAtBase: true });
  writeFileSync(join(ctxOverLines.worktreePath, "CONTEXT.md"), arch162);
  assert.equal(runMechanicalDocsGate(ctxOverLines).ok, false);
});

test("Gate Check 3 (multi-provider parity): requires non-symlink CLAUDE.md with strict @AGENTS.md shim", (t) => {
  const paddedShim = setupWorktreeRepo(t);
  writeFileSync(join(paddedShim.worktreePath, "CLAUDE.md"), "  @AGENTS.md  \n");
  assert.equal(runMechanicalDocsGate(paddedShim).ok, true);

  const missingClaude = setupWorktreeRepo(t);
  rmSync(join(missingClaude.worktreePath, "CLAUDE.md"));
  assert.equal(runMechanicalDocsGate(missingClaude).ok, false);

  const extraTextClaude = setupWorktreeRepo(t);
  writeFileSync(join(extraTextClaude.worktreePath, "CLAUDE.md"), "@AGENTS.md\n# Extra instruction\n");
  assert.equal(runMechanicalDocsGate(extraTextClaude).ok, false);

  const symlinkClaude = setupWorktreeRepo(t);
  rmSync(join(symlinkClaude.worktreePath, "CLAUDE.md"));
  symlinkSync(join(symlinkClaude.worktreePath, "AGENTS.md"), join(symlinkClaude.worktreePath, "CLAUDE.md"));
  assert.equal(runMechanicalDocsGate(symlinkClaude).ok, false);
});

test("Gate Check 4 (topology-blind & secret hygiene): rejects forbidden terms case-insensitively, embedded secrets, and symlinks", (t) => {
  for (const term of DOCS_ALIGNMENT_TOPOLOGY_FORBIDDEN_TERMS) {
    const repoAgents = setupWorktreeRepo(t);
    writeFileSync(join(repoAgents.worktreePath, "AGENTS.md"), `# Rules\nNever call ${term.toUpperCase()} directly.\n`);
    const resAgents = runMechanicalDocsGate(repoAgents);
    assert.equal(resAgents.ok, false, `forbidden term '${term}' in AGENTS.md must fail`);

    const repoSpec = setupWorktreeRepo(t, { writeProductSpec: true });
    writeFileSync(join(repoSpec.worktreePath, "docs/product-spec.md"), `# Spec\nMentions ${term.toLowerCase()} internally.\n`);
    const resSpec = runMechanicalDocsGate(repoSpec);
    assert.equal(resSpec.ok, false, `forbidden term '${term}' in docs/product-spec.md must fail`);
  }

  // Context.md is also scanned when hadContextMdAtBase === true
  const repoCtx = setupWorktreeRepo(t, { hadContextMdAtBase: true });
  writeFileSync(join(repoCtx.worktreePath, "CONTEXT.md"), "# Context\nUses GateQueue internally.\n");
  assert.equal(runMechanicalDocsGate(repoCtx).ok, false);

  // Embedded secrets in docs fail
  const repoSecret = setupWorktreeRepo(t);
  writeFileSync(join(repoSecret.worktreePath, "AGENTS.md"), "# Rules\nToken: ghp_1234567890abcdef123456\n");
  assert.equal(runMechanicalDocsGate(repoSecret).ok, false);

  // Symlinked docs/product-spec.md fails
  const repoSymSpec = setupWorktreeRepo(t, { writeProductSpec: true });
  rmSync(join(repoSymSpec.worktreePath, "docs/product-spec.md"));
  symlinkSync(join(repoSymSpec.worktreePath, "AGENTS.md"), join(repoSymSpec.worktreePath, "docs/product-spec.md"));
  assert.equal(runMechanicalDocsGate(repoSymSpec).ok, false);
});

test("Gate Check 5 (manifest schema validity): enforces aligned mode, forbidden keys, absolute paths, and existing referenced docs.*", (t) => {
  // Missing manifest
  const missingManifest = setupWorktreeRepo(t);
  rmSync(join(missingManifest.worktreePath, REPO_MANIFEST_PATH));
  assert.equal(runMechanicalDocsGate(missingManifest).ok, false);

  // Mode must be "aligned" (not "bootstrap")
  const bootstrapMode = setupWorktreeRepo(t);
  writeFileSync(join(bootstrapMode.worktreePath, REPO_MANIFEST_PATH), makeManifestJson({ mode: "bootstrap" }));
  assert.equal(runMechanicalDocsGate(bootstrapMode).ok, false);

  // Forbidden key inside manifest
  const forbiddenKey = setupWorktreeRepo(t);
  writeFileSync(join(forbiddenKey.worktreePath, REPO_MANIFEST_PATH), makeManifestJson({ lanes: { lead: "codex" } }));
  assert.equal(runMechanicalDocsGate(forbiddenKey).ok, false);

  // Absolute path inside defaults.worktreeInclude
  const absInclude = setupWorktreeRepo(t);
  writeFileSync(
    join(absInclude.worktreePath, REPO_MANIFEST_PATH),
    makeManifestJson({ defaults: { worktreeInclude: ["/Users/alice/.env"] } }),
  );
  assert.equal(runMechanicalDocsGate(absInclude).ok, false);

  // Manifest references docs.productSpec that does not exist on disk
  const missingProductSpec = setupWorktreeRepo(t, { writeProductSpec: false });
  writeFileSync(
    join(missingProductSpec.worktreePath, REPO_MANIFEST_PATH),
    makeManifestJson({
      docs: {
        entry: "AGENTS.md",
        claudeShim: "CLAUDE.md",
        architecture: "ARCHITECTURE.md",
        productSpec: "docs/product-spec.md",
      },
    }),
  );
  assert.equal(runMechanicalDocsGate(missingProductSpec).ok, false);

  // Manifest docs.architecture contradicts hadContextMdAtBase
  const wrongArchField = setupWorktreeRepo(t, { hadContextMdAtBase: true });
  writeFileSync(
    join(wrongArchField.worktreePath, REPO_MANIFEST_PATH),
    makeManifestJson({
      docs: {
        entry: "AGENTS.md",
        claudeShim: "CLAUDE.md",
        architecture: "ARCHITECTURE.md",
      },
    }),
  );
  assert.equal(runMechanicalDocsGate(wrongArchField).ok, false);

  // Symlinked manifest fails
  const symlinkManifest = setupWorktreeRepo(t);
  rmSync(join(symlinkManifest.worktreePath, REPO_MANIFEST_PATH));
  writeFileSync(join(symlinkManifest.worktreePath, "AGENTS.md"), makeManifestJson());
  symlinkSync(join(symlinkManifest.worktreePath, "AGENTS.md"), join(symlinkManifest.worktreePath, REPO_MANIFEST_PATH));
  assert.equal(runMechanicalDocsGate(symlinkManifest).ok, false);

  // Oversize manifest exceeding maxFileBytes fails
  const oversizeManifest = setupWorktreeRepo(t);
  const resOversize = runMechanicalDocsGate({ ...oversizeManifest, maxFileBytes: 64 });
  assert.equal(resOversize.ok, false);
});
