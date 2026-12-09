import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildContractHandoffDigest,
  cascadeUpstreamFailure,
  detectDispatchCycle,
  FactoryError,
  isExcludedSecretPath,
  linkedListFiles,
  linkedReadFile,
  normalizeContractPaths,
  queueOrReadyProductDispatch,
  readDispatchDeps,
  settleProductDispatches,
  withProductIngressLock,
  writeDispatchDeps,
  writeProductRegistration,
  writeProjectRegistration,
} from "../src/index.ts";
import { ensureProjectRegistered, projectStateDir } from "../plugin/server/core/project.ts";
import { readLeadMailbox } from "../plugin/server/core/mailbox.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { withSortedProjectIngressLocks } from "../plugin/server/product-handoff.ts";
import { createProductService } from "../plugin/server/product-service.ts";
import { factoryRegistryFor } from "../plugin/server/projects.ts";
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { disposeDir, factoryErrorCode, gitCommitAll, makeTempDir } from "./helpers.ts";

function initEmptyGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Factory Test"], { cwd: dir });
}

function makeAgent(overrides: Partial<SurfaceAgentSnapshot>): SurfaceAgentSnapshot {
  return {
    id: overrides.id ?? "agent-1",
    provider: overrides.provider ?? "pi",
    model: overrides.model ?? "zcode/glm-5.3",
    cwd: overrides.cwd ?? "/tmp",
    status: overrides.status ?? "idle",
    archivedAt: overrides.archivedAt ?? null,
    requiresAttention: overrides.requiresAttention ?? false,
    attentionReason: overrides.attentionReason ?? null,
    labels: overrides.labels ?? {},
    updatedAt: overrides.updatedAt ?? "2026-01-01T00:00:00.000Z",
    lastUserMessageAt: overrides.lastUserMessageAt ?? "2026-01-01T00:00:00.000Z",
    parentAgentId: overrides.parentAgentId ?? null,
    title: overrides.title ?? "Agent",
    lastError: overrides.lastError ?? null,
  };
}

function setupTwoMemberProduct(
  t: TestContext,
  files: Record<string, string | Buffer>,
  contractPaths: string[] = ["docs"],
) {
  const dir = makeTempDir("challenger-sec-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const outsideDir = join(dir, "outside");
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "ext.txt"), "EXT_SECRET\n");

  const beRoot = join(dir, "be");
  const webRoot = join(dir, "web");
  mkdirSync(beRoot, { recursive: true });
  mkdirSync(webRoot, { recursive: true });

  for (const [rel, content] of Object.entries(files)) {
    const full = join(beRoot, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  const beHead = gitCommitAll(beRoot, "init be");
  writeFileSync(join(webRoot, "README.md"), "# web\n");
  gitCommitAll(webRoot, "init web");

  writeProjectRegistration(stateDir, "be", { root: beRoot, name: "be", productSlug: "p" });
  writeProjectRegistration(stateDir, "web", { root: webRoot, name: "web", productSlug: "p" });
  writeProductRegistration(stateDir, {
    schemaVersion: 1,
    slug: "p",
    name: "P",
    primaryProject: "be",
    members: [
      { slug: "be", role: "backend", dependsOn: [], contractPaths, contractPolicy: "read-only" },
      { slug: "web", role: "web", dependsOn: ["be"], contractPaths: [], contractPolicy: "read-only" },
    ],
    topologyRevision: 1,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  });

  return { dir, stateDir, outsideDir, beRoot, webRoot, beHead };
}

test("contract security: .env* secret variants (.env_prod, .env-local, .envrc) are excluded at validation, listing, and read", (t) => {
  const { stateDir } = setupTwoMemberProduct(
    t,
    {
      "docs/api.md": "export interface Api {}\n",
      "sub/.env": "A=1\n",
      "sub/.env.local": "B=2\n",
      "sub/.env_prod": "C=3\n",
      "sub/.env-local": "D=4\n",
      "sub/.envrc": "export SECRET=5\n",
    },
    ["**"],
  );

  for (const secretPath of ["sub/.env", "sub/.env.local", "sub/.env_prod", "sub/.env-local", "sub/.envrc"]) {
    assert.equal(isExcludedSecretPath(secretPath), true, `isExcludedSecretPath must exclude ${secretPath}`);
    assert.throws(
      () => normalizeContractPaths([secretPath]),
      factoryErrorCode("invalid-contract-paths"),
      `normalizeContractPaths must reject ${secretPath}`,
    );
  }
  assert.equal(isExcludedSecretPath("src/types/env.ts"), false);

  const listed = linkedListFiles({ stateDir, callerProjectSlug: "web", callerSeat: "agent", project: "be" });
  const paths = listed.files.map((f) => f.path);
  assert.deepEqual(paths, ["docs/api.md"]);

  for (const secretPath of ["sub/.env_prod", "sub/.env-local", "sub/.envrc"]) {
    assert.throws(
      () => linkedReadFile({ stateDir, callerProjectSlug: "web", callerSeat: "agent", project: "be", path: secretPath }),
      factoryErrorCode("secret-path-denied"),
      `linkedReadFile must refuse ${secretPath}`,
    );
  }
});

test("contract security: symlink escapes (committed 120000, disk file replacement, disk dir replacement, untracked) & clean HEAD bounds", (t) => {
  const { dir, stateDir, outsideDir, beRoot } = setupTwoMemberProduct(t, {
    ".env": "SECRET=1\n",
    "docs/ok.md": "ok\n",
    "docs/replaced.md": "head content\n",
    "docs/sub/nested.md": "nested head\n",
    "docs/bin5000.dat": Buffer.concat([Buffer.alloc(5000, 0x41), Buffer.from([0x00]), Buffer.alloc(32, 0x42)]),
  });
  // Add committed 120000 symlinks
  symlinkSync("/etc/passwd", join(beRoot, "docs", "link-etc.md"));
  symlinkSync(join(outsideDir, "ext.txt"), join(beRoot, "docs", "link-ext.md"));
  symlinkSync("../.env", join(beRoot, "docs", "link-env.md"));
  execFileSync("git", ["add", "-A"], { cwd: beRoot });
  execFileSync("git", ["commit", "-q", "-m", "symlinks"], { cwd: beRoot });

  // Disk symlink replacements and untracked symlink
  rmSync(join(beRoot, "docs", "replaced.md"));
  symlinkSync("/etc/passwd", join(beRoot, "docs", "replaced.md"));
  rmSync(join(beRoot, "docs", "sub"), { recursive: true, force: true });
  symlinkSync(outsideDir, join(beRoot, "docs", "sub"));
  writeFileSync(join(outsideDir, "nested.md"), "HIJACKED\n");
  symlinkSync("/etc/passwd", join(beRoot, "docs", "untracked-link.md"));

  const listed = linkedListFiles({ stateDir, callerProjectSlug: "web", callerSeat: "agent", project: "be" });
  assert.deepEqual(
    listed.files.map((f) => f.path),
    ["docs/bin5000.dat", "docs/ok.md", "docs/replaced.md", "docs/sub/nested.md"],
  );
  assert.deepEqual(listed.worktreeExcludedPaths, ["docs/replaced.md", "docs/sub/nested.md"]);

  for (const sym of ["docs/link-etc.md", "docs/link-ext.md", "docs/link-env.md", "docs/replaced.md", "docs/sub/nested.md"]) {
    assert.throws(
      () => linkedReadFile({ stateDir, callerProjectSlug: "web", callerSeat: "agent", project: "be", path: sym }),
      factoryErrorCode("symlink-refused"),
    );
  }
  assert.throws(
    () => linkedReadFile({ stateDir, callerProjectSlug: "web", callerSeat: "agent", project: "be", path: "docs/untracked-link.md" }),
    factoryErrorCode("uncommitted-contract-path"),
  );
  assert.throws(
    () => linkedReadFile({ stateDir, callerProjectSlug: "web", callerSeat: "agent", project: "be", path: "docs/bin5000.dat" }),
    factoryErrorCode("binary-file-refused"),
  );

  // Unborn repo fails closed
  const unbornRoot = join(dir, "unborn");
  initEmptyGitRepo(unbornRoot);
  writeProjectRegistration(stateDir, "unborn", { root: unbornRoot, name: "unborn", productSlug: "p" });
  writeProductRegistration(stateDir, {
    schemaVersion: 1,
    slug: "p",
    name: "P",
    primaryProject: "be",
    members: [
      { slug: "be", dependsOn: [], contractPaths: ["docs"], contractPolicy: "read-only" },
      { slug: "unborn", dependsOn: [], contractPaths: ["docs"], contractPolicy: "read-only" },
      { slug: "web", dependsOn: ["be"], contractPaths: [], contractPolicy: "read-only" },
    ],
    topologyRevision: 2,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  });
  assert.throws(
    () => linkedListFiles({ stateDir, callerProjectSlug: "web", callerSeat: "agent", project: "unborn" }),
    factoryErrorCode("no-landed-head"),
  );
});

test("waitFor DAG: replaying identical dispatchId after terminal blocked/canceled MUST fail closed and never enqueue Lead mail", async (t) => {
  const dir = makeTempDir("challenger-waitfor-replay-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const home = join(dir, "home");
  const beRoot = join(dir, "be");
  const webRoot = join(dir, "web");
  mkdirSync(beRoot, { recursive: true });
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(join(beRoot, "README.md"), "be\n");
  writeFileSync(join(webRoot, "README.md"), "web\n");
  gitCommitAll(beRoot, "init be");
  gitCommitAll(webRoot, "init web");

  const beReg = ensureProjectRegistered(stateDir, beRoot);
  const webReg = ensureProjectRegistered(stateDir, webRoot);
  assert.equal(beReg.ok && webReg.ok, true);
  if (!beReg.ok || !webReg.ok) return;

  const svc = createProductService({ stateDir, home });
  await svc.createProduct({
    slug: "prod-replay",
    name: "Prod Replay",
    primaryProject: beReg.slug,
    members: [
      { project: beReg.slug, role: "backend" },
      { project: webReg.slug, role: "web", dependsOn: [beReg.slug] },
    ],
  });

  const registry = factoryRegistryFor(stateDir);
  let sentToLead = 0;
  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async () => ({ entries: [] }),
      create: async () => ({ id: "lead-web" }) as never,
      ref: () => ({
        send: async () => {
          sentToLead += 1;
        },
        archive: async () => ({ archivedAt: new Date().toISOString() }),
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [] }),
      listModels: async () => ({ models: [] }),
    },
  };
  const mailbox = createLeadMailRuntime({
    stateDir,
    home,
    factory: registry.root,
    registry,
    daemon: () => daemon,
    productService: svc,
    retireLead: async () => ({ ok: true, agentId: "lead-web" }),
    ensureLead: async (input) => ({
      ok: true,
      agentId: "lead-web",
      created: false,
      projectRoot: input.projectRoot,
      slug: input.projectRoot === beRoot ? beReg.slug : webReg.slug,
    }),
  });

  const upReply = await mailbox.dispatchLead({
    id: "r1",
    kind: "lead_dispatch",
    project: beReg.slug,
    from: "supervisor",
    dispatchId: "dsp_up",
    message: "build backend",
    seat: "supervisor",
  });
  assert.equal(upReply.ok, true);

  const downReply = await mailbox.dispatchLead({
    id: "r2",
    kind: "lead_dispatch",
    project: webReg.slug,
    from: "supervisor",
    dispatchId: "dsp_down",
    waitFor: ["dsp_up"],
    message: "build web",
    seat: "supervisor",
  });
  assert.equal(downReply.ok, true);
  assert.equal(readLeadMailbox(join(projectStateDir(stateDir, webReg.slug), "mailbox.jsonl")).queued.length, 0);

  // Upstream blocks -> dsp_down becomes terminal "blocked" without any mailId
  await svc.onUpstreamBlocked("prod-replay", beReg.slug, "upstream needs_human");
  assert.equal(readDispatchDeps(stateDir, "prod-replay").dispatches["dsp_down"]?.status, "blocked");

  // Replaying identical dispatchId at core level MUST fail closed (not return outcome: "ready")
  assert.throws(
    () =>
      queueOrReadyProductDispatch(stateDir, "prod-replay", {
        dispatchId: "dsp_down",
        targetProject: webReg.slug,
        waitFor: ["dsp_up"],
        message: "build web",
      }),
    (err: unknown) => err instanceof FactoryError,
  );

  // Replaying via dispatchLead MUST return ok: false and MUST NOT enqueue Lead mail
  const replayReply = await mailbox.dispatchLead({
    id: "r3",
    kind: "lead_dispatch",
    project: webReg.slug,
    from: "supervisor",
    dispatchId: "dsp_down",
    waitFor: ["dsp_up"],
    message: "build web",
    seat: "supervisor",
  });
  assert.equal(replayReply.ok, false);
  assert.equal(readLeadMailbox(join(projectStateDir(stateDir, webReg.slug), "mailbox.jsonl")).queued.length, 0);
  assert.equal(sentToLead, 0);
});

test("waitFor DAG & concurrency: diamond partial-satisfaction failure, bounded pruning, lock serialization, and busy Extract & Absorb", async (t) => {
  const dir = makeTempDir("challenger-dag-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");

  // 1. Concurrent lock serialization & re-entrancy
  let active = 0;
  let maxActive = 0;
  await withProductIngressLock(stateDir, "p-lock", async () => {
    await withProductIngressLock(stateDir, "p-lock", async () => {
      await withSortedProjectIngressLocks(stateDir, ["c", "a", "b"], async () => {
        await withSortedProjectIngressLocks(stateDir, ["b", "a"], async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          active -= 1;
        });
      });
    });
  });
  await Promise.all(
    Array.from({ length: 12 }, () =>
      withProductIngressLock(stateDir, "p-lock", async () => {
        await withSortedProjectIngressLocks(stateDir, ["z", "a"], async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 2));
          active -= 1;
        });
      }),
    ),
  );
  assert.equal(maxActive, 1);

  // 2. Diamond DAG partial satisfaction: A -> [B, C] -> D; B succeeds, C blocks -> D fails closed to blocked
  queueOrReadyProductDispatch(stateDir, "diamond", { dispatchId: "A", targetProject: "a", message: "A" });
  queueOrReadyProductDispatch(stateDir, "diamond", { dispatchId: "B", targetProject: "b", message: "B", waitFor: ["A"] });
  queueOrReadyProductDispatch(stateDir, "diamond", { dispatchId: "C", targetProject: "c", message: "C", waitFor: ["A"] });
  queueOrReadyProductDispatch(stateDir, "diamond", { dispatchId: "D", targetProject: "d", message: "D", waitFor: ["B", "C"] });

  settleProductDispatches(stateDir, "diamond", {
    projectSlug: "a",
    dispatchId: "A",
    digest: buildContractHandoffDigest({ fromProject: "a", headSha: "1111111", summary: "A ok" }),
  });
  settleProductDispatches(stateDir, "diamond", {
    projectSlug: "b",
    dispatchId: "B",
    digest: buildContractHandoffDigest({ fromProject: "b", headSha: "2222222", summary: "B ok" }),
  });
  assert.equal(readDispatchDeps(stateDir, "diamond").dispatches["D"]?.status, "waiting");

  const failC = cascadeUpstreamFailure(stateDir, "diamond", {
    status: "blocked",
    projectSlug: "c",
    reason: "C failed",
  });
  assert.deepEqual(failC.affectedIds, ["C", "D"]);
  assert.equal(readDispatchDeps(stateDir, "diamond").dispatches["B"]?.status, "satisfied");
  assert.equal(readDispatchDeps(stateDir, "diamond").dispatches["D"]?.status, "blocked");

  assert.throws(() => detectDispatchCycle({}, "self", ["self"]), factoryErrorCode("dispatch-cycle"));

  // 3. Bounded pruning > 200 terminal entries keeps active & referenced terminal entries intact
  const dispatches: Record<string, any> = {};
  for (let i = 0; i < 210; i++) {
    const id = `term_${String(i).padStart(3, "0")}`;
    dispatches[id] = {
      dispatchId: id,
      targetProject: "a",
      message: `m${i}`,
      waitFor: [],
      status: i % 2 === 0 ? "satisfied" : "canceled",
      createdAt: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
    };
  }
  dispatches["active_wait"] = {
    dispatchId: "active_wait",
    targetProject: "b",
    message: "wait",
    waitFor: ["term_000"],
    status: "waiting",
    createdAt: "2025-12-01T00:00:00.000Z",
  };
  dispatches["active_disp"] = {
    dispatchId: "active_disp",
    targetProject: "a",
    message: "disp",
    waitFor: [],
    status: "dispatched",
    createdAt: "2025-12-01T00:00:00.000Z",
  };
  const pruned = writeDispatchDeps(stateDir, "prune", { schemaVersion: 1, dispatches });
  assert.ok(pruned.dispatches["active_wait"]);
  assert.ok(pruned.dispatches["active_disp"]);
  assert.ok(pruned.dispatches["term_000"]);

  // 4. Busy supervisor (starting/working/permission) leaves 0 mutations across product.json and project.json
  for (const status of ["starting", "working", "permission"] as const) {
    const subDir = join(dir, `busy-${status}`);
    const sDir = join(subDir, "state");
    const hDir = join(subDir, "home");
    const rA = join(subDir, "a");
    const rB = join(subDir, "b");
    mkdirSync(rA, { recursive: true });
    mkdirSync(rB, { recursive: true });
    writeFileSync(join(rA, "README.md"), "a\n");
    writeFileSync(join(rB, "README.md"), "b\n");
    gitCommitAll(rA, "a");
    gitCommitAll(rB, "b");
    const regA = ensureProjectRegistered(sDir, rA);
    const regB = ensureProjectRegistered(sDir, rB);
    assert.equal(regA.ok && regB.ok, true);
    if (!regA.ok || !regB.ok) return;
    writeProjectRegistration(sDir, regA.slug, { root: rA, supervisor: "sup-a" });
    writeProjectRegistration(sDir, regB.slug, { root: rB, supervisor: "sup-b" });
    const beforeA = readFileSync(join(projectStateDir(sDir, regA.slug), "project.json"), "utf8");
    const beforeB = readFileSync(join(projectStateDir(sDir, regB.slug), "project.json"), "utf8");

    const supB = makeAgent({
      id: "sup-b",
      cwd: rB,
      labels: { seat: "supervisor", project: regB.slug },
      ...(status === "permission"
        ? { status: "idle", requiresAttention: true, attentionReason: "permission" }
        : { status: status as SurfaceAgentSnapshot["status"] }),
    });
    const svc = createProductService({
      stateDir: sDir,
      home: hDir,
      daemon: {
        agents: {
          list: async () => ({
            entries: [
              { agent: makeAgent({ id: "sup-a", cwd: rA, labels: { seat: "supervisor", project: regA.slug } }) },
              { agent: supB },
            ],
          }),
          create: async () => ({ id: "x" }) as never,
          ref: () => ({
            send: async () => {},
            archive: async () => ({ archivedAt: new Date().toISOString() }),
            timeline: { refetch: async () => ({ entries: [] }) },
          }),
        },
        providers: { listAvailable: async () => ({ providers: [] }), listModels: async () => ({ models: [] }) },
      },
    });
    await assert.rejects(
      () => svc.createProduct({ name: "Busy", primaryProject: regA.slug, members: [{ project: regA.slug }, { project: regB.slug }] }),
      (err: Error & { code?: string }) => err.code === "supervisor-busy",
    );
    assert.equal(existsSync(join(sDir, "products", "busy")), false);
    assert.equal(readFileSync(join(projectStateDir(sDir, regA.slug), "project.json"), "utf8"), beforeA);
    assert.equal(readFileSync(join(projectStateDir(sDir, regB.slug), "project.json"), "utf8"), beforeB);
  }
});
