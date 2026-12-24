import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import { createSurfaceHandlers, registerSurfaceRpc } from "../plugin/server/surface-rpc.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

/**
 * v0.6.0 W1 (ADR 0056): the Web Console's console-only doors are gone. A
 * method nobody registers answers with the daemon's standard unknown-method
 * failure, so the proof is that the surface registers no such name and the
 * handler set carries no such entry. `factory console` likewise falls into the
 * CLI's ordinary unknown-command refusal.
 */

function registeredMethods(t: import("node:test").TestContext): string[] {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({ factory, stateDir, home, daemon: {} as never });
  const names: string[] = [];
  const server = { handle: (rpc: { name: string }) => { names.push(rpc.name); } };
  registerSurfaceRpc(server as never, handlers);
  return names;
}

test("the surface registers no console-only door (agent.transcript, inbox)", (t) => {
  const names = registeredMethods(t);
  assert.ok(names.includes("factory.snapshot"), "the live surface door is still registered");
  assert.equal(names.includes("factory.agent.transcript"), false);
  assert.equal(names.includes("factory.inbox"), false);
});

test("`factory console` is an unknown command", (t) => {
  const home = makeTempDir();
  disposeDir(t, home);
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "..", "plugin", "bin", "factory.mjs"), "--home", home, "console"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown command/i);
  const help = execFileSync(process.execPath, [join(import.meta.dirname, "..", "plugin", "bin", "factory.mjs"), "help"], { encoding: "utf8" });
  assert.doesNotMatch(help, /Web Console|Console sidecar/);
});

test("v0.6.0 W4: the Retro, task-detail, accept and host-folder-picker doors are not registered — the daemon answers them with the unknown-method failure", (t) => {
  const names = registeredMethods(t);
  for (const gone of ["factory.retro", "factory.retro.ratify", "factory.accept", "factory.task.detail", "factory.project.pick.folder"]) {
    assert.equal(names.includes(gone), false, `${gone} must not be registered`);
  }
  for (const kept of ["factory.snapshot", "factory.handoff.start", "factory.supervisor.revoke", "factory.project.reset", "factory.project.delete", "factory.lanes.set"]) {
    assert.ok(names.includes(kept), `${kept} stays registered`);
  }
});

test("v0.6.0 W6: Start Supervisor is a registered door — and the surface still has no Lead-start or accept door for the Owner's UI", (t) => {
  const names = registeredMethods(t);
  assert.ok(names.includes("factory.supervisor.start"), "the vacant Supervisor row's Start Supervisor door");
  for (const kept of ["factory.handoff.start", "factory.supervisor.revoke", "factory.project.reset", "factory.project.delete", "factory.lanes.set", "factory.skills.toggle_pack", "factory.open_design.unlink", "factory.open_design.sync"]) {
    assert.ok(names.includes(kept), `${kept} stays registered`);
  }
  assert.equal(names.includes("factory.lead.start"), false);
  assert.equal(names.includes("factory.accept"), false);
});

test("v0.6.0 W4: `factory retro` is an unknown command and the help no longer advertises the Retro", (t) => {
  const home = makeTempDir();
  disposeDir(t, home);
  const bin = join(import.meta.dirname, "..", "plugin", "bin", "factory.mjs");
  const result = spawnSync(process.execPath, [bin, "--home", home, "retro"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown command/i);
  const help = execFileSync(process.execPath, [bin, "help"], { encoding: "utf8" });
  assert.doesNotMatch(help, /\bretro\b/i);
});

test("v0.6.0 W4: the handler set carries no Retro / ratify / accept / task-detail / folder-picker entry", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({ factory, stateDir, home, daemon: {} as never }) as unknown as Record<string, unknown>;
  for (const gone of ["retro", "ratifyProposal", "accept", "taskDetail", "projectPickFolder"]) {
    assert.equal(gone in handlers, false, `handlers.${gone} must be gone`);
  }
});

test("v0.6.0 W7: the paste-path door (factory.project.add) is gone; onboarding rides browse + inspect + commit, and no Lead-start door exists beside them", (t) => {
  const names = registeredMethods(t);
  assert.equal(names.includes("factory.project.add"), false, "a pasted path or picked folder no longer adds a Project");
  assert.ok(names.includes("factory.onboarding.browse"), "the read-only folder browser");
  assert.ok(names.includes("factory.onboarding.inspect"), "the read-only folder inspection");
  assert.ok(names.includes("factory.onboarding.commit"), "the wizard's Start");
  assert.equal(names.includes("factory.lead.start"), false);
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({ factory, stateDir, home, daemon: {} as never }) as unknown as Record<string, unknown>;
  assert.equal("projectAdd" in handlers, false);
});


test("v0.7.0 Lead replacement uses handoff doors; the retired rotate method is unknown", t => {
  const names = registeredMethods(t);
  assert.equal(names.includes("factory.lead.rotate"), false);
  for (const name of ["factory.handoff.start", "factory.handoff.replace.now", "factory.handoff.cancel", "factory.handoff.retry", "factory.handoff.handover"]) assert.ok(names.includes(name), name);
});

test("ADR 0065: onboardingStart and onboardingStatus are registered alongside onboardingBrowse, onboardingInspect, and onboardingCommit", (t) => {
  const names = registeredMethods(t);
  assert.ok(names.includes("factory.onboarding.start"), "factory.onboarding.start must be registered");
  assert.ok(names.includes("factory.onboarding.status"), "factory.onboarding.status must be registered");
  assert.ok(names.includes("factory.onboarding.commit"), "factory.onboarding.commit remains registered");
  assert.equal(names.includes("factory.lead.start"), false);
});

test("ADR 0080 Wave 5: factory.helper_mcps.{set_project,reset_project,approve_repo} are registered while retired doors remain absent", (t) => {
  const names = registeredMethods(t);
  for (const required of [
    "factory.helper_mcps.set_project",
    "factory.helper_mcps.reset_project",
    "factory.helper_mcps.approve_repo",
  ]) {
    assert.ok(names.includes(required), `${required} must be registered`);
  }
  for (const gone of [
    "factory.retro",
    "factory.retro.ratify",
    "factory.accept",
    "factory.task.detail",
    "factory.project.add",
    "factory.lead.start",
    "factory.lead.rotate",
  ]) {
    assert.equal(names.includes(gone), false, `retired door ${gone} must stay unregistered`);
  }
});


test("ADR 0066: storeReleaseRead and storeReleaseWrite are registered on the surface", (t) => {
  const names = registeredMethods(t);
  assert.ok(names.includes("factory.store_release.read"), "factory.store_release.read must be registered");
  assert.ok(names.includes("factory.store_release.write"), "factory.store_release.write must be registered");
});

test("ADR 0068 (Ticket 05): overview and Gate queue control RPCs are registered while retired doors remain absent", (t) => {
  const names = registeredMethods(t);
  for (const expected of [
    "factory.overview",
    "factory.gate.queue.cancel",
    "factory.gate.queue.pause",
    "factory.gate.queue.resume",
    "factory.gate.queue.concurrency",
  ]) {
    assert.ok(names.includes(expected), `${expected} must be registered`);
  }
  for (const retired of ["factory.accept", "factory.lead.start", "factory.retro", "factory.task.detail", "factory.project.add"]) {
    assert.equal(names.includes(retired), false, `${retired} must remain retired`);
  }
});

test("ADR 0073 wave 3a: setupProposalApprove, setupProposalDecline, and setupProposalDismiss are registered on the surface", (t) => {
  const names = registeredMethods(t);
  for (const expected of [
    "factory.setup_proposal.approve",
    "factory.setup_proposal.decline",
    "factory.setup_proposal.dismiss",
  ]) {
    assert.ok(names.includes(expected), `${expected} must be registered`);
  }
});

test("removed factory.codex.auto_review.set door is not registered and absent from handlers", (t) => {
  const names = registeredMethods(t);
  assert.equal(names.includes("factory.codex.auto_review.set"), false);
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({ factory, stateDir, home, daemon: {} as never }) as unknown as Record<string, unknown>;
  assert.equal("codexAutoReviewSet" in handlers, false);
});
