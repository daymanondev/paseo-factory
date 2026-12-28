import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory, resolveProject } from "../plugin/server/core/index.ts";
import { disposeDir, gitCommitAll, gitCommitChanges, makeTempDir } from "./helpers.ts";
import { prepareIntegration, integrationTarget, requireCheckpoint } from "../plugin/server/core/integration.ts";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}
function setup(t: TestContext) {
  const dir = makeTempDir("factory-recover-");
  disposeDir(t, dir);
  const root = join(dir, "app");
  mkdirSync(root);
  writeFileSync(join(root, "app"), "base");
  const base = gitCommitAll(root);
  git(root, "branch", "-M", "uat");
  const p = resolveProject(root);
  assert(p.ok);
  const stateDir = join(dir, "state");
  const factory = createFactory({ stateDir, projectSlug: p.slug });
  const context = { stateDir, slug: p.slug, root: p.root };
  writeFileSync(join(root, "owner"), "preserve");
  return { dir, root: p.root, base, factory, context };
}

test("integration absorbs a chain without touching the owner's checkout or losing work", async (t) => {
  const { dir, root, base, factory, context } = setup(t);
  let sha = base;
  const tasks = ["FIRST", "SECOND"];
  for (const task of tasks) factory.setContract({ task, workspace: root, gate: "true" });
  for (const task of tasks) {
    const worktree = join(dir, task);
    git(root, "worktree", "add", "-b", "factory/" + task, worktree, sha);
    factory.requestSpawn({ task, worktree, provider: "test", arity: 1 });
    writeFileSync(join(worktree, "app"), task);
    sha = gitCommitChanges(worktree, task);
    await factory.claim({ task, sha, mechanical: "lead_verify" });
  }
  for (const task of tasks) assert.equal((await factory.accept({ task, attempt: 1 })).landing, "pending-conflict");
  const prepared = await prepareIntegration(context, factory);
  assert.equal(prepared.head, sha);
  assert.equal(integrationTarget(context)?.path, prepared.path);
  for (const task of tasks) {
    assert.equal((await factory.accept({ task, attempt: 1 })).landing, "landed");
    assert(!existsSync(join(dir, task)));
  }
  assert.equal(factory.setContract({ task: "THIRD", workspace: root, gate: "true" }).base, sha);
  assert.equal(git(root, "rev-parse", "HEAD"), base);
  assert.equal(readFileSync(join(root, "owner"), "utf8"), "preserve");
  assert.throws(() => requireCheckpoint(factory, prepared), /checkpoint/i);
});

test("a remote conflict remains isolated and recovery needs proof of the resolved commit", async (t) => {
  const { dir, root, base, factory, context } = setup(t);
  git(root, "clone", "-b", "uat", root, join(dir, "remote"));
  const remote = join(dir, "remote");
  git(root, "remote", "add", "origin", remote);
  const task = "FIX";
  const worktree = join(dir, task);
  factory.setContract({ task, workspace: root, gate: "true", gateTier: "checkpoint" });
  git(root, "worktree", "add", "-b", "factory/" + task, worktree, base);
  factory.requestSpawn({ task, worktree, provider: "test", arity: 1 });
  writeFileSync(join(worktree, "app"), "ours");
  const sha = gitCommitChanges(worktree, task);
  await factory.claim({ task, sha, mechanical: "lead_verify" });
  await factory.accept({ task, attempt: 1 });
  writeFileSync(join(remote, "app"), "theirs");
  gitCommitAll(remote);
  const { recoverIntegration } = await import("../plugin/server/integration.ts");
  await assert.rejects(recoverIntegration(factory, context, {}), /Merge stopped/);
  const path = integrationTarget(context)!.path;
  assert.match(git(path, "status", "--porcelain"), /UU app/);
  writeFileSync(join(path, "app"), "resolved");
  const merged = gitCommitChanges(path, "resolve both");
  await assert.rejects(recoverIntegration(factory, context, {}), /checkpoint/);
  assert(existsSync(worktree));
  factory.setContract({ task: "VERIFY", workspace: path, gate: "test -s app", gateTier: "checkpoint" });
  await factory.claim({ task: "VERIFY", sha: merged, mechanical: "lead_verify" });
  const result = await recoverIntegration(factory, context, {});
  assert.match(result, /FIX/);
  assert(!existsSync(worktree));
  assert.equal(git(root, "rev-parse", "HEAD"), base);
  assert.equal(readFileSync(join(root, "owner"), "utf8"), "preserve");
  assert.equal(integrationTarget(context)?.head, merged);
});

test("Owner recovery runs the exact checkpoint through the real queue, refuses agents and a stale SHA", async (t) => {
  const { root, context } = setup(t);
  const { createFactoryRegistry } = await import("../plugin/server/projects.ts");
  const { createGateQueue } = await import("../plugin/server/gate-queue.ts");
  const { ensureProjectRegistered, resolveProject } = await import("../plugin/server/core/project.ts");
  const { handleSpoolRequest, parseSpoolRequest } = await import("../plugin/server/spool.ts");
  const stateDir = join(context.stateDir, "spool-test");
  const registry = createFactoryRegistry({ stateDir });
  const project = resolveProject(root);
  assert(project.ok);
  ensureProjectRegistered(stateDir, project);
  const gateQueue = createGateQueue({ stateDir, factory: registry.root, registry });
  t.after(() => gateQueue.stop());
  const send = (action: string, fields = {}) => {
    const request = parseSpoolRequest({
      kind: "integration",
      action,
      projectSlug: context.slug,
      id: action,
      submitter: "owner",
      ...fields,
    });
    assert(request);
    return handleSpoolRequest(registry.root, request, { gateQueue }, registry);
  };
  assert.equal((await send("prepare", { seat: "agent" })).ok, false);
  const prepared = await send("prepare");
  assert(prepared.ok, JSON.stringify(prepared));
  const head = git(root, "rev-parse", "HEAD");
  assert.equal((await send("verify", { sha: "1".repeat(40), gate: "true" })).ok, false);
  const queued = await send("verify", { sha: head, gate: "test -f app && test ! -f owner" });
  assert(queued.ok, JSON.stringify(queued));
  for (let i = 0; i < 150 && (gateQueue.hasRunning() || gateQueue.hasQueued()); i++)
    await new Promise((r) => setTimeout(r, 30));
  const retry = await send("retry");
  assert(retry.ok, JSON.stringify(retry));
  assert.equal(registry.factoryForProject(context.slug).ledger.events.at(-1)?.event, "attempt_accepted");
});

test("a registered writable contract on a dirty checkout starts in isolation and follows the previous landing", async (t) => {
  const { root, context, base } = setup(t);
  const { createFactoryRegistry } = await import("../plugin/server/projects.ts");
  const { ensureProjectRegistered, resolveProject } = await import("../plugin/server/core/project.ts");
  const { handleSpoolRequest } = await import("../plugin/server/spool.ts");
  const { allocateTaskWorktree } = await import("../plugin/server/core/mcp/worktrees.ts");
  const stateDir = join(context.stateDir, "active");
  const registry = createFactoryRegistry({ stateDir });
  const project = resolveProject(root);
  assert(project.ok);
  ensureProjectRegistered(stateDir, project);
  const factory = registry.factoryForProject(project.slug);
  const contract = (task: string) =>
    handleSpoolRequest(
      registry.root,
      { kind: "contract", task, workspace: root, id: task, gate: "true", submitter: "owner" },
      {},
      registry,
    );
  assert((await contract("A")).ok);
  const integration = integrationTarget({ ...context, stateDir });
  assert(integration);
  const wt = allocateTaskWorktree(stateDir, factory.contractFor("A")!, "A", factory.ledger.events);
  assert(wt.ok && wt.worktree);
  factory.requestSpawn({ task: "A", worktree: wt.worktree, provider: "test", arity: 1 });
  writeFileSync(join(wt.worktree, "app"), "updated");
  const sha = gitCommitChanges(wt.worktree, "A");
  await factory.claim({ task: "A", sha, mechanical: "lead_verify" });
  assert.equal((await factory.accept({ task: "A", attempt: 1 })).landing, "landed");
  assert((await contract("B")).ok);
  assert.equal(factory.contractFor("B")?.base, sha);
  assert.equal(git(root, "rev-parse", "HEAD"), base);
  assert.equal(git(integration.path, "rev-parse", "HEAD"), sha);
});

test("an unverified integration, a newer remote and a later edit all fail closed before publishing", async (t) => {
  const { root, dir, context, factory } = setup(t);
  const { setProjectReleaseSettings } = await import("../plugin/server/core/project-settings.ts");
  const { releaseProject } = await import("../plugin/server/release.ts");
  setProjectReleaseSettings(context.stateDir, context.slug, { mode: "auto", branch: "uat" });
  const remote = join(dir, "remote");
  git(root, "clone", "-b", "uat", root, remote);
  git(root, "remote", "add", "origin", remote);
  const target = await prepareIntegration(context, factory);
  const release = () =>
    releaseProject({
      factory,
      projectSlug: context.slug,
      projectRoot: root,
      stateDir: context.stateDir,
      version: "1.2.3",
      runner: async () => {
        throw new Error("must stop before publish");
      },
    });
  const missing = await release();
  assert(!missing.ok && missing.code === "integration-not-ready");
  factory.setContract({ task: "VERIFY", workspace: target.path, gate: "test -s app", gateTier: "checkpoint" });
  await factory.claim({ task: "VERIFY", sha: target.head, mechanical: "lead_verify" });
  await factory.accept({ task: "VERIFY", attempt: 1 });
  assert.equal(requireCheckpoint(factory, target).task, "VERIFY");
  writeFileSync(join(remote, "remote"), "change");
  gitCommitAll(remote);
  const moved = await release();
  assert(!moved.ok && moved.code === "integration-not-ready");
  const next = await prepareIntegration(context, factory);
  assert.notEqual(next.head, target.head);
  assert.throws(() => requireCheckpoint(factory, next), /checkpoint/);
  writeFileSync(join(next.path, "app"), "manual changes");
  await assert.rejects(prepareIntegration(context, factory), /Resolve and commit/);
  assert.equal(git(root, "tag", "--list"), "");
});

test("a local bare origin receives exactly the verified integration revision and the Owner branch stays put", async (t) => {
  const { root, dir, context, factory, base } = setup(t);
  const { setProjectReleaseSettings } = await import("../plugin/server/core/project-settings.ts");
  const { releaseProject } = await import("../plugin/server/release.ts");
  const { builtinVaultRunner } = await import("../plugin/server/core/vault-transport.ts");
  setProjectReleaseSettings(context.stateDir, context.slug, { mode: "auto", branch: "uat" });
  const remote = join(dir, "remote.git");
  git(root, "clone", "--bare", root, remote);
  git(root, "remote", "add", "origin", remote);
  const target = await prepareIntegration(context, factory);
  writeFileSync(join(target.path, "app"), "release");
  const head = gitCommitChanges(target.path, "release");
  factory.setContract({ task: "VERIFY", workspace: target.path, gate: "test -s app", gateTier: "checkpoint" });
  await factory.claim({ task: "VERIFY", sha: head, mechanical: "lead_verify" });
  await factory.accept({ task: "VERIFY", attempt: 1 });
  const released = await releaseProject({
    factory,
    projectSlug: context.slug,
    projectRoot: root,
    stateDir: context.stateDir,
    version: "1.2.3",
    runner: async (call) => (call.command === "gh" ? Buffer.from("{}") : builtinVaultRunner(call)),
  });
  assert(released.ok, JSON.stringify(released));
  assert.equal(git(remote, "rev-parse", "refs/heads/uat"), head);
  assert.equal(git(remote, "rev-parse", "v1.2.3^{}"), head);
  assert.equal(git(root, "rev-parse", "HEAD"), base);
  assert.deepEqual(git(root, "ls-files", "--others"), "owner");
});

test("a task that changes after Gate approval cannot be removed or integrated", async (t) => {
  const { root, dir, context, factory, base } = setup(t);
  const worktree = join(dir, "edited");
  git(root, "worktree", "add", "-b", "factory/EDIT", worktree, base);
  factory.setContract({ task: "EDIT", workspace: root, gate: "true" });
  factory.requestSpawn({ task: "EDIT", worktree, provider: "test", arity: 1 });
  writeFileSync(join(worktree, "app"), "approved");
  const sha = gitCommitChanges(worktree, "approved");
  await factory.claim({ task: "EDIT", sha, mechanical: "lead_verify" });
  await factory.accept({ task: "EDIT", attempt: 1 });
  writeFileSync(join(worktree, "app"), "new unreviewed file");
  await assert.rejects(prepareIntegration(context, factory), /Resolve and commit/);
  gitCommitChanges(worktree, "unreviewed late commit");
  await assert.rejects(prepareIntegration(context, factory), /moved/);
  assert.equal(readFileSync(join(worktree, "app"), "utf8"), "new unreviewed file");
  assert.equal(integrationTarget(context), undefined);
});
