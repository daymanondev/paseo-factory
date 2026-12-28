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

test("an opted-in verification report reuses a completed checkpoint and still records evidence on the new SHA", async (t) => {
  const { context, factory, dir } = setup(t);
  const { path } = await prepareIntegration(context, factory);
  const marker = join(dir, "builds");
  const gate = `# factory:reuse-verification-docs\necho run >> "${marker}" && test -s app`;
  async function run(task: string, cmd = gate) {
    const sha = git(path, "rev-parse", "HEAD");
    factory.setContract({ task, workspace: path, gate: cmd, gateTier: "checkpoint" });
    const result = await factory.claim({ task, sha, mechanical: "lead_verify" });
    assert.equal(result.verdict, "green");
    assert.equal(result.gate.sha, sha);
    await factory.accept({ task, attempt: 1 });
    return result.gate;
  }
  const first = await run("BUILD");
  mkdirSync(join(path, "docs/verification"), { recursive: true });
  const report = join(path, "docs/verification/result.md");
  writeFileSync(report, "results");
  gitCommitChanges(path, "verification evidence");
  const next = await run("REPORT");
  assert.equal(readFileSync(marker, "utf8"), "run\n");
  assert.match(next.note, /reused/i);
  assert.ok(next.note.includes(first.sha!));
  assert.equal(requireCheckpoint(factory, integrationTarget(context)!).task, "REPORT");
  writeFileSync(report, "more results");
  writeFileSync(join(path, "pnpm-lock.yaml"), "changed");
  gitCommitChanges(path, "dependencies");
  await run("DEPS");
  writeFileSync(report, "new results");
  gitCommitChanges(path, "report");
  await run("POLICY", gate + " && test -s docs/verification/result.md");
  assert.equal(readFileSync(marker, "utf8"), "run\nrun\nrun\n");
});

test("Lead checkpoints the merged integration SHA through the queue without a Peer, push or duplicate run", async (t) => {
  const { root, dir, context } = setup(t);
  const { createFactoryRegistry } = await import("../plugin/server/projects.ts");
  const { createGateQueue } = await import("../plugin/server/gate-queue.ts");
  const { ensureProjectRegistered, resolveProject } = await import("../plugin/server/core/project.ts");
  const { setProjectReleaseSettings } = await import("../plugin/server/core/project-settings.ts");
  const { createGateQueueSettler, handleSpoolRequest, parseSpoolRequest } = await import("../plugin/server/spool.ts");
  const stateDir = join(context.stateDir, "direct");
  const registry = createFactoryRegistry({ stateDir });
  const project = resolveProject(root);
  assert(project.ok);
  ensureProjectRegistered(stateDir, project);
  const factory = registry.factoryForProject(project.slug);
  const remote = join(dir, "origin");
  git(root, "clone", root, remote);
  git(remote, "config", "user.name", "Factory Test");
  git(remote, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", remote);
  const target = await prepareIntegration({ ...context, stateDir }, factory);
  writeFileSync(join(target.path, "app"), "landed");
  const sha = gitCommitChanges(target.path, "product");
  factory.setContract({
    task: "PRODUCT",
    workspace: target.path,
    gate: "test -s app && test ! -e owner",
    gateTier: "checkpoint",
  });
  await factory.claim({ task: "PRODUCT", sha, mechanical: "lead_verify" });
  await factory.accept({ task: "PRODUCT", attempt: 1 });
  const messages: string[] = [];
  const gateQueue = createGateQueue({
    stateDir,
    factory: registry.root,
    registry,
    onSettled: createGateQueueSettler({
      rootFactory: registry.root,
      registry,
      peerMail: async (msg) => {
        messages.push(msg.text);
      },
    }),
  });
  t.after(() => gateQueue.stop());
  const send = async (pin: string, seat = "lead") => {
    const req = parseSpoolRequest({
      id: "check",
      kind: "release",
      action: "checkpoint",
      sha: pin,
      seat,
      projectSlug: context.slug,
      workspace: root,
    });
    assert(req);
    return handleSpoolRequest(registry.root, req, { gateQueue }, registry);
  };
  setProjectReleaseSettings(stateDir, project.slug, { mode: "on-request", branch: "uat" });
  assert.equal((await send(sha)).ok, false);
  const payload = { id: "bad", kind: "release", action: "checkpoint", sha, seat: "lead", projectSlug: context.slug };
  for (const invalid of [{ version: "1.2.3" }, { gate: "true" }, { sha: "bad" }, { action: "other" }])
    assert.equal(parseSpoolRequest({ ...payload, ...invalid }), undefined);
  setProjectReleaseSettings(stateDir, project.slug, { mode: "auto", branch: "uat" });
  for (const seat of ["agent", "supervisor"]) assert.equal((await send(sha, seat)).ok, false);
  const ready = await send(sha);
  assert(ready.ok && /already green/i.test(ready.summary), JSON.stringify(ready));
  writeFileSync(join(remote, "upstream"), "change");
  const upstream = gitCommitChanges(remote, "upstream");
  assert.equal((await send(sha)).ok, false);
  const next = git(target.path, "rev-parse", "HEAD");
  assert.notEqual(next, sha);
  gateQueue.pause();
  const queued = await send(next);
  assert(queued.ok && /queued/i.test(queued.summary), JSON.stringify(queued));
  assert.equal((await send(next)).ok, false);
  assert.equal(gateQueue.snapshot().queued.length, 1);
  gateQueue.resume();
  for (let i = 0; i < 150 && !messages.length; i++) await new Promise((r) => setTimeout(r, 30));
  assert.match(messages.join(" "), /green.*lead_release/i);
  const proof = requireCheckpoint(factory, integrationTarget({ ...context, stateDir })!);
  assert.equal(factory.worktreeFor(proof.task), undefined);
  assert(factory.ledger.events.some((e) => e.event === "attempt_accepted" && e.task === proof.task));
  assert.equal(factory.ledger.events.filter((e) => e.event === "gate_started").length, 2);
  assert.equal(git(remote, "rev-parse", "HEAD"), upstream);
  assert(!existsSync(join(root, "upstream")));
  assert.equal(git(root, "tag", "--list"), "");

  // Once the tested revision reaches the remote, another author can advance
  // the branch without creating a merge. The new tip still needs its own Gate.
  git(remote, "fetch", root, next);
  git(remote, "merge", "--ff-only", next);
  writeFileSync(join(remote, "app"), "newly published");
  const advanced = gitCommitChanges(remote, "fast-forward");
  assert.equal((await send(next)).ok, false);
  assert.equal(git(target.path, "rev-parse", "HEAD"), advanced);
  const fresh = await send(advanced);
  assert(fresh.ok && /queued/i.test(fresh.summary), JSON.stringify(fresh));
  for (let i = 0; i < 150 && messages.length < 2; i++) await new Promise((r) => setTimeout(r, 30));
  assert.match(messages[1]!, /green.*lead_release/i);
  writeFileSync(join(remote, "app"), "");
  const failing = gitCommitChanges(remote, "failing upstream");
  assert.equal((await send(advanced)).ok, false);
  assert((await send(failing)).ok);
  for (let i = 0; i < 150 && messages.length < 3; i++) await new Promise((r) => setTimeout(r, 30));
  assert.match(messages[2]!, /RED/);
  assert.throws(() => requireCheckpoint(factory, integrationTarget({ ...context, stateDir })!), /green checkpoint/);
  assert.equal(factory.ledger.events.filter((e) => e.event === "attempt_accepted").length, 3);
  writeFileSync(join(target.path, "app"), "private change");
  const privateHead = gitCommitChanges(target.path, "private");
  assert.equal((await send(privateHead)).ok, false);
  assert.equal(git(remote, "rev-parse", "HEAD"), failing);
});

test("report reuse fails closed on environment drift, removed evidence, unaccepted work and missing opt-in", async (t) => {
  const { factory, context, dir } = setup(t);
  const { path } = await prepareIntegration(context, factory);
  const count = join(dir, "counter");
  const gate = `# factory:reuse-verification-docs\necho build >> "${count}"`;
  mkdirSync(join(path, "docs/verification"), { recursive: true });
  const run = async (task: string, accept = true, cmd = gate) => {
    writeFileSync(join(path, "docs/verification/report.md"), task);
    const sha = gitCommitChanges(path, task);
    factory.setContract({ task, workspace: path, gateTier: "checkpoint", gate: cmd });
    const result = await factory.claim({ task, sha, mechanical: "lead_verify" });
    if (accept) await factory.accept({ task, attempt: 1 });
    return result.gate;
  };
  await run("A", false);
  await run("B");
  const key = "FACTORY_TEST_ENV_" + process.pid;
  try {
    process.env[key] = "changed";
    const evidence = await run("C");
    const { unlinkSync } = await import("node:fs");
    unlinkSync(evidence.outputPath!);
    await run("D");
    const plain = gate.split("\n")[1]!;
    await run("E", true, plain);
    await run("F", true, plain);
  } finally {
    delete process.env[key];
  }
  assert.equal(readFileSync(count, "utf8"), "build\n".repeat(6));
});
