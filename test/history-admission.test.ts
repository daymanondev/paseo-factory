import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import type { FactoryOptions } from "../plugin/server/core/factory.ts";
import { handleSpoolRequest, startSpool } from "../plugin/server/spool.ts";
import { createSurfaceHandlers } from "../plugin/server/surface-rpc.ts";
import type { SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { writeLanes } from "./helpers.ts";
import { planLegacyIdentity } from "../src/history-identity.ts";
import { Ledger } from "../src/ledger.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

function fixture(t: TestContext, options: Partial<FactoryOptions> = {}) {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "artifact.txt"), "evidence\n");
  const sha = gitCommitAll(workspace);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir);
  const identity = planLegacyIdentity("", { writerId: "local" });
  const fence = identity.events.map((event) => `${JSON.stringify(event)}\n`).join("");
  writeFileSync(join(stateDir, "ledger.jsonl"), fence);
  const factory = createFactory({ ...options, stateDir, writerId: "local" });
  factory.setContract({ task: "LOCAL", workspace, gate: "true", artifact: "artifact.txt", scope: ["local"] });
  const sourcePath = join(dir, "source.jsonl");
  writeFileSync(sourcePath, planLegacyIdentity("", { writerId: "remote" }).events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  const remote = Ledger.open(sourcePath, { writerId: "remote" });
  remote.append({ event: "contract_set", task: "REMOTE", workspace, gate: "true", artifact: "artifact.txt", base: sha, scope: ["remote"] });
  const sources = [{ nodeId: "holder", lines: readFileSync(sourcePath, "utf8") }];
  return { dir, workspace, sha, stateDir, factory, sources };
}

/** An in-flight Watch pass held open until `resume` — the long-running operation the admission tests queue behind. */
function blockedWatchRunner(entered: { resolve(): void }, resume: { promise: Promise<void> }) {
  return async () => {
    entered.resolve();
    await resume.promise;
    return { code: 0, stdout: "destructive-writes: 0\ntest-weakened: 0\nstuck-loop: 0\nscope-creep: 0\nsecret-leak: 0", stderr: "", timedOut: false };
  };
}
const watchTimeline = async () => ({ ok: true as const, entries: [{ seq: 1, item: { type: "message", text: "Agent investigated the Task." } }] });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

for (const station of ["Fresh-eyes", "Watch"] as const) {
  test(`imports wait for the complete ${station} pipeline and drain automatically across entrances`, { timeout: 15_000 }, async (t) => {
    const entered = deferred();
    const resume = deferred();
    const runner = async () => {
      entered.resolve();
      await resume.promise;
      const stdout = station === "Fresh-eyes" ? "CLEAR\nReviewed."
        : "destructive-writes: 0\ntest-weakened: 0\nstuck-loop: 0\nscope-creep: 0\nsecret-leak: 0";
      return { code: 0, stdout, stderr: "", timedOut: false };
    };
    const { factory, sources, workspace, sha, stateDir, dir } = fixture(t, {
      eyeCliProbe: () => true, eyeCliRunner: runner,
      watchCopilotProbe: () => true, watchCopilotRunner: runner,
      fetchTimeline: async () => ({ ok: true, entries: [{ seq: 1, item: { type: "message", text: "Agent investigated the Task." } }] }),
    });
    writeLanes(stateDir, { freshEyes: "claude/example", watch: "claude/example" });
    factory.setContract({ task: "LOCAL", workspace, gate: "true", artifact: "artifact.txt", scope: ["local"], ...(station === "Fresh-eyes" ? { freshEyes: true } : station === "Watch" ? { watch: true } : {}) });
    const handlers = createSurfaceHandlers({ factory, stateDir, home: dir, daemon: {} as SurfaceDaemonApi });
    const operation = handleSpoolRequest(factory, { id: "claim", kind: "claim", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" }, task: "LOCAL", sha, agent: "peer" });
    try {
      await entered.promise;
      const reply = await handlers.historyImport({ sources });
      assert.equal(reply.imports[0]?.status, "pending");
      assert.equal(factory.contractFor("REMOTE"), undefined);
    } finally { resume.resolve(); await operation; }
    assert.equal(factory.history.status()[0]?.status, "applied");
    assert.equal(factory.contractFor("REMOTE")?.workspace, workspace);
    const names = factory.ledger.events.map((event) => event.event);
    const importedAt = factory.ledger.events.findIndex((event) => event.event === "contract_set" && event.task === "REMOTE");
    assert.ok(importedAt > names.lastIndexOf("report_written"));
  });
}

test("Factory admits imported history through its writer and the next append remains unique", (t) => {
  const { factory, sources, workspace } = fixture(t);

  const imported = factory.history.stage(sources);

  assert.equal(imported.status, "applied");
  assert.equal(factory.contractFor("REMOTE")?.workspace, workspace);
  assert.equal(factory.setContract({ task: "NEXT", workspace, gate: "true", artifact: "artifact.txt", scope: ["next"] }).seq, 4);
  const disk = readFileSync(factory.ledger.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(disk.map((event) => event.seq), [1, 2, 3, 4]);
  assert.deepEqual(factory.ledger.events, disk);
  assert.equal(factory.ledger.events.at(-1)?.schema_version, 2);
  assert.equal(factory.ledger.events.at(-1)?.provenance?.writer_id, "local");
});

for (const boundary of ["prepared", "renamed", "activated", "applied"] as const) {
  test(`interrupted ${boundary} import is durable, cache-consistent and retry/restart idempotent`, async (t) => {
    let failed = false;
    const { factory, sources, stateDir, workspace } = fixture(t, { historyFault: (at) => { if (at === boundary && !failed) { failed = true; throw new Error(`interrupted-${at}`); } } });
    factory.history.stage(sources);
    assert.ok(failed);
    const disk = readFileSync(factory.ledger.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(factory.ledger.events, disk, "post-rename failure must refresh the live counter immediately");
    const committed = boundary !== "prepared";
    assert.equal(factory.contractFor("REMOTE") !== undefined, committed);
    factory.history.stop();
    const restarted = createFactory({ stateDir, writerId: "local" });
    assert.equal(restarted.history.status()[0]?.status, "applied");
    const bytes = readFileSync(restarted.ledger.path, "utf8");
    assert.equal(restarted.history.stage(sources).status, "applied");
    assert.equal(readFileSync(restarted.ledger.path, "utf8"), bytes);
    const next = restarted.setContract({ task: "AFTER", workspace, gate: "true", artifact: "artifact.txt", scope: ["after"] });
    assert.equal(next.seq, Math.max(...restarted.ledger.events.slice(0, -1).map((event) => event.seq)) + 1);
    assert.equal(new Set(restarted.ledger.events.map((event) => event.event_id)).size, restarted.ledger.events.length);
  });
}

test("standalone staging cannot replace an owned Ledger and direct Factory drains before its next command", async (t) => {
  const { factory, sources, workspace } = fixture(t);
  const before = readFileSync(factory.ledger.path, "utf8");
  const { execFileSync } = await import("node:child_process");
  const stageUrl = new URL("../plugin/bin/history-stage.mjs", import.meta.url).href;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `import {stageLedgerImport} from ${JSON.stringify(stageUrl)}; console.log(JSON.stringify(stageLedgerImport(${JSON.stringify(factory.ledger.path)},${JSON.stringify(sources)})));`], { encoding: "utf8", timeout: 10_000 });
  assert.equal(JSON.parse(output).status, "pending");
  assert.equal(readFileSync(factory.ledger.path, "utf8"), before);
  assert.equal(factory.contractFor("REMOTE"), undefined);
  await factory.history.runOperation(() => factory.setContract({ task: "AFTER", workspace, gate: "true", artifact: "artifact.txt", scope: ["after"] }), { newWork: true });
  assert.equal(factory.history.status()[0]?.status, "applied");
  assert.equal(factory.ledger.events.at(-1)?.seq, 4);
  const factoryUrl = new URL("../src/factory.ts", import.meta.url).href;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", `import {createFactory} from ${JSON.stringify(factoryUrl)}; createFactory({stateDir:${JSON.stringify(factory.stateDir)},writerId:'other'});`], { timeout: 10_000, stdio: "pipe" }), /Command failed/);
});

test("maintenance fences associated work, invalidates detached authority and preserves restored modes and writer reset", async (t) => {
  const { factory, workspace } = fixture(t);
  const { chmodSync, statSync } = await import("node:fs");
  const entered = deferred(), resume = deferred(), detached = deferred(), runDetached = deferred();
  let detachedFailure: unknown;
  await factory.history.withExclusiveMaintenance(async (ledger) => {
    chmodSync(ledger.path, 0o660);
    ledger.activateHistory(readFileSync(ledger.path, "utf8"));
    assert.equal(statSync(ledger.path).mode & 0o777, 0o660);
    void (async () => { await runDetached.promise; try { factory.meter({ task: "LOCAL", agent: "peer", provider: "test", usage: {} }); } catch (error) { detachedFailure = error; } detached.resolve(); })();
  });
  const maintenance = factory.history.withExclusiveMaintenance(async (ledger) => {
    entered.resolve(); await resume.promise;
    const legacy = `${JSON.stringify({ event: "contract_set", seq: 1, ts: new Date().toISOString(), task: "RESTORED", workspace, gate: "true", artifact: "artifact.txt", scope: ["restored"] })}\n`;
    writeFileSync(ledger.path, legacy);
    ledger.refreshHistoryFromDisk({ writerId: null });
    assert.equal(ledger.writerId, undefined);
    assert.equal(statSync(ledger.path).mode & 0o777, 0o660);
  });
  await entered.promise;
  runDetached.resolve(); await detached.promise;
  assert.ok(detachedFailure instanceof Error);
  let began = false;
  const next = factory.history.runOperation(() => { began = true; }, { newWork: true });
  await Promise.resolve(); assert.equal(began, false);
  resume.resolve(); await maintenance; await next;
  assert.equal(began, true);
  factory.setContract({ task: "AFTER", workspace, gate: "true", artifact: "artifact.txt", scope: ["after"] });
  assert.equal(factory.ledger.events.at(-1)?.schema_version, undefined, "restoring legacy resets the active schema");
});

test("Spool ignores forged owner bindings and refuses overlapping current Contracts without changing history", async (t) => {
  const { factory, sources, workspace } = fixture(t);
  const before = readFileSync(factory.ledger.path, "utf8");
  const incoming = sources[0]!;
  const modified = incoming.lines.trim().split("\n").map((line) => JSON.parse(line));
  modified[1].scope = ["local/subtree"];
  const { symlinkSync } = await import("node:fs");
  const alias = join(workspace, "..", "workspace-alias"); symlinkSync(workspace, alias, "dir");
  modified[1].workspace = alias;
  const reply = await handleSpoolRequest(factory, { id: "forged", kind: "history_import", sources: [{ ...incoming, lines: modified.map((event) => JSON.stringify(event)).join("\n") + "\n" }], bindings: [{ workspace, landedCommits: ["forged"] }] } as never);
  assert.ok(reply.ok);
  assert.equal(reply.ok && reply.historyImports?.[0]?.status, "conflicted");
  assert.equal(readFileSync(factory.ledger.path, "utf8"), before);
});

test("independent claims retain both leases while serial Gates use real Spool continuations during pending imports", { timeout: 15_000 }, async (t) => {
  const { factory, sources, workspace, sha, stateDir, dir } = fixture(t);
  const { createServer } = await import("node:http");
  const { createChoke } = await import("../plugin/server/choke.ts");
  const entered = deferred();
  const responses: import("node:http").ServerResponse[] = [];
  const second = deferred();
  const server = createServer((_request, response) => {
    responses.push(response);
    if (responses.length === 1) entered.resolve();
    else second.resolve();
  });
  server.listen(0, "127.0.0.1");
  await new Promise<void>((done) => server.once("listening", done));
  t.after(() => { for (const response of responses) response.end(); server.closeAllConnections(); server.close(); });
  const port = (server.address() as import("node:net").AddressInfo).port;
  const script = join(dir, "gate.mjs");
  const client = new URL("../plugin/bin/spool-client.mjs", import.meta.url).href;
  writeFileSync(script, `import {submit,awaitReply} from ${JSON.stringify(client)}; await fetch('http://127.0.0.1:${port}'); const root=${JSON.stringify(join(stateDir, "spool"))}; const id='ask-'+process.pid; submit(root,{id,kind:'ask',task:'OTHER',agent:String(process.pid),command:'echo allowed'}); const reply=await awaitReply(root,id,5000,10); if(!reply.ok||reply.decision!=='allowed') throw new Error(JSON.stringify(reply));`);
  const gate = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  for (const [task, scope] of [["LOCAL", "local"], ["OTHER", "other"]]) factory.setContract({ task: task!, workspace, gate, artifact: "artifact.txt", scope: [scope!] });
  const choke = createChoke({ factory, homeDir: dir });
  const spool = startSpool(stateDir, factory, { pollMs: 10, ask: choke.spoolAskHandler });
  t.after(() => spool.stop());
  const claims = Promise.all([handleSpoolRequest(factory, { id: "gate-one", kind: "claim", task: "LOCAL", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }), factory.claim({ task: "OTHER", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })]);
  await entered.promise;
  const staged = factory.history.stage(sources);
  assert.equal(staged.status, "pending");
  assert.equal(factory.history.activeOperations, 2, "both Gate pipelines acquired independent leases");
  assert.equal(responses.length, 1);
  assert.equal(factory.ledger.events.filter(e => e.event === "gate_started").length, 1);
  responses[0]!.end("resume");
  await second.promise;
  assert.equal(factory.ledger.events.filter(e => e.event === "permit_allowed").length, 1);
  assert.equal(factory.history.status()[0]?.status, "pending");
  responses[1]!.end("resume");
  const outcomes = await claims;
  assert.ok("ok" in outcomes[0]! && outcomes[0].ok);
  assert.equal(outcomes[1]?.verdict, "green", JSON.stringify(outcomes));
  assert.equal(factory.history.status()[0]?.status, "applied");
  assert.equal(factory.ledger.events.filter((event) => event.event === "permit_allowed").length, 2);
  const ids = factory.ledger.events.map((event) => event.seq);
  assert.equal(new Set(ids).size, ids.length);
});

test("acceptance keeps its lease through shared executor workspace cleanup", { timeout: 10_000 }, async (t) => {
  const { factory, sources, sha, stateDir, workspace, dir } = fixture(t);
  const { resolveProject, writeProjectRegistration } = await import("../plugin/server/core/project.ts");
  const { executeAcceptance } = await import("../plugin/server/commands.ts");
  const project = resolveProject(workspace); assert.ok(project.ok); if (!project.ok) return;
  writeProjectRegistration(stateDir, project.slug, { root: workspace, taskWorkspaces: { LOCAL: "workspace-id" } });
  const claim = await factory.claim({ task: "LOCAL", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(claim.verdict, "green");
  const entered = deferred(), resume = deferred();
  const operation = executeAcceptance(factory, { task: "LOCAL", attempt: claim.attempt }, { authority: "owner", daemon: { workspaces: { archive: async () => { entered.resolve(); await resume.promise; } } } as never, home: dir, cleanup: async () => ({}) as never });
  await entered.promise;
  const reply = await handleSpoolRequest(factory, { id: "during-cleanup", kind: "history_import", sources });
  assert.equal(reply.ok && reply.historyImports?.[0]?.status, "pending");
  assert.equal(factory.contractFor("REMOTE"), undefined);
  resume.resolve(); await operation;
  assert.equal(factory.history.status()[0]?.status, "applied");
});

test("registered disposable project admission leaves the legacy root history unchanged", async (t) => {
  const { factory: oldFactory, sources, workspace, stateDir, dir } = fixture(t);
  oldFactory.history.stop();
  const { resolveProject, writeProjectRegistration, projectStateDir } = await import("../plugin/server/core/project.ts");
  const project = resolveProject(workspace); assert.ok(project.ok); if (!project.ok) return;
  writeProjectRegistration(stateDir, project.slug, { root: workspace });
  const targetDir = projectStateDir(stateDir, project.slug);
  writeFileSync(join(targetDir, "ledger.jsonl"), planLegacyIdentity("", { writerId: "local" }).events.map((event) => JSON.stringify(event) + "\n").join(""));
  const rootBytes = `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), event: "contract_set", task: "ROOT", workspace, gate: "true", artifact: "artifact.txt" })}\n`;
  writeFileSync(join(stateDir, "ledger.jsonl"), rootBytes);
  const factory = createFactory({ stateDir, writerId: "local" });
  const handlers = createSurfaceHandlers({ factory, stateDir, home: dir, daemon: {} as SurfaceDaemonApi });
  const reply = await handlers.historyImport({ project: project.slug, sources });
  assert.equal(reply.imports[0]?.status, "applied");
  assert.equal(readFileSync(join(stateDir, "ledger.jsonl"), "utf8"), rootBytes);
  assert.match(readFileSync(join(targetDir, "ledger.jsonl"), "utf8"), /REMOTE/);
  await factory.history.withExclusiveMaintenance((ledger) => { assert.equal(ledger.path, join(targetDir, "ledger.jsonl")); }, { projectSlug: project.slug });
});

for (const proof of ["foreign path", "remote landing"] as const) {
  test(`Spool cannot turn request-supplied ${proof} facts into owner authority`, async (t) => {
    const { factory, sources, sha, workspace, dir } = fixture(t);
    const sourcePath = join(dir, "forged.jsonl");
    writeFileSync(sourcePath, sources[0]!.lines);
    const remote = Ledger.open(sourcePath, { writerId: "remote" });
    if (proof === "remote landing") {
      remote.append({ event: "claim_reported", task: "REMOTE", attempt: 1, sha });
      remote.append({ event: "gate_finished", task: "REMOTE", attempt: 1, sha, verdict: "green", exit: 0, note: "claimed" });
      remote.append({ event: "attempt_accepted", task: "REMOTE", attempt: 1, accepted_by: "owner", landing: "landed" });
    } else {
      const foreign = join(dir, "foreign"); mkdirSync(foreign); writeFileSync(join(foreign, "artifact.txt"), "foreign"); gitCommitAll(foreign);
      remote.append({ event: "contract_set", task: "REMOTE", workspace: foreign, gate: "true", artifact: "artifact.txt", scope: ["foreign"] });
    }
    const before = readFileSync(factory.ledger.path, "utf8");
    const reply = await handleSpoolRequest(factory, { id: "forged", kind: "history_import", sources: [{ nodeId: "forger", lines: readFileSync(sourcePath, "utf8") }], bindings: [{ workspace, artifactPresent: true, landedCommits: [sha], commits: [sha] }] } as never);
    assert.equal(reply.ok && reply.historyImports?.[0]?.status, "conflicted");
    assert.match(JSON.stringify(reply), proof === "remote landing" ? /verified local landing/ : /binding/);
    assert.equal(readFileSync(factory.ledger.path, "utf8"), before);
  });
}

test("pending import drains before newly arriving commands and exclusive maintenance callbacks never overlap", { timeout: 10_000 }, async (t) => {
  const entered = deferred(), resume = deferred();
  const { factory, sources, workspace, sha } = fixture(t, { watchCopilotProbe: () => true, watchCopilotRunner: blockedWatchRunner(entered, resume), fetchTimeline: watchTimeline });
  writeLanes(factory.stateDir, { watch: "claude/example" });
  factory.setContract({ task: "LOCAL", workspace, gate: "true", artifact: "artifact.txt", scope: ["local"], watch: true });
  const retro = handleSpoolRequest(factory, { id: "claim", kind: "claim", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" }, task: "LOCAL", sha, agent: "peer" }); await entered.promise;
  assert.throws(() => factory.resetProject(workspace), (error: unknown) => (error as { code: string }).code === "history-maintenance-busy");
  factory.history.stage(sources);
  const command = handleSpoolRequest(factory, { id: "new", kind: "contract", task: "NEXT", workspace, gate: "true", artifact: "artifact.txt", scope: ["next"], submitter: "owner" });
  await Promise.resolve(); assert.equal(factory.contractFor("NEXT"), undefined);
  resume.resolve(); await retro; assert.ok((await command).ok);
  const names = factory.ledger.events.filter((event) => event.event === "contract_set").map((event) => event.task);
  assert.ok(names.indexOf("REMOTE") < names.indexOf("NEXT"));
  const held = deferred(), release = deferred();
  let concurrent = 0, maximum = 0;
  const first = factory.history.withExclusiveMaintenance(async () => { concurrent++; maximum = Math.max(maximum, concurrent); held.resolve(); await release.promise; concurrent--; });
  const second = factory.history.withExclusiveMaintenance(() => { concurrent++; maximum = Math.max(maximum, concurrent); concurrent--; });
  await held.promise; release.resolve(); await Promise.all([first, second]);
  assert.equal(maximum, 1);
});

test("an interrupted owner acquisition fails closed before Ledger recovery or mutation", (t) => {
  const { factory, stateDir } = fixture(t);
  const bytes = readFileSync(factory.ledger.path, "utf8");
  factory.history.stop();
  writeFileSync(join(stateDir, "ledger-owner-acquire"), "");
  assert.throws(() => createFactory({ stateDir, writerId: "local" }), (error: unknown) => (error as { code: string }).code === "ledger-owner-acquisition-busy");
  assert.equal(readFileSync(join(stateDir, "ledger.jsonl"), "utf8"), bytes);
});

test("symlink aliases share actual writer ownership and route standalone staging to that writer", { timeout: 10_000 }, async (t) => {
  const entered = deferred(), resume = deferred();
  const { factory, stateDir, sources, dir, workspace, sha } = fixture(t, { watchCopilotProbe: () => true, watchCopilotRunner: blockedWatchRunner(entered, resume), fetchTimeline: watchTimeline });
  writeLanes(stateDir, { watch: "claude/example" });
  factory.setContract({ task: "LOCAL", workspace, gate: "true", artifact: "artifact.txt", scope: ["local"], watch: true });
  const { symlinkSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const alias = join(dir, "state-alias"); symlinkSync(stateDir, alias, "dir");
  const operation = handleSpoolRequest(factory, { id: "claim", kind: "claim", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" }, task: "LOCAL", sha, agent: "peer" }); await entered.promise;
  try {
    assert.throws(() => createFactory({ stateDir: alias, writerId: "competing" }), (error: unknown) => (error as { code: string }).code === "ledger-writer-active");
    const stageUrl = new URL("../plugin/bin/history-stage.mjs", import.meta.url).href;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", `import {stageLedgerImport} from ${JSON.stringify(stageUrl)}; console.log(JSON.stringify(stageLedgerImport(${JSON.stringify(join(alias, "ledger.jsonl"))},${JSON.stringify(sources)})));`], { encoding: "utf8", timeout: 5000 });
    assert.equal(JSON.parse(output).status, "pending");
    assert.equal(factory.history.status().length, 1);
    assert.equal(factory.contractFor("REMOTE"), undefined);
  } finally { resume.resolve(); await operation; }
  assert.equal(factory.history.status()[0]?.status, "applied");
  assert.equal(factory.history.stage(sources).status, "applied");
  assert.equal(factory.history.status().length, 1);
  assert.equal(factory.ledger.events.filter((event) => event.event === "contract_set" && event.task === "REMOTE").length, 1);
});

test("Project A retains Project B snapshots while its own registered root is admitted", async (t) => {
  const { factory, workspace, stateDir, dir, sources } = fixture(t);
  const { resolveProject, writeProjectRegistration, projectStateDir } = await import("../plugin/server/core/project.ts");
  const other = join(dir, "other"); mkdirSync(other); writeFileSync(join(other, "artifact.txt"), "other\n"); gitCommitAll(other);
  const a = resolveProject(other), b = resolveProject(workspace); assert.ok(a.ok && b.ok); if (!a.ok || !b.ok) return;
  writeProjectRegistration(stateDir, a.slug, { root: other });
  writeProjectRegistration(stateDir, b.slug, { root: workspace });
  const target = join(projectStateDir(stateDir, a.slug), "ledger.jsonl");
  const initial = planLegacyIdentity("", { writerId: "local" }).events.map((event) => JSON.stringify(event) + "\n").join("");
  writeFileSync(target, initial);
  const handlers = createSurfaceHandlers({ factory, stateDir, home: dir, daemon: {} as SurfaceDaemonApi });
  const reply = await handlers.historyImport({ project: a.slug, sources });
  assert.equal(reply.imports[0]?.status, "conflicted");
  assert.match(JSON.stringify(reply), /binding/);
  assert.equal(readFileSync(target, "utf8"), initial);
  const localSource = join(dir, "a-source.jsonl"); writeFileSync(localSource, initial);
  const ledger = Ledger.open(localSource, { writerId: "local" });
  ledger.append({ event: "contract_set", task: "A", workspace: other, gate: "true", artifact: "artifact.txt", scope: ["a"] });
  const admitted = await handlers.historyImport({ project: a.slug, sources: [{ nodeId: "a", lines: readFileSync(localSource, "utf8") }] });
  assert.ok(admitted.imports.some((item) => item.status === "applied"), JSON.stringify(admitted));
});

for (const omitted of ["start", "log"] as const) test(`owner retains imported green Gate without ${omitted} evidence`, async (t) => {
  const { factory, sources, sha, dir } = fixture(t);
  const path = join(dir, "green.jsonl"); writeFileSync(path, sources[0]!.lines);
  const ledger = Ledger.open(path, { writerId: "remote" });
  ledger.append({ event: "claim_reported", task: "REMOTE", attempt: 1, sha });
  if (omitted !== "start") ledger.append({ event: "gate_started", task: "REMOTE", attempt: 1, cmd: "true" });
  ledger.append({ event: "gate_finished", task: "REMOTE", attempt: 1, sha, verdict: "green", exit: 0, note: "passed" });
  const before = readFileSync(factory.ledger.path, "utf8");
  const reply = await handleSpoolRequest(factory, { id: "green", kind: "history_import", sources: [{ nodeId: "remote", lines: readFileSync(path, "utf8") }] });
  assert.equal(reply.ok && reply.historyImports?.[0]?.status, "conflicted");
  assert.match(JSON.stringify(reply), omitted === "start" ? /Gate start/ : /output log/);
  assert.equal(readFileSync(factory.ledger.path, "utf8"), before);
});

test("a delayed external materialization refusal cannot replace the live writer's applied history decision", { timeout: 10_000 }, async (t) => {
  const { factory, sources, dir } = fixture(t);
  const { stageLedgerImport, updateImportMaterialization } = await import("../src/history-stage.ts");
  const { spawn } = await import("node:child_process");
  const batch = stageLedgerImport(factory.ledger.path, sources, { materialization: { status: "pending", diagnostics: [] } });
  const paused = join(dir, "refusal-paused"), release = join(dir, "refusal-release");
  const moduleUrl = new URL("../plugin/bin/history-stage.mjs", import.meta.url).href;
  // Pause the external actor at its filesystem read boundary after retaining
  // an old status snapshot, then allow the actual writer to admit the batch.
  const script = `import fs from 'node:fs';import{syncBuiltinESMExports}from'node:module';import{updateImportMaterialization}from ${JSON.stringify(moduleUrl)};const read=fs.readFileSync;let paused=false;fs.readFileSync=function(path,...args){const value=read.call(this,path,...args);if(!paused&&String(path).endsWith('/manifest.json')){paused=true;fs.writeFileSync(${JSON.stringify(paused)},'ready');while(!fs.existsSync(${JSON.stringify(release)}))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);}return value};syncBuiltinESMExports();updateImportMaterialization(${JSON.stringify([batch])},{status:'refused',diagnostics:['external owner refusal']});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const exited = new Promise<void>((done, reject) => { child.on("error", reject); child.on("close", (code) => code === 0 ? done() : reject(new Error(stderr))); });
  t.after(() => { child.kill(); factory.history.stop(); });
  try {
    const { existsSync } = await import("node:fs");
    const deadline = Date.now() + 5000;
    while (!existsSync(paused)) { assert.ok(Date.now() < deadline, stderr || "external status read reached"); await new Promise((done) => setTimeout(done, 10)); }
    await factory.history.withExclusiveMaintenance(() => updateImportMaterialization([batch], { status: "applied", diagnostics: [] }));
    assert.equal(factory.history.status()[0]?.status, "applied");
    assert.ok(factory.contractFor("REMOTE"));
  } finally { writeFileSync(release, "continue"); }
  await exited;
  assert.equal(factory.history.status()[0]?.status, "applied");
  assert.equal(factory.history.status()[0]?.materialization?.status, "applied");
  factory.history.drain();
  assert.equal(factory.history.status()[0]?.status, "applied");
  assert.equal(factory.ledger.events.filter((event) => event.event === "contract_set" && event.task === "REMOTE").length, 1);
});
