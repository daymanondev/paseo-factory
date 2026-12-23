import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DOCS_ALIGNMENT_AGENTS_MAX_BYTES,
  DOCS_ALIGNMENT_ARCH_MAX_BYTES,
  DOCS_ALIGNMENT_BRANCH_PREFIX,
  DOCS_ALIGNMENT_FORBIDDEN_MANIFEST_KEYS,
  REPO_DOCS_PROFILE,
  REPO_MANIFEST_PATH,
  docsAlignmentWorktreeDir,
  docsAlignmentWorktreePath,
  parseRepoManifest,
  readDocsAlignmentState,
  readRepoManifest,
  runMechanicalDocsGate,
  writeDocsAlignmentState,
} from "../src/docs-alignment.ts";
import { saveLanes } from "../src/lanes.ts";
import { resolveProject, writeProjectRegistration } from "../src/project.ts";
import { readProjectSettings, setProjectSkillPacks } from "../src/project-settings.ts";
import { createChoke } from "../plugin/server/choke.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { createDocsAlignmentRunner } from "../plugin/server/docs-alignment-runner.ts";
import { disposeDir, gitCommitAll, gitCommitChanges, makeTempDir } from "./helpers.ts";

function gitOut(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
}

function makeCodeRepo(
  t: TestContext,
  name: string,
  extraFiles: Record<string, string> = {},
): { dir: string; home: string; stateDir: string; repo: string; slug: string; baseSha: string } {
  const dir = makeTempDir(`da-chal-${name}-`);
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "state");
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name, scripts: { test: "node --test" } }) + "\n");
  writeFileSync(join(repo, "src/index.ts"), "export const x = 1;\n");
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = join(repo, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  const baseSha = gitCommitAll(repo, "base");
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
  return { dir, home, stateDir, repo: resolved.root, slug: resolved.slug, baseSha };
}

// ---- Passing boundary, security, and lifecycle probes ----

test("Challenger: symlinked parent directories (.paseo-factory/ and docs/) escaping worktree are rejected", (t) => {
  const { dir, repo, baseSha } = makeCodeRepo(t, "sym-parent");
  const outside = join(dir, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "product-spec.md"), "# Outside Spec\n");
  writeFileSync(
    join(outside, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      docsProfile: REPO_DOCS_PROFILE,
      mode: "aligned",
      alignedAt: "2026-12-20T09:00:00.000Z",
      docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md" },
      verification: {},
      defaults: {},
      docsDigest: "a".repeat(64),
    }),
  );

  // Symlinked docs/ dir escaping worktree fails Mechanical Docs Gate
  writeFileSync(join(repo, "AGENTS.md"), "# Rules\n");
  writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
  writeFileSync(join(repo, "ARCHITECTURE.md"), "# Arch\n");
  symlinkSync(outside, join(repo, "docs"));
  mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
  writeFileSync(
    join(repo, REPO_MANIFEST_PATH),
    JSON.stringify({
      schemaVersion: 1,
      docsProfile: REPO_DOCS_PROFILE,
      mode: "aligned",
      docs: {
        entry: "AGENTS.md",
        claudeShim: "CLAUDE.md",
        architecture: "ARCHITECTURE.md",
        productSpec: "docs/product-spec.md",
      },
      verification: {},
      defaults: {},
    }),
  );
  const gateRes = runMechanicalDocsGate({ worktreePath: repo, baseSha, hadContextMdAtBase: false });
  assert.equal(gateRes.ok, false);

  // Symlinked .paseo-factory/ dir escaping worktree fails readRepoManifest
  const { repo: repo2 } = makeCodeRepo(t, "sym-manifest-dir");
  symlinkSync(outside, join(repo2, ".paseo-factory"));
  const readRes = readRepoManifest(repo2);
  assert.equal(readRes.ok, false);
});

test("Challenger: parseRepoManifest rejects forbidden keys across docs, verification, defaults, and __proto__", () => {
  for (const key of DOCS_ALIGNMENT_FORBIDDEN_MANIFEST_KEYS) {
    const base = {
      schemaVersion: 1,
      docsProfile: REPO_DOCS_PROFILE,
      mode: "aligned",
      alignedAt: "2026-12-20T09:00:00.000Z",
      docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md" },
      verification: { fastSlice: "npm test" },
      defaults: { worktreeInclude: [".env.example"] },
      docsDigest: "a".repeat(64),
    };
    const inDocs = { ...base, docs: { ...base.docs, [key]: true } };
    const inVerification = { ...base, verification: { ...base.verification, [key]: true } };
    const inDefaults = { ...base, defaults: { ...base.defaults, [key]: true } };
    const inProto = JSON.parse(
      `{"schemaVersion":1,"docsProfile":"paseo-factory-v1","mode":"aligned","alignedAt":"2026-12-20T09:00:00.000Z","docs":{"entry":"AGENTS.md","claudeShim":"CLAUDE.md"},"verification":{},"defaults":{},"docsDigest":"${"a".repeat(64)}","__proto__":{"${key}":true}}`,
    );
    assert.equal(parseRepoManifest(inDocs).ok, false, `docs.${key} must be rejected`);
    assert.equal(parseRepoManifest(inVerification).ok, false, `verification.${key} must be rejected`);
    assert.equal(parseRepoManifest(inDefaults).ok, false, `defaults.${key} must be rejected`);
    assert.equal(parseRepoManifest(inProto).ok, false, `__proto__.${key} must be rejected`);
  }
});

test("Challenger: Gate Check 2 enforces UTF-8 byte limits on multi-byte characters and Check 4 catches mixed-case forbidden terms", (t) => {
  const { repo, baseSha } = makeCodeRepo(t, "utf8-terms");
  const agentsMultiByte = `# Rules\n${"漢".repeat(2100)}\n`;
  assert.ok(agentsMultiByte.length < DOCS_ALIGNMENT_AGENTS_MAX_BYTES);
  assert.ok(Buffer.byteLength(agentsMultiByte, "utf8") > DOCS_ALIGNMENT_AGENTS_MAX_BYTES);
  writeFileSync(join(repo, "AGENTS.md"), agentsMultiByte);
  writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
  writeFileSync(join(repo, "ARCHITECTURE.md"), `# Arch\n${"漢".repeat(4100)}\n`);
  assert.ok(Buffer.byteLength(readFileSync(join(repo, "ARCHITECTURE.md"), "utf8"), "utf8") > DOCS_ALIGNMENT_ARCH_MAX_BYTES);
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "docs/product-spec.md"), "# Spec\nMentions PASEO-FACTORY_foo, GateQueue, and Agent_Ask.\n");
  mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
  writeFileSync(
    join(repo, REPO_MANIFEST_PATH),
    JSON.stringify({
      schemaVersion: 1,
      docsProfile: REPO_DOCS_PROFILE,
      mode: "aligned",
      docs: {
        entry: "AGENTS.md",
        claudeShim: "CLAUDE.md",
        architecture: "ARCHITECTURE.md",
        productSpec: "docs/product-spec.md",
      },
      verification: {},
      defaults: {},
    }),
  );
  const res = runMechanicalDocsGate({ worktreePath: repo, baseSha, hadContextMdAtBase: false });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("AGENTS.md") && e.includes("UTF-8 bytes")));
  assert.ok(res.errors.some((e) => e.includes("ARCHITECTURE.md") && e.includes("UTF-8 bytes")));
  assert.ok(res.errors.some((e) => e.includes("GateQueue")));
  assert.ok(res.errors.some((e) => e.includes("paseo-factory_")));
  assert.ok(res.errors.some((e) => e.includes("agent_ask")));
});

test("Challenger: git-shim blocks contracted Peer commits to ARCHITECTURE.md and .paseo-factory/manifest.json unless in scope", (t) => {
  const { stateDir, repo } = makeCodeRepo(t, "shim", { "ARCHITECTURE.md": "# Arch\n" });
  const factory = createFactory({ stateDir });
  factory.setContract({ task: "T-SHIM", workspace: repo, gate: "true", artifact: "src/index.ts", scope: ["src"] });

  const shimPath = join(process.cwd(), "plugin/bin/git-shim.mjs");
  const env = {
    ...process.env,
    FACTORY_STATE_DIR: stateDir,
    PASEO_FACTORY_SEAT: "agent",
    PASEO_FACTORY_TASK: "T-SHIM",
  };

  writeFileSync(join(repo, "ARCHITECTURE.md"), "# Modified\n");
  const rArchAll = spawnSync(process.execPath, [shimPath, "commit", "-a", "-m", "arch"], {
    cwd: repo,
    env,
    encoding: "utf8",
  });
  assert.equal(rArchAll.status, 126);
  assert.match(rArchAll.stderr, /memory-write-fenced/);
  gitOut(repo, ["checkout", "-q", "--", "ARCHITECTURE.md"]);

  mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
  writeFileSync(join(repo, REPO_MANIFEST_PATH), "{}\n");
  gitOut(repo, ["add", REPO_MANIFEST_PATH]);
  const rManifest = spawnSync(process.execPath, [shimPath, "commit", "-m", "manifest"], {
    cwd: join(repo, "src"),
    env,
    encoding: "utf8",
  });
  assert.equal(rManifest.status, 126);
  assert.match(rManifest.stderr, /memory-write-fenced/);
});

test("Challenger: cancelForProject during active run rolls back partial edits and recommendedSkillPacks non-overwrite of explicit []", async (t) => {
  const { home, stateDir, repo, slug, baseSha } = makeCodeRepo(t, "cancel-and-empty-packs");
  const factory = createFactory({ stateDir });
  setProjectSkillPacks(stateDir, slug, []);

  let stopCalled = 0;
  let archiveCalled = 0;
  let turnStartedResolve!: () => void;
  const turnStarted = new Promise<void>((r) => {
    turnStartedResolve = r;
  });

  const cancelRunner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    daemon: () => ({
      agents: {
        list: async () => ({ entries: [] }),
        create: async (req) => {
          assert.equal(req.cwd, repo);
          return { id: "w-cancel" };
        },
        ref: () => ({
          send: async () => {},
          archive: async () => {
            archiveCalled += 1;
            return {};
          },
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => {
      stopCalled += 1;
      return { ok: true };
    },
    awaitTurnCompletion: async () => {
      writeFileSync(join(repo, "AGENTS.md"), "# Partial before cancel\n");
      mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
      writeFileSync(join(repo, REPO_MANIFEST_PATH), "{partial");
      turnStartedResolve();
      return await new Promise(() => {});
    },
  });

  const started = await cancelRunner.run({ projectRoot: repo, awaitCompletion: false });
  assert.equal(started.ok, true);
  await turnStarted;
  await cancelRunner.cancelForProject(slug);
  assert.equal(gitOut(repo, ["rev-parse", "HEAD"]), baseSha);
  assert.equal(gitOut(repo, ["status", "--porcelain"]), "");
  assert.equal(existsSync(join(repo, "AGENTS.md")), false);
  assert.equal(existsSync(join(repo, ".paseo-factory")), false);
  assert.equal(gitOut(repo, ["branch", "--list", `${DOCS_ALIGNMENT_BRANCH_PREFIX}*`]), "");
  assert.equal(readDocsAlignmentState(stateDir, slug)?.lastRun?.errorCode, "cancelled");
  assert.ok(stopCalled >= 1 && archiveCalled >= 1);

  // Explicit skillPacks: [] must remain [] after alignment succeeds with recommendedSkillPacks
  const okRunner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    daemon: () => ({
      agents: {
        list: async () => ({ entries: [] }),
        create: async (req) => {
          assert.equal(req.cwd, repo);
          return { id: "w-ok" };
        },
        ref: () => ({ send: async () => {}, archive: async () => ({}) }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
    awaitTurnCompletion: async () => {
      writeFileSync(join(repo, "AGENTS.md"), "# Rules\n");
      writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
      writeFileSync(join(repo, "ARCHITECTURE.md"), "# Arch\n");
      mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
      writeFileSync(
        join(repo, REPO_MANIFEST_PATH),
        JSON.stringify({
          schemaVersion: 1,
          docsProfile: REPO_DOCS_PROFILE,
          mode: "aligned",
          docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md", architecture: "ARCHITECTURE.md" },
          verification: {},
          defaults: { recommendedSkillPacks: ["expo"] },
        }),
      );
      return { outcome: "completed" };
    },
  });
  const okRes = await okRunner.run({ projectRoot: repo, awaitCompletion: true });
  assert.equal(okRes.ok, true);
  assert.deepEqual(readProjectSettings(stateDir, slug).skillPacks, []);
});

test("Challenger: modifying a pre-existing ignored install artifact (package-lock.json) trips scope-violation", async (t) => {
  const { home, stateDir, repo } = makeCodeRepo(t, "mutated-lockfile");
  const originalLock = '{"lockfileVersion":3}\n';
  writeFileSync(join(repo, "package-lock.json"), originalLock);
  const factory = createFactory({ stateDir });

  const runner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    daemon: () => ({
      agents: {
        list: async () => ({ entries: [] }),
        create: async () => ({ id: "w-lock" }),
        ref: () => ({ send: async () => {}, archive: async () => ({}) }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
    awaitTurnCompletion: async () => {
      writeFileSync(join(repo, "AGENTS.md"), "# Rules\n");
      writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
      writeFileSync(join(repo, "ARCHITECTURE.md"), "# Arch\n");
      mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
      writeFileSync(
        join(repo, REPO_MANIFEST_PATH),
        JSON.stringify({
          schemaVersion: 1,
          docsProfile: REPO_DOCS_PROFILE,
          mode: "aligned",
          docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md", architecture: "ARCHITECTURE.md" },
          verification: {},
          defaults: {},
        }),
      );
      writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3,"tampered":true}\n');
      return { outcome: "completed" };
    },
  });

  const res = await runner.run({ projectRoot: repo, awaitCompletion: true });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "gate-failed");
    assert.ok(res.gateFailures?.some((e) => e.includes("scope-violation") && e.includes("package-lock.json")));
  }
  assert.equal(readFileSync(join(repo, "package-lock.json"), "utf8"), originalLock);
  assert.equal(existsSync(join(repo, "AGENTS.md")), false);
  assert.equal(existsSync(join(repo, ".paseo-factory")), false);
});

// ---- Regression tests for real bugs uncovered in Gate 2 challenger probes ----

test("BUG REGRESSION 1: choke onPermissionAsked for docs-alignment must deny git commit", async (t) => {
  const dir = makeTempDir("da-bug-choke-commit-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const slug = "proj-111111";
  const wtDir = docsAlignmentWorktreePath(stateDir, slug, "run-1");
  mkdirSync(wtDir, { recursive: true });

  const choke = createChoke({ factory: createFactory({ stateDir }), homeDir: dir });
  let decision: { behavior: string; message?: string } | undefined;
  await choke.onPermissionAsked(
    {
      agent: {
        id: "da-worker",
        cwd: wtDir,
        labels: { factoryInternal: "docs-alignment", project: slug, runId: "run-1" },
      },
      request: {
        id: "req-commit",
        name: "shell",
        kind: "tool",
        detail: { type: "shell", command: "git commit -m 'sneaky'" },
      } as never,
    },
    {
      agents: {
        ref: () => ({
          respondToPermission: async ({ response }) => {
            decision = response as { behavior: string; message?: string };
          },
        }),
      },
    },
  );
  assert.equal(decision?.behavior, "deny", `expected git commit to be denied, got: ${JSON.stringify(decision)}`);
});

test("BUG REGRESSION 2A: choke onPermissionAsked for docs-alignment must allow reading repo files via read tool (input.path)", async (t) => {
  const dir = makeTempDir("da-bug-choke-read-repo-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const slug = "proj-222222";
  const wtDir = docsAlignmentWorktreePath(stateDir, slug, "run-1");
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(join(wtDir, "package.json"), '{"name":"app"}\n');

  const choke = createChoke({ factory: createFactory({ stateDir }), homeDir: dir });
  let decision: { behavior: string; message?: string } | undefined;
  await choke.onPermissionAsked(
    {
      agent: {
        id: "da-worker",
        cwd: wtDir,
        labels: { factoryInternal: "docs-alignment", project: slug, runId: "run-1" },
      },
      request: {
        id: "req-read-pkg",
        name: "read",
        kind: "tool",
        input: { path: "package.json" },
        detail: { type: "read", filePath: "package.json" },
      } as never,
    },
    {
      agents: {
        ref: () => ({
          respondToPermission: async ({ response }) => {
            decision = response as { behavior: string; message?: string };
          },
        }),
      },
    },
  );
  assert.equal(decision?.behavior, "allow", `expected read of package.json to be allowed, got: ${JSON.stringify(decision)}`);
});

test("BUG REGRESSION 2B: choke onPermissionAsked for docs-alignment must deny reads of protected stateDir", async (t) => {
  const dir = makeTempDir("da-bug-choke-read-state-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const slug = "proj-222222";
  const wtDir = docsAlignmentWorktreePath(stateDir, slug, "run-1");
  mkdirSync(wtDir, { recursive: true });

  const choke = createChoke({ factory: createFactory({ stateDir }), homeDir: dir });
  const ask = async (request: Record<string, unknown>) => {
    let decision: { behavior: string; message?: string } | undefined;
    await choke.onPermissionAsked(
      {
        agent: {
          id: "da-worker",
          cwd: wtDir,
          labels: { factoryInternal: "docs-alignment", project: slug, runId: "run-1" },
        },
        request: { id: "req-read", ...request } as never,
      },
      {
        agents: {
          ref: () => ({
            respondToPermission: async ({ response }) => {
              decision = response as { behavior: string; message?: string };
            },
          }),
        },
      },
    );
    return decision!;
  };

  const ledgerShellRead = await ask({
    name: "shell",
    kind: "tool",
    detail: { type: "shell", command: `cat ${join(stateDir, "ledger.jsonl")}` },
  });
  assert.equal(
    ledgerShellRead.behavior,
    "deny",
    `expected shell read of protected stateDir/ledger.jsonl to be denied, got: ${JSON.stringify(ledgerShellRead)}`,
  );

  const ledgerToolRead = await ask({
    name: "read",
    kind: "tool",
    input: { file_path: join(stateDir, "ledger.jsonl") },
    detail: { type: "read", filePath: join(stateDir, "ledger.jsonl") },
  });
  assert.equal(
    ledgerToolRead.behavior,
    "deny",
    `expected read tool on protected stateDir/ledger.jsonl to be denied, got: ${JSON.stringify(ledgerToolRead)}`,
  );
});

test("BUG REGRESSION 3: Gate Check 1 must catch committed renames (git mv README.md ARCHITECTURE.md) via --no-renames", (t) => {
  const { repo, baseSha } = makeCodeRepo(t, "committed-rename", {
    "README.md": Array.from({ length: 20 }, (_, i) => `Domain rule line ${i + 1}: important project invariant.`).join("\n") + "\n",
  });

  gitOut(repo, ["mv", "README.md", "ARCHITECTURE.md"]);
  writeFileSync(join(repo, "AGENTS.md"), "# Rules\n- Run `npm test`.\n");
  writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
  mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
  writeFileSync(
    join(repo, REPO_MANIFEST_PATH),
    JSON.stringify({
      schemaVersion: 1,
      docsProfile: REPO_DOCS_PROFILE,
      mode: "aligned",
      docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md", architecture: "ARCHITECTURE.md" },
      verification: {},
      defaults: {},
    }),
  );
  gitCommitChanges(repo, "worker committed rename");

  const gate = runMechanicalDocsGate({ worktreePath: repo, baseSha, hadContextMdAtBase: false });
  assert.equal(
    gate.ok,
    false,
    `expected committed git mv README.md -> ARCHITECTURE.md to fail scope lock, got changedFiles=${JSON.stringify(gate.changedFiles)}`,
  );
  assert.ok(gate.errors.some((e) => /scope-violation/i.test(e) && e.includes("README.md")));
});

test("BUG REGRESSION 4: concurrent same-tick runner.run() calls on the same project must enforce single-flight (docs-alignment-busy)", async (t) => {
  const { home, stateDir, repo, slug } = makeCodeRepo(t, "concurrent-run");
  const factory = createFactory({ stateDir });

  let creates = 0;
  let releaseTurn!: () => void;
  const barrier = new Promise<void>((r) => {
    releaseTurn = r;
  });

  const runner = createDocsAlignmentRunner({
    stateDir,
    home,
    factory,
    daemon: () => ({
      agents: {
        list: async () => ({ entries: [] }),
        create: async () => {
          creates += 1;
          return { id: `worker-${creates}` };
        },
        ref: () => ({ send: async () => {}, archive: async () => ({}) }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [] }),
      },
    }),
    stopAgent: async () => ({ ok: true }),
    awaitTurnCompletion: async () => {
      await barrier;
      return { outcome: "cancelled" };
    },
  });

  const [r1, r2] = await Promise.all([
    runner.run({ projectRoot: repo, awaitCompletion: false }),
    runner.run({ projectRoot: repo, awaitCompletion: false }),
  ]);

  releaseTurn();
  await runner.cancelForProject(slug);

  const okCount = [r1, r2].filter((r) => r.ok).length;
  const busyCount = [r1, r2].filter((r) => !r.ok && r.code === "docs-alignment-busy").length;
  assert.equal(okCount, 1, `expected exactly 1 run to start, got okCount=${okCount} (creates=${creates})`);
  assert.equal(busyCount, 1, `expected second concurrent call to return docs-alignment-busy`);
  assert.equal(creates, 1);
});
