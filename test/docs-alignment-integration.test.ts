import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import {
  DOCS_ALIGNMENT_ALIGN_COMMIT_SUBJECT,
  DOCS_ALIGNMENT_BOOTSTRAP_COMMIT_SUBJECT,
  DOCS_ALIGNMENT_BRANCH_PREFIX,
  REPO_DOCS_PROFILE,
  REPO_MANIFEST_PATH,
  computeDocsDigest,
  docsAlignmentStatePath,
  docsAlignmentWorktreeDir,
  docsAlignmentWorktreePath,
  inspectProjectDocsAlignment,
  readDocsAlignmentState,
  readRepoManifest,
  stampRepoManifestProvenance,
  writeDocsAlignmentState,
} from "../src/docs-alignment.ts";
import type { RepoManifest } from "../src/docs-alignment.ts";
import {
  isSeatMemoryRelativePathAllowed,
  judgeFilePath,
  judgeSeatFilePath,
  judgeSeatShellCommand,
  judgeShellCommand,
  writableRootsFor,
} from "../src/choke.ts";
import { saveLanes } from "../src/lanes.ts";
import { buildSeatKickoffPacket, writeProjectNotebook } from "../src/preflight.ts";
import { readProjectRegistration, resolveProject, writeProjectRegistration } from "../src/project.ts";
import { projectMemoryPresence } from "../src/project-memory.ts";
import { readProjectSettings, setProjectSkillPacks } from "../src/project-settings.ts";
import { isCommittableSeatDocPath, parseTaskWorktreePath } from "../src/workspace.ts";
import { createChoke } from "../plugin/server/choke.ts";
import type { PaseoResponderApi } from "../plugin/server/choke.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { createDocsAlignmentRunner } from "../plugin/server/docs-alignment-runner.ts";
import { executeFactorySetup, inspectFactoryForProject } from "../plugin/server/factory-setup-runner.ts";
import { checkRepoReleaseIntegrity } from "../plugin/server/release.ts";
import { injectRoleOnCreate, injectSessionEnv, isSupervisorCandidate } from "../plugin/server/roles.ts";
import { createSurfaceHandlers } from "../plugin/server/surface-rpc.ts";
import type { SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { disposeDir, gitCommitAll, gitCommitChanges, makeTempDir } from "./helpers.ts";

function gitOut(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
}

function makeCodeRepo(t: TestContext, name = "app"): { dir: string; home: string; stateDir: string; repo: string; slug: string } {
  const dir = makeTempDir(`docs-align-int-${name}-`);
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name, scripts: { test: "node --test" } }, null, 2) + "\n");
  writeFileSync(join(repo, "src", "index.ts"), "export const x = 1;\n");
  gitCommitAll(repo, "init");
  const resolved = resolveProject(repo);
  if (!resolved.ok) assert.fail(resolved.reason);
  saveLanes(stateDir, {
    supervisor: "pi/zai/glm-5.3",
    lead: "codex/gpt-5.4",
    worker: "pi/zai/glm-5.3",
    watch: "pi/zai/glm-5.3",
    freshEyes: "eye.json",
  });
  writeProjectRegistration(stateDir, resolved.slug, { root: resolved.root, name });
  return { dir, home, stateDir, repo: resolved.root, slug: resolved.slug };
}

function writeValidAlignedFiles(
  targetDir: string,
  options: { architecture?: "ARCHITECTURE.md" | "CONTEXT.md"; productSpec?: boolean; recommendedSkillPacks?: string[]; verification?: RepoManifest["verification"]; worktreeInclude?: string[] } = {},
): void {
  const arch = options.architecture ?? "ARCHITECTURE.md";
  writeFileSync(join(targetDir, "AGENTS.md"), "# Repo Rules\n- Run `npm test`.\n");
  writeFileSync(join(targetDir, "CLAUDE.md"), "@AGENTS.md\n");
  writeFileSync(join(targetDir, arch), `# ${arch}\nCore architecture.\n`);
  if (options.productSpec) {
    mkdirSync(join(targetDir, "docs"), { recursive: true });
    writeFileSync(join(targetDir, "docs", "product-spec.md"), "# Product Spec\nBehavior.\n");
  }
  mkdirSync(join(targetDir, ".paseo-factory"), { recursive: true });
  const manifest: RepoManifest = {
    schemaVersion: 1,
    docsProfile: REPO_DOCS_PROFILE,
    mode: "aligned",
    alignedAt: "2026-12-20T09:00:00.000Z",
    docs: {
      entry: "AGENTS.md",
      claudeShim: "CLAUDE.md",
      architecture: arch,
      ...(options.productSpec ? { productSpec: "docs/product-spec.md" } : {}),
    },
    verification: options.verification ?? { fastSlice: "npm test", fullGate: "npm run check", sequentialFlag: "--runInBand" },
    defaults: {
      ...(options.recommendedSkillPacks ? { recommendedSkillPacks: options.recommendedSkillPacks } : {}),
      ...(options.worktreeInclude ? { worktreeInclude: options.worktreeInclude } : {}),
    },
    docsDigest: "0".repeat(64),
  };
  const stamped = stampRepoManifestProvenance(manifest, targetDir, manifest.alignedAt);
  writeFileSync(join(targetDir, REPO_MANIFEST_PATH), JSON.stringify(stamped, null, 2) + "\n");
}

// ---- M2 Runtime Integration Checks ----------------------------------------------------------------

test("M2 integration: projectMemoryPresence omits strict @AGENTS.md shim when reading RepoManifest and preserves baseline when absent", (t) => {
  const dir = makeTempDir("docs-align-memory-");
  disposeDir(t, dir);

  // Baseline without manifest and absent CLAUDE.md
  writeFileSync(join(dir, "AGENTS.md"), "# Rules\n");
  const baseline = projectMemoryPresence(dir);
  assert.match(baseline, /read before acting: AGENTS\.md/);
  assert.match(baseline, /CLAUDE\.md \(absent — do not call read_file\)/);

  // With valid manifest + strict @AGENTS.md shim -> CLAUDE.md omitted, entry/arch/productSpec included
  writeValidAlignedFiles(dir, { architecture: "ARCHITECTURE.md", productSpec: true });
  const alignedPresence = projectMemoryPresence(dir);
  assert.match(alignedPresence, /read before acting: AGENTS\.md, ARCHITECTURE\.md, docs\/product-spec\.md/);
  assert.equal(alignedPresence.includes("CLAUDE.md"), false);

  // Non-shim CLAUDE.md is still surfaced
  writeFileSync(join(dir, "CLAUDE.md"), "# Custom Claude instructions\n");
  const customClaudePresence = projectMemoryPresence(dir);
  assert.match(customClaudePresence, /CLAUDE\.md/);
});

test("M2 integration: preflight.ts injects manifest verification only when notebook.md is absent and surfaces advisory worktreeInclude", (t) => {
  const { stateDir, repo, slug } = makeCodeRepo(t, "preflight");
  writeValidAlignedFiles(repo, {
    architecture: "ARCHITECTURE.md",
    verification: { fastSlice: "node --test test/fast.test.ts", fullGate: "npm run check", sequentialFlag: "--runInBand" },
    worktreeInclude: [".env.example", ".npmrc"],
  });

  // Without notebook.md -> Lead packet gets Turn-1 fallback verification + advisory worktreeInclude
  const withoutNotebook = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: slug,
    projectRoot: repo,
    stateDir,
    ledgerEvents: [],
  });
  assert.match(withoutNotebook, /Memory\/docs present:.*ARCHITECTURE\.md/);
  assert.match(withoutNotebook, /Memory\/docs present:.*\.paseo-factory\/manifest\.json/);
  assert.match(withoutNotebook, /fastSlice=`node --test test\/fast\.test\.ts`/);
  assert.match(withoutNotebook, /fullGate=`npm run check`/);
  assert.match(withoutNotebook, /sequentialFlag=`--runInBand`/);
  assert.match(withoutNotebook, /Advisory worktree include \(not auto-copied\): \.env\.example, \.npmrc/);

  // With notebook.md -> notebook wins, fallback verification omitted, advisory worktreeInclude stays
  writeProjectNotebook(
    stateDir,
    "# Notebook\n## 1. Verification & Run Recipe\n- Run `npm run check`\n## 2. Recurrence Guard\n| Cause | Effect |\n|---|---|\n",
    slug,
    repo,
  );
  const withNotebook = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: slug,
    projectRoot: repo,
    stateDir,
    ledgerEvents: [],
  });
  assert.equal(withNotebook.includes("Repo manifest verification (Turn-1 fallback)"), false);
  assert.match(withNotebook, /Advisory worktree include \(not auto-copied\): \.env\.example, \.npmrc/);
});

test("M2 integration: choke.ts and workspace.ts fence uncontracted Peers from ARCHITECTURE.md & .paseo-factory/manifest.json while permitting Seats", () => {
  const projectRoot = "/ws/proj";
  const stateDir = "/state/factory";
  const roots = writableRootsFor(projectRoot, stateDir, "/home", {});
  const peerFence = { workspace: projectRoot };

  for (const file of ["ARCHITECTURE.md", ".paseo-factory/manifest.json"]) {
    assert.equal(isSeatMemoryRelativePathAllowed(file), true);
    assert.equal(isCommittableSeatDocPath(file), true);

    const peerFileAsk = judgeFilePath(file, roots, peerFence);
    assert.equal(peerFileAsk.behavior, "deny");
    if (peerFileAsk.behavior === "deny") assert.equal(peerFileAsk.rule, "policy:memory-write-fenced");

    const peerShellAsk = judgeShellCommand(`echo x > ${file}`, roots, peerFence);
    assert.equal(peerShellAsk.behavior, "deny");
    if (peerShellAsk.behavior === "deny") assert.equal(peerShellAsk.rule, "policy:memory-write-fenced");

    assert.equal(judgeFilePath(file, roots, { workspace: projectRoot, scope: [file] }).behavior, "allow");
    assert.equal(judgeSeatFilePath(file, projectRoot, stateDir).behavior, "allow");
    assert.equal(judgeSeatShellCommand(`echo x > ${file}`, projectRoot, stateDir).behavior, "allow");
  }
});

test("M2 integration: checkRepoReleaseIntegrity allows alignment commits touching ARCHITECTURE.md, .paseo-factory/manifest.json, and docs/product-spec.md", async (t) => {
  const { stateDir, repo } = makeCodeRepo(t, "release-int");
  const factory = createFactory({ stateDir });
  const baseSha = gitOut(repo, ["rev-parse", "HEAD"]);
  factory.setContract({ task: "T-1", workspace: repo, gate: "true", artifact: "src/index.ts" });
  factory.ledger.append({ event: "claim_reported", task: "T-1", attempt: 1, sha: baseSha });
  factory.ledger.append({ event: "gate_started", task: "T-1", attempt: 1, cmd: "true" });
  factory.ledger.append({ event: "gate_finished", task: "T-1", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: baseSha });
  factory.ledger.append({ event: "report_written", task: "T-1", attempt: 1, path: "report-T-1-1.md" });
  await factory.accept({ task: "T-1", attempt: 1, accepted_by: "lead" });

  writeValidAlignedFiles(repo, { architecture: "ARCHITECTURE.md", productSpec: true });
  gitCommitChanges(repo, DOCS_ALIGNMENT_ALIGN_COMMIT_SUBJECT);

  const res = await checkRepoReleaseIntegrity({ factory, projectRoot: repo });
  assert.equal(res.ok, true, res.ok ? "ok" : res.message);
});

// ---- M3 Runner & Surface Integration Checks -------------------------------------------------------

test("Runner preconditions: not-git-repo, project-root-dirty (ignoring install artifacts), peers-live, and docs-alignment-busy", async (t) => {
  const { home, stateDir, repo, slug } = makeCodeRepo(t, "precond");
  const factory = createFactory({ stateDir });

  // 1. not-git-repo
  const nonGit = makeTempDir("docs-align-nongit-");
  disposeDir(t, nonGit);
  const runner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    daemon: () => ({
      agents: {
        list: async () => ({ entries: [], pageInfo: {} }),
        create: async () => ({ id: "w-1" }),
        ref: () => ({ send: async () => {}, archive: async () => ({ archivedAt: new Date().toISOString() }), timeline: { refetch: async () => ({ entries: [] }) } }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
  });
  const notGitRes = await runner.run({ projectRoot: nonGit, awaitCompletion: true });
  assert.equal(notGitRes.ok, false);
  if (!notGitRes.ok) assert.equal(notGitRes.code, "not-git-repo");

  // 2. project-root-dirty on tracked/untracked product file
  writeFileSync(join(repo, "src", "dirty.ts"), "export const dirty = true;\n");
  const dirtyRes = await runner.run({ projectRoot: repo, awaitCompletion: true });
  assert.equal(dirtyRes.ok, false);
  if (!dirtyRes.ok) assert.equal(dirtyRes.code, "project-root-dirty");
  rmSync(join(repo, "src", "dirty.ts"), { force: true });

  // Install artifacts (node_modules, package-lock.json) do NOT trip project-root-dirty
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "");
  writeFileSync(join(repo, "package-lock.json"), "{}\n");

  // 3. peers-live rejects when a writable Peer is in flight
  factory.setContract({ task: "T-PEER", workspace: repo, gate: "true", artifact: "src/index.ts", disposition: "engineer" });
  factory.requestSpawn({ task: "T-PEER", provider: "pi/zai/glm-5.3", arity: 1 });
  const peerWorktree = join(stateDir, "projects", slug, "worktrees", "T-PEER");
  const peersLiveRunner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    daemon: () => ({
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "peer-1",
                provider: "pi/zai/glm-5.3",
                title: "Peer · T-PEER",
                status: "running",
                model: null,
                labels: { seat: "agent", project: slug, task: "T-PEER" },
                archivedAt: null,
                requiresAttention: false,
                attentionReason: null,
                updatedAt: new Date().toISOString(),
                cwd: peerWorktree,
              },
            },
          ],
          pageInfo: {},
        }),
        create: async () => ({ id: "w-1" }),
        ref: () => ({ send: async () => {}, archive: async () => ({ archivedAt: new Date().toISOString() }), timeline: { refetch: async () => ({ entries: [] }) } }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
  });
  const peersRes = await peersLiveRunner.run({ projectRoot: repo, awaitCompletion: true });
  assert.equal(peersRes.ok, false);
  if (!peersRes.ok) assert.equal(peersRes.code, "peers-live");

  // 4. docs-alignment-busy rejects concurrent run on same Project
  const cleanFactory = createFactory({ stateDir: join(home, "state2") });
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const busyRunner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory: cleanFactory,
    daemon: () => ({
      agents: {
        list: async () => ({ entries: [], pageInfo: {} }),
        create: async () => ({ id: "worker-busy" }),
        ref: () => ({ send: async () => {}, archive: async () => ({ archivedAt: new Date().toISOString() }), timeline: { refetch: async () => ({ entries: [] }) } }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
    awaitTurnCompletion: async () => {
      await turnGate;
      return { outcome: "cancelled" };
    },
  });

  const firstStart = await busyRunner.run({ projectRoot: repo, awaitCompletion: false });
  assert.equal(firstStart.ok, true);
  if (firstStart.ok) assert.equal(firstStart.started, true);

  const secondAttempt = await busyRunner.run({ projectRoot: repo, awaitCompletion: false });
  assert.equal(secondAttempt.ok, false);
  if (!secondAttempt.ok) assert.equal(secondAttempt.code, "docs-alignment-busy");

  releaseTurn();
  await busyRunner.cancelForProject(slug);
});

test("Runner Path A: greenfield bootstrap on unborn 0-commit repo without git author config commits deterministically with zero LLM calls", async (t) => {
  const dir = makeTempDir("docs-align-unborn-");
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const repo = join(dir, "greenfield");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });

  const resolved = resolveProject(repo);
  if (!resolved.ok) assert.fail(resolved.reason);

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevSystem = process.env.GIT_CONFIG_SYSTEM;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_SYSTEM = "/dev/null";

  let agentCreates = 0;
  try {
    const factory = createFactory({ stateDir });
    const runner = createDocsAlignmentRunner({
      stateDir,
      home,
      factory,
      daemon: () => ({
        agents: {
          list: async () => ({ entries: [], pageInfo: {} }),
          create: async () => {
            agentCreates += 1;
            return { id: "should-not-spawn" };
          },
          ref: () => ({ send: async () => {}, archive: async () => ({ archivedAt: new Date().toISOString() }), timeline: { refetch: async () => ({ entries: [] }) } }),
        },
        providers: {
          listAvailable: async () => ({ providers: [] }),
          listModels: async () => ({ models: [] }),
        },
      }),
    });

    const res = await runner.run({ projectRoot: repo, awaitCompletion: false });
    assert.equal(res.ok, true, res.ok ? "ok" : res.error);
    if (res.ok) {
      assert.equal(res.started, false);
      assert.equal(res.inspection.status, "bootstrap");
      assert.equal(res.state.lastRun?.lane, "deterministic-bootstrap");
      assert.equal(res.state.lastRun?.attempts, 0);
      assert.equal(res.state.lastRun?.status, "succeeded");
    }
    assert.equal(agentCreates, 0);
    assert.equal(gitOut(repo, ["log", "-1", "--pretty=%s"]), DOCS_ALIGNMENT_BOOTSTRAP_COMMIT_SUBJECT);
    assert.equal(readFileSync(join(repo, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
    const manifest = readRepoManifest(repo);
    assert.equal(manifest.ok, true);
    if (manifest.ok) {
      assert.equal(manifest.manifest.mode, "bootstrap");
      assert.equal(manifest.manifest.docsDigest, computeDocsDigest(repo, manifest.manifest.docs));
    }
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
    else process.env.GIT_CONFIG_SYSTEM = prevSystem;
  }
});

test("Runner Path B: spawns worker inside project workspaceId (no temp worktree), runs 3-attempt Gate retry, stamps provenance, commits directly, and applies recommendedSkillPacks only when unset", async (t) => {
  const { home, stateDir, repo, slug } = makeCodeRepo(t, "path-b");
  const projectWsId = "wks_project_path_b";
  writeProjectRegistration(stateDir, slug, { root: repo, name: "path-b", workspaceId: projectWsId });
  const factory = createFactory({ stateDir });

  const wsCreateCalls: Array<{ wsId: string; title?: string; labels?: Record<string, string>; config?: Record<string, unknown> }> = [];
  const directCreateCalls: Array<{ cwd?: string; title?: string; labels?: Record<string, string>; config?: Record<string, unknown> }> = [];
  const sentPrompts: string[] = [];
  let archivedCount = 0;
  let turnCount = 0;
  const cleanupCalls: Array<{ home: string | undefined; worktreesDir: string }> = [];

  const runner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    cleanupWorkspaces: async (targetHome, input) => {
      cleanupCalls.push({ home: targetHome, worktreesDir: input.worktreesDir });
      return { ok: true, removedWorkspaceIds: [], removedProjectIds: [] };
    },
    daemon: () => ({
      workspaces: {
        ref: (wsId) => ({
          agents: {
            create: async (req) => {
              wsCreateCalls.push({
                wsId,
                title: req.title,
                labels: req.labels,
                config: req.config as Record<string, unknown>,
              });
              return { id: "docs-worker-1" };
            },
          },
        }),
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: {} }),
        create: async (req) => {
          directCreateCalls.push({
            cwd: req.cwd,
            title: req.title,
            labels: req.labels,
            config: req.config as Record<string, unknown>,
          });
          return { id: "docs-worker-fallback" };
        },
        ref: () => ({
          send: async (msg) => {
            sentPrompts.push(msg);
          },
          archive: async () => {
            archivedCount += 1;
            return { archivedAt: new Date().toISOString() };
          },
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
    awaitTurnCompletion: async () => {
      turnCount += 1;
      if (turnCount === 1) {
        // Attempt 1: Gate RED (bad CLAUDE.md + forbidden topology term)
        writeFileSync(join(repo, "AGENTS.md"), "# Rules\nCall supervisor_dispatch_lead.\n");
        writeFileSync(join(repo, "CLAUDE.md"), "# Not a shim\n");
        writeFileSync(join(repo, "ARCHITECTURE.md"), "# Architecture\nLayer 1.\n");
        mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
        writeFileSync(
          join(repo, REPO_MANIFEST_PATH),
          JSON.stringify({
            schemaVersion: 1,
            docsProfile: REPO_DOCS_PROFILE,
            mode: "aligned",
            docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md", architecture: "ARCHITECTURE.md" },
            verification: { fastSlice: "npm test" },
            defaults: {},
          }),
        );
      } else {
        // Attempt 2: Gate GREEN (valid docs, placeholder provenance, valid + unknown skill packs)
        writeFileSync(join(repo, "AGENTS.md"), "# Rules\n- Run `npm test`.\n");
        writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
        writeFileSync(join(repo, "ARCHITECTURE.md"), "# Architecture\nCore layer.\n");
        mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
        writeFileSync(
          join(repo, REPO_MANIFEST_PATH),
          JSON.stringify({
            schemaVersion: 1,
            docsProfile: REPO_DOCS_PROFILE,
            mode: "aligned",
            docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md", architecture: "ARCHITECTURE.md" },
            verification: { fastSlice: "npm test" },
            defaults: { recommendedSkillPacks: ["expo", "unknown-pack"] },
          }),
        );
      }
      return { outcome: "completed" };
    },
  });

  const res = await runner.run({ projectRoot: repo, awaitCompletion: true });
  assert.equal(res.ok, true, res.ok ? "ok" : res.error);
  if (res.ok) {
    assert.equal(res.inspection.status, "aligned");
    assert.equal(res.state.lastRun?.status, "succeeded");
    assert.equal(res.state.lastRun?.attempts, 2);
  }

  // Spawned directly in the Project's own Paseo workspace — zero extra workspace/worktree created
  assert.equal(wsCreateCalls.length, 1);
  assert.equal(directCreateCalls.length, 0);
  const req = wsCreateCalls[0]!;
  assert.equal(req.wsId, projectWsId);
  assert.equal(req.title, "Docs Alignment");
  assert.equal(req.labels?.factoryInternal, "docs-alignment");
  assert.equal(req.labels?.project, slug);
  assert.equal(req.labels?.seat, undefined);
  assert.equal(req.labels?.task, undefined);
  assert.notEqual(req.config?.provider, "factory-lead");
  assert.equal(existsSync(docsAlignmentWorktreeDir(stateDir, slug)), false);
  assert.equal(gitOut(repo, ["branch", "--list", `${DOCS_ALIGNMENT_BRANCH_PREFIX}*`]), "");
  assert.equal(cleanupCalls.length, 0, "must never sweep workspaces during in-workspace run");

  // Attempt 2 prompt received Gate errors from Attempt 1
  assert.equal(sentPrompts.length, 2);
  assert.match(sentPrompts[1]!, /supervisor_dispatch_lead|CLAUDE\.md/i);

  // Server stamped provenance & committed directly on projectRoot
  assert.equal(gitOut(repo, ["log", "-1", "--pretty=%s"]), DOCS_ALIGNMENT_ALIGN_COMMIT_SUBJECT);
  assert.equal(gitOut(repo, ["status", "--porcelain"]), "");
  const landedManifest = readRepoManifest(repo);
  assert.equal(landedManifest.ok, true);
  if (landedManifest.ok) {
    assert.equal(landedManifest.manifest.docsDigest, computeDocsDigest(repo, landedManifest.manifest.docs));
  }

  // Valid recommendedSkillPacks enabled when previously unset
  assert.deepEqual(readProjectSettings(stateDir, slug).skillPacks, ["expo"]);
  assert.equal(archivedCount, 1);

  // Re-running when Owner already configured skillPacks NEVER overwrites them
  setProjectSkillPacks(stateDir, slug, ["science"]);
  turnCount = 0;
  const rerun = await runner.run({ projectRoot: repo, awaitCompletion: true });
  assert.equal(rerun.ok, true);
  assert.deepEqual(readProjectSettings(stateDir, slug).skillPacks, ["science"]);

  // Fallback to daemon.agents.create({ cwd: repo }) when daemon.workspaces is absent
  const fallbackCreates: Array<{ cwd?: string }> = [];
  const fallbackRunner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    daemon: () => ({
      agents: {
        list: async () => ({ entries: [], pageInfo: {} }),
        create: async (createReq) => {
          fallbackCreates.push({ cwd: createReq.cwd });
          return { id: "docs-worker-fb" };
        },
        ref: () => ({ send: async () => {}, archive: async () => ({}), timeline: { refetch: async () => ({ entries: [] }) } }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
    awaitTurnCompletion: async () => {
      writeValidAlignedFiles(repo, { architecture: "ARCHITECTURE.md" });
      return { outcome: "completed" };
    },
  });
  const fbRes = await fallbackRunner.run({ projectRoot: repo, awaitCompletion: true });
  assert.equal(fbRes.ok, true, fbRes.ok ? "ok" : fbRes.error);
  assert.deepEqual(fallbackCreates, [{ cwd: repo }]);
});

test("Runner Path B failure: 3 failed Gate attempts persist failed state and roll back project-root to exact pre-run state without sweeping workspace", async (t) => {
  const { home, stateDir, repo, slug } = makeCodeRepo(t, "path-b-fail");
  const originalAgents = "# Original\n- Keep me.\n";
  writeFileSync(join(repo, "AGENTS.md"), originalAgents);
  gitCommitChanges(repo, "add original AGENTS.md");
  writeProjectRegistration(stateDir, slug, { root: repo, name: "path-b-fail", workspaceId: "wks_path_b_fail" });

  const factory = createFactory({ stateDir });
  const headBefore = gitOut(repo, ["rev-parse", "HEAD"]);
  const cleanupCalls: Array<{ home: string | undefined; worktreesDir: string }> = [];

  const runner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    cleanupWorkspaces: async (targetHome, input) => {
      cleanupCalls.push({ home: targetHome, worktreesDir: input.worktreesDir });
      return { ok: true, removedWorkspaceIds: [], removedProjectIds: [] };
    },
    daemon: () => ({
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => ({ id: "docs-worker-fail" }),
          },
        }),
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: {} }),
        create: async () => ({ id: "unused" }),
        ref: () => ({
          send: async () => {},
          archive: async () => ({ archivedAt: new Date().toISOString() }),
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
    awaitTurnCompletion: async () => {
      // Corrupt pre-existing AGENTS.md and create invalid new files -> Gate always RED
      writeFileSync(join(repo, "AGENTS.md"), "# Corrupted\n");
      writeFileSync(join(repo, "CLAUDE.md"), "broken\n");
      mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
      writeFileSync(join(repo, REPO_MANIFEST_PATH), "{broken");
      return { outcome: "completed" };
    },
  });

  const res = await runner.run({ projectRoot: repo, awaitCompletion: true });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "gate-failed");
    assert.ok((res.gateFailures?.length ?? 0) > 0);
  }
  const persisted = readDocsAlignmentState(stateDir, slug);
  assert.equal(persisted?.activeRun, undefined);
  assert.equal(persisted?.lastRun?.status, "failed");
  assert.equal(persisted?.lastRun?.attempts, 3);
  assert.equal(gitOut(repo, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(gitOut(repo, ["status", "--porcelain"]), "");
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), originalAgents);
  assert.equal(existsSync(join(repo, "CLAUDE.md")), false);
  assert.equal(existsSync(join(repo, ".paseo-factory")), false);
  assert.equal(cleanupCalls.length, 0);
});

test("Lifecycle & Surface: recoverInterruptedRuns, projectReset vs projectRotate, inspectFactoryForProject, and align_project_docs setup action", async (t) => {
  const { home, stateDir, repo, slug } = makeCodeRepo(t, "surface");
  const factory = createFactory({ stateDir });

  // 1. Interrupted run recovery & orphan worktree cleanup
  const orphanWt = join(docsAlignmentWorktreeDir(stateDir, slug), "orphan-run");
  mkdirSync(orphanWt, { recursive: true });
  writeDocsAlignmentState(stateDir, slug, {
    schemaVersion: 1,
    activeRun: {
      runId: "orphan-run",
      status: "running",
      mode: "aligned",
      startedAt: "2026-12-20T08:00:00.000Z",
      attempts: 1,
      lane: "codex/gpt-5.4",
      warnings: [],
    },
  });

  const recoverCleanupCalls: Array<{ home: string | undefined; worktreesDir: string }> = [];
  const runner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    cleanupWorkspaces: async (targetHome, input) => {
      recoverCleanupCalls.push({ home: targetHome, worktreesDir: input.worktreesDir });
      return { ok: true, removedWorkspaceIds: [], removedProjectIds: [] };
    },
    daemon: () => ({
      agents: {
        list: async () => ({ entries: [], pageInfo: {} }),
        create: async () => ({ id: "w-1" }),
        ref: () => ({ send: async () => {}, archive: async () => ({ archivedAt: new Date().toISOString() }), timeline: { refetch: async () => ({ entries: [] }) } }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
  });
  await runner.recoverInterruptedRuns();
  const afterRecover = readDocsAlignmentState(stateDir, slug);
  assert.equal(afterRecover?.activeRun, undefined);
  assert.equal(afterRecover?.lastRun?.status, "failed");
  assert.equal(existsSync(orphanWt), false);
  assert.deepEqual(recoverCleanupCalls, [
    { home, worktreesDir: docsAlignmentWorktreeDir(stateDir, slug) },
  ]);

  // 2. inspectFactoryForProject includes bounded 1-line docsAlignment summary
  const inspectSnap = await inspectFactoryForProject(
    { stateDir, home, factory, vaultRunner: async () => Buffer.from("") },
    { slug, root: repo },
  );
  assert.equal(inspectSnap.docsAlignment.status, "failed");
  assert.equal(inspectSnap.docsAlignment.summary.includes("\n"), false);

  // 3. executeFactorySetup executes align_project_docs as Tier 1 immediately
  let setupCalled = false;
  const setupRes = await executeFactorySetup(
    {
      stateDir,
      home,
      factory,
      vaultRunner: async () => Buffer.from(""),
      runDocsAlignment: async (input) => {
        setupCalled = true;
        assert.equal(input.awaitCompletion, true);
        return {
          ok: true,
          started: false,
          project: slug,
          projectRoot: repo,
          state: { schemaVersion: 1 },
          inspection: inspectProjectDocsAlignment(repo, stateDir, slug),
        };
      },
    },
    { slug, root: repo },
    { actions: [{ kind: "align_project_docs" }], reason: "Align project docs" },
  );
  assert.equal(setupRes.ok, true);
  assert.equal(setupCalled, true);

  // 4. projectRotate preserves docs-alignment.json; projectReset clears it & temp worktrees
  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async () => ({ entries: [], pageInfo: {} }),
      create: async () => ({ id: "unused" }),
      ref: () => ({ send: async () => {}, archive: async () => ({ archivedAt: new Date().toISOString() }), timeline: { refetch: async () => ({ entries: [] }) } }),
    },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "pi", available: true }] }),
      listModels: async () => ({ models: [] }),
    },
  };
  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon,
    usagePaths: { userHome: home, stateDir },
    rotateProjectMailbox: () => {},
  });

  const rotateRes = await handlers.projectRotate({ projectRoot: repo });
  assert.equal(rotateRes.ok, true);
  assert.equal(existsSync(docsAlignmentStatePath(stateDir, slug)), true, "projectRotate must preserve docs-alignment.json");

  mkdirSync(join(docsAlignmentWorktreeDir(stateDir, slug), "stale-wt"), { recursive: true });
  const resetRes = await handlers.projectReset({ projectRoot: repo });
  assert.equal(resetRes.ok, true);
  assert.equal(existsSync(docsAlignmentStatePath(stateDir, slug)), false, "projectReset must clear docs-alignment.json");
  assert.equal(existsSync(docsAlignmentWorktreeDir(stateDir, slug)), false, "projectReset must clear docs-alignment-worktrees");
});

// ---- Gate 2 Permanent Coverage Gaps ---------------------------------------------------------------

test("Gate 2 coverage 1: choke decideDocsAlignmentAsk at projectRoot allows AGENTS.md writes & .paseo-factory/docs mkdirs while denying product writes, git commit, factory CLI, and state reads", async (t) => {
  const { stateDir, repo, slug } = makeCodeRepo(t, "choke-da");

  const factory = createFactory({ stateDir });
  const choke = createChoke({ factory, homeDir: "/fake-home" });
  const responses: AgentPermissionResponse[] = [];
  const paseo: PaseoResponderApi = {
    agents: {
      ref: () => ({
        respondToPermission: async ({ response }) => {
          responses.push(response);
        },
      }),
    },
  };

  const askShell = async (id: string, command: string): Promise<AgentPermissionResponse> => {
    await choke.onPermissionAsked(
      {
        agent: {
          id: "da-worker-choke",
          cwd: repo,
          labels: { factoryInternal: "docs-alignment", project: slug, runId: "run-choke-1" },
        },
        request: {
          id,
          provider: "codex",
          name: "Bash",
          kind: "tool",
          detail: { type: "shell", command, cwd: repo },
        },
      },
      paseo,
    );
    return responses.at(-1)!;
  };

  assert.equal((await askShell("da-allow-agents", "cat > AGENTS.md")).behavior, "allow");
  assert.equal((await askShell("da-allow-mkdir-pf", "mkdir -p .paseo-factory")).behavior, "allow");
  assert.equal((await askShell("da-allow-mkdir-docs", "mkdir -p docs")).behavior, "allow");

  assert.equal((await askShell("da-deny-src", "echo bad > src/index.ts")).behavior, "deny");
  assert.equal((await askShell("da-deny-commit", "git commit -m nope")).behavior, "deny");
  assert.equal((await askShell("da-deny-state", `cat ${join(stateDir, "ledger.jsonl")}`)).behavior, "deny");

  const deniedCli = await askShell("da-deny-cli", "factory status");
  assert.equal(deniedCli.behavior, "deny");
  if (deniedCli.behavior === "deny") {
    assert.match(deniedCli.message ?? "", /factory CLI/i);
  }
});

test("Gate 2 coverage 2: docs-alignment worker at projectRoot is never a Supervisor candidate, never auto-adopted, and skipped by injectRoleOnCreate/injectSessionEnv", async (t) => {
  const { home, stateDir, repo, slug } = makeCodeRepo(t, "sup-guard");
  saveLanes(stateDir, {
    supervisor: "codex/gpt-5.4",
    lead: "codex/gpt-5.4",
    worker: "codex/gpt-5.4",
    watch: "pi/zai/glm-5.3",
    freshEyes: "eye.json",
  });
  writeProjectRegistration(stateDir, slug, { root: repo, name: "sup-guard", workspaceId: "wks_proj_sup_guard" });

  const workerAgent = {
    id: "da-worker-sup-guard",
    provider: "codex/gpt-5.4",
    title: "Docs Alignment",
    status: "running",
    model: "gpt-5.4",
    labels: { factoryInternal: "docs-alignment", project: slug, runId: "run-sup-guard" },
    workspaceId: "wks_proj_sup_guard",
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    updatedAt: new Date().toISOString(),
    cwd: repo,
  };

  assert.equal(
    isSupervisorCandidate(workerAgent, { stateDir, slug, providers: [{ provider: "codex" }] }),
    false,
  );
  assert.equal(
    injectRoleOnCreate(
      {
        config: { provider: "codex/gpt-5.4", cwd: repo, title: "Docs Alignment" },
        labels: { factoryInternal: "docs-alignment", project: slug, runId: "run-sup-guard" },
        env: {},
      } as never,
      stateDir,
      home,
    ),
    undefined,
  );
  assert.equal(
    injectSessionEnv(
      {
        agentId: workerAgent.id,
        cwd: repo,
        env: {},
        provider: "codex/gpt-5.4",
        reason: "create",
        purpose: "interactive",
        title: "Docs Alignment",
        labels: { factoryInternal: "docs-alignment", project: slug, runId: "run-sup-guard" },
        workspaceId: "wks_proj_sup_guard",
      },
      stateDir,
      home,
    ),
    undefined,
  );

  let sendCount = 0;
  const factory = createFactory({ stateDir });
  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async () => ({ entries: [{ agent: workerAgent }], pageInfo: {} }),
      create: async () => ({ id: "unused" }),
      ref: () => ({
        send: async () => {
          sendCount += 1;
        },
        archive: async () => ({ archivedAt: new Date().toISOString() }),
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
      listModels: async () => ({ models: [] }),
    },
  };

  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    daemon,
    usagePaths: { userHome: home, stateDir },
  });

  await handlers.supervisorSessionOpened({ agentId: workerAgent.id, cwd: repo, workspaceId: "wks_proj_sup_guard" });
  assert.equal(readProjectRegistration(stateDir, slug)?.supervisor, undefined);
  assert.equal(sendCount, 0);
});

test("Gate 2 coverage 3: docs-alignment-runner resolves claude-code, agy, and legacy zcode Lead lanes via catalog aliases and migration", async (t) => {
  const cases = [
    { name: "alias-claude", leadLane: "claude-code/claude-sonnet-4-6", daemonProvider: "claude", expectedProvider: "claude/claude-sonnet-4-6", expectedThinking: undefined, rawWrite: false },
    { name: "alias-agy", leadLane: "agy/gemini-3-pro", daemonProvider: "antigravity", expectedProvider: "antigravity/gemini-3-pro", expectedThinking: undefined, rawWrite: false },
    { name: "legacy-zcode", leadLane: "zcode/glm-5.3", daemonProvider: "pi", expectedProvider: "pi/zcode/glm-5.3", expectedThinking: undefined, rawWrite: true },
    { name: "antigravity-direct", leadLane: "antigravity/gemini-pro-orchestrator-neon", daemonProvider: "antigravity", expectedProvider: "antigravity/gemini-pro-orchestrator-neon", expectedThinking: undefined, rawWrite: false },
    { name: "pi-nested-thinking", leadLane: "pi/github-copilot/gpt-6.1-sol:high", daemonProvider: "pi", expectedProvider: "pi/github-copilot/gpt-6.1-sol", expectedThinking: "high", rawWrite: false },
  ] as const;

  for (const c of cases) {
    const { home, stateDir, repo, slug } = makeCodeRepo(t, c.name);
    if (c.rawWrite) {
      writeFileSync(
        join(stateDir, "lanes.json"),
        JSON.stringify({
          supervisor: "pi/zai/glm-5.3",
          lead: c.leadLane,
          worker: "pi/zai/glm-5.3",
          watch: "pi/zai/glm-5.3",
          freshEyes: "eye.json",
        }),
      );
    } else {
      saveLanes(stateDir, {
        supervisor: "pi/zai/glm-5.3",
        lead: c.leadLane,
        worker: "pi/zai/glm-5.3",
        watch: "pi/zai/glm-5.3",
        freshEyes: "eye.json",
      });
    }

    const createdConfigs: Array<{ provider: string; thinkingOptionId?: string; hasModelProp: boolean }> = [];
    let workerWorktree = "";
    const runner = createDocsAlignmentRunner({
      stateDir,
      home,
      factory: createFactory({ stateDir }),
      daemon: () => ({
        agents: {
          list: async () => ({ entries: [], pageInfo: {} }),
          create: async (req) => {
            const sep = req.config.provider.indexOf("/");
            if (sep <= 0 || sep === req.config.provider.length - 1) {
              throw new Error('Expected config.provider in "provider/model" format');
            }
            createdConfigs.push({
              provider: req.config.provider,
              ...(req.config.thinkingOptionId !== undefined ? { thinkingOptionId: req.config.thinkingOptionId } : {}),
              hasModelProp: "model" in req.config,
            });
            workerWorktree = req.cwd;
            return { id: `worker-${c.name}` };
          },
          ref: () => ({
            send: async () => {},
            archive: async () => ({ archivedAt: new Date().toISOString() }),
            timeline: { refetch: async () => ({ entries: [] }) },
          }),
        },
        providers: {
          listAvailable: async () => ({ providers: [{ provider: c.daemonProvider, available: true }] }),
          listModels: async () => ({ models: [] }),
        },
      }),
      stopAgent: async () => ({ ok: true }),
      awaitTurnCompletion: async () => {
        writeValidAlignedFiles(workerWorktree, { architecture: "ARCHITECTURE.md" });
        return { outcome: "completed" };
      },
    });

    const res = await runner.run({ projectRoot: repo, awaitCompletion: true });
    assert.equal(res.ok, true, `${c.name} should not fail: ${res.ok ? "ok" : res.error}`);
    assert.equal(createdConfigs.length, 1);
    assert.equal(createdConfigs[0]!.provider, c.expectedProvider);
    assert.equal(createdConfigs[0]!.thinkingOptionId, c.expectedThinking);
    assert.equal(createdConfigs[0]!.hasModelProp, false);
    assert.equal(readDocsAlignmentState(stateDir, slug)?.lastRun?.status, "succeeded");
  }
});

test("Gate 2 coverage 4: docs-alignment-runner real notifyTurnAfter path settles synchronous/immediate turn completion without awaitTurnCompletion mock", async (t) => {
  const { home, stateDir, repo, slug } = makeCodeRepo(t, "notify-turn-after");
  const factory = createFactory({ stateDir });
  let workerWorktree = "";
  let createdAgentId = "";

  const runner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    daemon: () => ({
      agents: {
        list: async () => ({ entries: [], pageInfo: {} }),
        create: async (req) => {
          workerWorktree = req.cwd;
          createdAgentId = "da-sync-notify-1";
          return { id: createdAgentId };
        },
        ref: (id) => ({
          send: async () => {
            // Simulate provider firing turn_ended synchronously inside send()
            writeValidAlignedFiles(workerWorktree, { architecture: "ARCHITECTURE.md" });
            runner.notifyTurnAfter({ agentId: id, outcome: { kind: "completed" } });
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
  });

  const res = await runner.run({ projectRoot: repo, awaitCompletion: true, timeoutMs: 5_000 });
  assert.equal(res.ok, true, res.ok ? "ok" : res.error);
  if (res.ok) {
    assert.equal(res.inspection.status, "aligned");
    assert.equal(res.state.lastRun?.status, "succeeded");
    assert.equal(res.state.lastRun?.attempts, 1);
  }
  assert.equal(createdAgentId, "da-sync-notify-1");
  assert.equal(inspectProjectDocsAlignment(repo, stateDir, slug).status, "aligned");
});

test("Regression: active worker advancing past inactivity timeout succeeds instead of timing out", async (t) => {
  const { home, stateDir, repo, slug } = makeCodeRepo(t, "active-progress");
  const factory = createFactory({ stateDir });
  let status: "running" | "idle" = "running";
  let tick = 0;
  let updatedAt = "2026-12-23T10:00:00.000Z";
  let timelineEntries: Array<{ seq: number; timestamp: string; type: string; text: string }> = [];
  let timers: ReturnType<typeof setTimeout>[] = [];

  const runner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    pollIntervalMs: 30,
    daemon: () => ({
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "da-active-1",
                provider: "codex/gpt-5.4",
                title: "Docs Alignment",
                status,
                model: "gpt-5.4",
                labels: { factoryInternal: "docs-alignment", project: slug },
                archivedAt: null,
                requiresAttention: false,
                attentionReason: null,
                updatedAt,
                cwd: repo,
              },
            },
          ],
          pageInfo: {},
        }),
        create: async () => ({ id: "da-active-1" }),
        ref: () => ({
          send: async () => {
            // Advance progress every 50ms for ~250ms (well past inactivity timeoutMs: 150ms)
            for (let i = 1; i <= 5; i += 1) {
              timers.push(
                setTimeout(() => {
                  tick += 1;
                  updatedAt = `2026-12-23T10:00:0${tick}.000Z`;
                  timelineEntries = [{ seq: tick, timestamp: updatedAt, type: "tool_call", text: `step ${tick}` }];
                  if (i === 5) {
                    writeValidAlignedFiles(repo, { architecture: "ARCHITECTURE.md" });
                    status = "idle";
                  }
                }, i * 50),
              );
            }
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
          timeline: { refetch: async () => ({ entries: timelineEntries }) },
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
  });

  try {
    const res = await runner.run({
      projectRoot: repo,
      awaitCompletion: true,
      timeoutMs: 150,
      maxTurnTimeoutMs: 2_000,
    });
    assert.equal(res.ok, true, res.ok ? "ok" : res.error);
    if (res.ok) {
      assert.equal(res.inspection.status, "aligned");
      assert.equal(res.state.lastRun?.status, "succeeded");
    }
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
});

test("Regression: truly stalled worker times out with stall message and rolls back partial edits", async (t) => {
  const { home, stateDir, repo, slug } = makeCodeRepo(t, "stalled-worker");
  const factory = createFactory({ stateDir });
  const headBefore = gitOut(repo, ["rev-parse", "HEAD"]);

  const runner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    pollIntervalMs: 30,
    daemon: () => ({
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "da-stalled-1",
                provider: "codex/gpt-5.4",
                title: "Docs Alignment",
                status: "running",
                model: "gpt-5.4",
                labels: { factoryInternal: "docs-alignment", project: slug },
                archivedAt: null,
                requiresAttention: false,
                attentionReason: null,
                updatedAt: "2026-12-23T10:00:00.000Z",
                cwd: repo,
              },
            },
          ],
          pageInfo: {},
        }),
        create: async () => ({ id: "da-stalled-1" }),
        ref: () => ({
          send: async () => {
            writeFileSync(join(repo, "AGENTS.md"), "# Partial write\n");
            mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
            writeFileSync(join(repo, REPO_MANIFEST_PATH), "{partial");
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
  });

  const res = await runner.run({
    projectRoot: repo,
    awaitCompletion: true,
    timeoutMs: 120,
    maxTurnTimeoutMs: 2_000,
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "worker-timeout");
    assert.match(res.error, /stalled with no progress/i);
  }
  assert.equal(gitOut(repo, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(gitOut(repo, ["status", "--porcelain"]), "");
  assert.equal(existsSync(join(repo, "AGENTS.md")), false);
  assert.equal(existsSync(join(repo, ".paseo-factory")), false);
});

test("Regression: pre-existing untouched install artifacts in projectRoot do not trip scope-violation and are not committed", async (t) => {
  const { home, stateDir, repo } = makeCodeRepo(t, "install-artifacts");
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
  const factory = createFactory({ stateDir });

  const runner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    daemon: () => ({
      agents: {
        list: async () => ({ entries: [], pageInfo: {} }),
        create: async () => ({ id: "da-install-1" }),
        ref: () => ({
          send: async () => {},
          archive: async () => ({ archivedAt: new Date().toISOString() }),
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
    awaitTurnCompletion: async () => {
      writeValidAlignedFiles(repo, { architecture: "ARCHITECTURE.md" });
      return { outcome: "completed" };
    },
  });

  const res = await runner.run({ projectRoot: repo, awaitCompletion: true });
  assert.equal(res.ok, true, res.ok ? "ok" : res.error);
  const committedFiles = gitOut(repo, ["show", "--pretty=", "--name-only", "HEAD"]).split("\n").filter(Boolean);
  assert.equal(committedFiles.includes("package-lock.json"), false);
  assert.equal(committedFiles.some((f) => f.startsWith("node_modules/")), false);
  assert.equal(existsSync(join(repo, "package-lock.json")), true);
  assert.equal(existsSync(join(repo, "node_modules", "dep", "index.js")), true);
});
