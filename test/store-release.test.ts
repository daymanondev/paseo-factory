import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import { prepareTaskWorktree } from "../plugin/server/core/workspace.ts";
import { executeAcceptance } from "../plugin/server/commands.ts";
import { createFactoryRegistry } from "../plugin/server/projects.ts";
import { ensureProjectRegistered } from "../plugin/server/core/project.ts";
import { writeProductRegistration } from "../plugin/server/core/products.ts";
import {
  detectMobilePlatforms,
  inspectStoreAssetsStatus,
} from "../plugin/server/core/store-release-probe.ts";
import {
  readReleaseRequest,
  readStoreReleaseRequest,
  setProjectReleaseSettings,
  setProjectStoreReleaseSettings,
  setReleaseRequest,
  setStoreReleaseRequest,
} from "../plugin/server/core/project-settings.ts";
import { saveVaultConfig } from "../plugin/server/core/vault-config.ts";
import { releaseProject } from "../plugin/server/release.ts";
import { handleSpoolRequest } from "../plugin/server/spool.ts";
import {
  builtinVaultRunner,
  type VaultRunner,
  type VaultRunnerCall,
} from "../plugin/server/core/vault-transport.ts";
import {
  playOperationProject,
  builtinStoreReleaseRunner,
  consumeStudioEventsSweep,
  DEFAULT_RUNNER_GRACE_MS,
  DEFAULT_RUNNER_TIMEOUT_MS,
  hasActiveStoreReleases,
  parseStudioEventRecord,
  recordStoreNote,
  storeReleaseProject,
} from "../plugin/server/store-release.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

function makeMobileRepo(dir: string, platforms: ("android" | "ios")[] = ["android", "ios"]): string {
  const repoDir = join(dir, "mobile-app");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Mobile App\n");
  if (platforms.includes("android")) {
    mkdirSync(join(repoDir, "android", "app"), { recursive: true });
    writeFileSync(join(repoDir, "android", "app", "build.gradle"), "android {}\n");
  }
  if (platforms.includes("ios")) {
    mkdirSync(join(repoDir, "ios", "Demo.xcodeproj"), { recursive: true });
    writeFileSync(join(repoDir, "ios", "Podfile"), "platform :ios, '15.0'\n");
  }
  gitCommitAll(repoDir);
  return realpathSync(repoDir);
}

function installFakeRunnerPlugin(paseoHome: string): string {
  const pluginRoot = join(paseoHome, "plugins", "factory-release-lab", "ver-001");
  mkdirSync(join(pluginRoot, "bin"), { recursive: true });
  mkdirSync(join(pluginRoot, "plugin"), { recursive: true });
  const binPath = join(pluginRoot, "bin", "release-lab.mjs");
  writeFileSync(binPath, "#!/usr/bin/env node\n");
  return binPath;
}

function writeVaultStoreEnv(paseoHome: string, env: Record<string, string>): void {
  const runtimeDir = join(paseoHome, "vault-runtime");
  const sharedDir = join(runtimeDir, "secrets", "shared");
  mkdirSync(sharedDir, { recursive: true });
  if (env.ASC_KEY_PATH) {
    writeFileSync(join(sharedDir, "asc-api-key.p8"), "SYNTH_P8\n");
  }
  if (env.ASC_KEY_ID || env.ASC_ISSUER || env.APPLE_TEAM_ID) {
    writeFileSync(
      join(sharedDir, "asc-credentials.json"),
      JSON.stringify({
        ...(env.ASC_KEY_ID ? { keyId: env.ASC_KEY_ID } : {}),
        ...(env.ASC_ISSUER ? { issuerId: env.ASC_ISSUER } : {}),
        ...(env.APPLE_TEAM_ID ? { teamId: env.APPLE_TEAM_ID } : {}),
      }),
    );
  }
  if (env.GPLAY_KEY_PATH) {
    writeFileSync(join(sharedDir, "gplay-service-account.json"), JSON.stringify({ type: "service_account" }));
  }
  writeFileSync(join(runtimeDir, "env.json"), JSON.stringify(env, null, 2));
}

test("storeReleaseProject checks preconditions in strict order before spawning runner", async (t) => {
  const dir = makeTempDir("store-release-pre-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  let runnerCalls = 0;
  const fakeRunner = async () => {
    runnerCalls += 1;
    return { exitCode: 0, stdout: "{}", stderr: "" };
  };

  // 1a. Mode off -> store-release-not-granted (even before runner/vault/repo checks)
  const offRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "probe",
    runner: fakeRunner,
    listPlugins: async () => ({ ok: true, plugins: [] }),
  });
  assert.equal(offRes.ok, false);
  if (!offRes.ok) assert.equal(offRes.code, "store-release-not-granted");
  assert.equal(runnerCalls, 0);

  // 1b. Mode on-request without pending request -> no-store-release-intent
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  const noIntentRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    runner: fakeRunner,
    listPlugins: async () => ({ ok: true, plugins: [] }),
  });
  assert.equal(noIntentRes.ok, false);
  if (!noIntentRes.ok) assert.equal(noIntentRes.code, "no-store-release-intent");

  // 1c. Mode on-request with staging intent + action submit -> production-approval-required
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging" });
  const prodDenied = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "submit",
    runner: fakeRunner,
    listPlugins: async () => ({ ok: true, plugins: [] }),
  });
  assert.equal(prodDenied.ok, false);
  if (!prodDenied.ok) assert.equal(prodDenied.code, "production-approval-required");

  // Mode auto-staging + action submit without production intent -> production-approval-required
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });
  const autoProdDenied = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "submit",
    runner: fakeRunner,
    listPlugins: async () => ({ ok: true, plugins: [] }),
  });
  assert.equal(autoProdDenied.ok, false);
  if (!autoProdDenied.ok) assert.equal(autoProdDenied.code, "production-approval-required");

  // 2a. Runner missing -> runner-not-installed
  const noRunnerRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    runner: fakeRunner,
    listPlugins: async () => ({ ok: true, plugins: [] }),
  });
  assert.equal(noRunnerRes.ok, false);
  if (!noRunnerRes.ok) assert.equal(noRunnerRes.code, "runner-not-installed");

  // 2b. Runner installed, Vault credentials missing -> vault-credentials-missing naming variable names only (never values)
  const binPath = installFakeRunnerPlugin(paseoHome);
  const pluginDir = join(paseoHome, "plugins", "factory-release-lab", "ver-001", "plugin");
  const listPlugins = async () => ({
    ok: true as const,
    plugins: [{ id: "factory-release-lab", path: pluginDir, enabled: true, status: "running" as const }],
  });
  const secretTeam = "SUPER_SECRET_TEAM_VALUE";
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/secret-asc.p8",
    ASC_KEY_ID: "KEY123",
    ASC_ISSUER: "ISSUER456",
    // Missing APPLE_TEAM_ID and GPLAY_KEY_PATH
  });
  const missingCredsRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    runner: fakeRunner,
    listPlugins,
  });
  assert.equal(missingCredsRes.ok, false);
  if (!missingCredsRes.ok) {
    assert.equal(missingCredsRes.code, "vault-credentials-missing");
    assert.match(missingCredsRes.message, /APPLE_TEAM_ID/);
    assert.match(missingCredsRes.message, /GPLAY_KEY_PATH/);
    assert.equal(missingCredsRes.message.includes("/tmp/secret-asc.p8"), false, "never leak existing path");
    assert.equal(missingCredsRes.message.includes("KEY123"), false, "never leak existing value");
  }

  // Provide all credentials including secretTeam sentinel and verify it never leaks in subsequent error messages
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/secret-asc.p8",
    ASC_KEY_ID: "KEY123",
    ASC_ISSUER: "ISSUER456",
    APPLE_TEAM_ID: secretTeam,
    GPLAY_KEY_PATH: "/tmp/secret-gplay.json",
  });

  // 3a. Repo dirty -> root-dirty for stage, relaxed for probe
  writeFileSync(join(repoDir, "dirty.txt"), "untracked\n");
  const dirtyStage = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    runner: fakeRunner,
    listPlugins,
  });
  assert.equal(dirtyStage.ok, false);
  if (!dirtyStage.ok) assert.equal(dirtyStage.code, "root-dirty");

  // Probe ignores dirty tree and runs!
  const dirtyProbe = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "probe",
    runner: async (call) => {
      runnerCalls += 1;
      assert.equal(call.binPath, binPath);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, platforms: ["android", "ios"] }), stderr: "" };
    },
    listPlugins,
  });
  assert.equal(dirtyProbe.ok, true);
  assert.equal(runnerCalls, 1);

  // Clean up dirty file
  execFileSync("git", ["clean", "-fd"], { cwd: repoDir });

  // 3b. No accepted landing -> head-not-accepted
  const unacceptedStage = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    runner: fakeRunner,
    listPlugins,
  });
  assert.equal(unacceptedStage.ok, false);
  if (!unacceptedStage.ok) assert.equal(unacceptedStage.code, "head-not-accepted");

  // 3c. Running gate -> gate-running
  factory.setContract({ task: "T-1", workspace: repoDir, gate: "true", artifact: "README.md" });
  factory.ledger.append({ event: "claim_reported", task: "T-1", attempt: 1, sha: headSha });
  factory.ledger.append({ event: "gate_started", task: "T-1", attempt: 1, cmd: "true" });
  const gateRunningStage = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    runner: fakeRunner,
    listPlugins,
  });
  assert.equal(gateRunningStage.ok, false);
  if (!gateRunningStage.ok) assert.equal(gateRunningStage.code, "gate-running");

  // Finish gate & accept T-1
  factory.ledger.append({ event: "gate_finished", task: "T-1", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: headSha });
  factory.ledger.append({ event: "report_written", task: "T-1", attempt: 1, path: "report-T-1-1.md" });
  await factory.accept({ task: "T-1", attempt: 1, accepted_by: "lead" });

  // 3d. Detached HEAD -> root-detached
  execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: repoDir, stdio: "pipe" });
  const detachedStage = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    runner: fakeRunner,
    listPlugins,
  });
  assert.equal(detachedStage.ok, false);
  if (!detachedStage.ok) assert.equal(detachedStage.code, "root-detached");
  assert.equal(runnerCalls, 1, "no runner spawn happened during any refused stage call");
});

function acceptCommitOnRepo(factory: ReturnType<typeof createFactory>, repoDir: string, task: string): string {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  factory.setContract({ task, workspace: repoDir, gate: "true", artifact: "README.md" });
  factory.ledger.append({ event: "claim_reported", task, attempt: 1, sha });
  factory.ledger.append({ event: "gate_started", task, attempt: 1, cmd: "true" });
  factory.ledger.append({ event: "gate_finished", task, attempt: 1, exit: 0, verdict: "green", note: "ok", sha });
  factory.ledger.append({ event: "report_written", task, attempt: 1, path: `report-${task}-1.md` });
  return sha;
}

test("storeReleaseProject resolves newest versioned release-lab plugin, injects PASEO_HOME & Finder PATH, and runs probe without consuming on-request", async (t) => {
  const dir = makeTempDir("store-release-probe-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  // Install v1 (older) and v2 (newer) under <paseoHome>/plugins/factory-release-lab/
  const v1Plugin = join(paseoHome, "plugins", "factory-release-lab", "uuid-v1", "plugin");
  const v2Root = join(paseoHome, "plugins", "factory-release-lab", "uuid-v2");
  const v2Plugin = join(v2Root, "plugin");
  mkdirSync(join(paseoHome, "plugins", "factory-release-lab", "uuid-v1", "bin"), { recursive: true });
  mkdirSync(v1Plugin, { recursive: true });
  mkdirSync(join(v2Root, "bin"), { recursive: true });
  mkdirSync(v2Plugin, { recursive: true });
  const v1Bin = join(paseoHome, "plugins", "factory-release-lab", "uuid-v1", "bin", "release-lab.mjs");
  const v2Bin = join(v2Root, "bin", "release-lab.mjs");
  writeFileSync(v1Bin, "#!/usr/bin/env node\nconsole.log(JSON.stringify({ version: 1 }));\n");
  // Real executable script for v2 to test builtinStoreReleaseRunner end-to-end too
  writeFileSync(
    v2Bin,
    `#!/usr/bin/env node
console.log(JSON.stringify({
  ok: true,
  version: 2,
  paseoHome: process.env.PASEO_HOME,
  hasHomebrewPath: (process.env.PATH || "").includes("/opt/homebrew/bin"),
  argv: process.argv.slice(2),
}));
`,
  );
  chmodSync(v2Bin, 0o755);
  const tOld = new Date(Date.now() - 10_000);
  const tNew = new Date(Date.now());
  utimesSync(join(paseoHome, "plugins", "factory-release-lab", "uuid-v1"), tOld, tOld);
  utimesSync(v1Bin, tOld, tOld);
  utimesSync(v2Root, tNew, tNew);
  utimesSync(v2Bin, tNew, tNew);

  writeVaultStoreEnv(paseoHome, { GPLAY_KEY_PATH: "/tmp/synth-gplay.json" });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android"] });

  const probeRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "probe",
    listPlugins: async () => ({
      ok: true,
      plugins: [{ id: "factory-release-lab", path: v1Plugin, enabled: true, status: "running" }],
    }),
  });

  assert.equal(probeRes.ok, true, JSON.stringify(probeRes));
  if (probeRes.ok && probeRes.action === "probe") {
    assert.equal(probeRes.runner.binPath, v2Bin);
    assert.deepEqual(probeRes.detectedPlatforms, ["android"]);
    assert.deepEqual(probeRes.vault, { ascKey: false, appleTeamId: false, gplayJson: true });
    const p = probeRes.probe as Record<string, unknown>;
    assert.equal(p.version, 2);
    assert.equal(p.paseoHome, paseoHome);
    assert.equal(p.hasHomebrewPath, true);
    assert.deepEqual(p.argv, ["probe", "--project", repoDir]);
  }
  assert.ok(readStoreReleaseRequest(stateDir, project.slug) !== undefined, "probe must NOT consume on-request pending request");
});

test("storeReleaseProject runs stage/submit/resume asynchronously, records Ledger events, writes back Day-0 keystore, wakes Lead, and classifies failures", async (t) => {
  const dir = makeTempDir("store-release-async-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-STORE");
  await factory.accept({ task: "T-STORE", attempt: 1, accepted_by: "lead" });

  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });

  // Configure bare remote Vault for Day-0 keystore write-back
  const bareVault = join(dir, "vault.git");
  execFileSync("git", ["init", "--bare", bareVault], { stdio: "pipe" });
  const seedClone = join(dir, "seed-vault");
  execFileSync("git", ["clone", bareVault, seedClone], { stdio: "pipe" });
  execFileSync("git", ["-C", seedClone, "checkout", "-b", "main"], { stdio: "pipe" });
  writeFileSync(join(seedClone, "README.md"), "# Vault\n");
  execFileSync("git", ["-C", seedClone, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", seedClone, "-c", "user.name=Test", "-c", "user.email=t@test.invalid", "commit", "-m", "init"], { stdio: "pipe" });
  execFileSync("git", ["-C", seedClone, "push", "-u", "origin", "main"], { stdio: "pipe" });
  saveVaultConfig(paseoHome, { repo: bareVault, branch: "main", nodeId: "test-node" });

  const createdKeystorePath = join(paseoHome, "release-lab", "keystores", project.slug, "release.keystore");
  mkdirSync(join(paseoHome, "release-lab", "keystores", project.slug), { recursive: true });
  writeFileSync(createdKeystorePath, "FAKE_KEYSTORE_BYTES");
  writeFileSync(
    join(paseoHome, "release-lab", "keystores", project.slug, "keystore.properties"),
    "storePassword=synthpass\nkeyPassword=synthpass\nkeyAlias=upload\n",
  );

  const notifications: Array<{ slug: string; text: string }> = [];
  const listPlugins = async () => ({ ok: false as const, reason: "daemon offline" });

  // 1. auto-staging eligibility + completed + Day-0 keystore write-back
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });
  const calls: string[][] = [];
  const stageRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    notifyLead: (n) => { notifications.push(n); },
    runner: async (call) => {
      calls.push([...call.args]);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "run-stage-1",
          playbook: "stage-release",
          projectSlug: project.slug,
          projectRoot: repoDir,
          platforms: ["android", "ios"],
          status: "completed",
          phases: [
            {
              id: "phase-2-day0-and-signing",
              state: "green",
              output: {
                mode: "day0",
                keystoreCreated: true,
                keystore: { path: createdKeystorePath, alias: "upload", sha1: "AA", sha256: "BB", created: true },
              },
            },
          ],
        }),
        stderr: "",
      };
    },
  });
  assert.equal(stageRes.ok, true);
  if (stageRes.ok && "settled" in stageRes) {
    assert.equal(stageRes.started, true);
    await stageRes.settled;
  }
  assert.deepEqual(calls[0], ["run", "--playbook", "stage-release", "--project", repoDir, "--slug", project.slug]);
  assert.ok(factory.ledger.events.some((e) => e.event === "store_release_started" && e.action === "stage"));
  assert.ok(factory.ledger.events.some((e) => e.event === "store_release_completed" && e.runId === "run-stage-1"));
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]!.text, /Store release completed/);
  assert.ok(existsSync(join(paseoHome, "vault-runtime", "secrets", "apps", "mobile-app", "release.keystore")), notifications[0]!.text);

  // 2. Hole pause + resume refusal without production approval + resume with production approval (on-request consumed)
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging" });
  const pausedRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-hole-1",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-7-final-gate", state: "paused-hole", hole: "final-release-approval" }],
        pausedAtHole: {
          phase: "phase-7-final-gate",
          kind: "final-release-approval",
          payload: { version: "1.0.0" },
          resolutionSpec: { kind: "final-release-approval", type: "object" },
        },
      }),
      stderr: "",
    }),
  });
  assert.equal(pausedRes.ok, true, JSON.stringify(pausedRes));
  if (pausedRes.ok && "settled" in pausedRes) await pausedRes.settled;
  assert.ok(factory.ledger.events.some((e) => e.event === "store_release_paused" && e.runId === "run-hole-1" && e.holeKind === "final-release-approval"));
  assert.match(notifications[1]!.text, /paused at Hole.*final-release-approval/);

  // Persist run record on disk so resume sees holeKind = final-release-approval
  mkdirSync(join(paseoHome, "release-lab", "runs"), { recursive: true });
  writeFileSync(
    join(paseoHome, "release-lab", "runs", "run-hole-1.json"),
    JSON.stringify({
      id: "run-hole-1",
      playbook: "stage-release",
      projectSlug: project.slug,
      projectRoot: repoDir,
      platforms: ["android", "ios"],
      status: "paused-hole",
      phases: [{ id: "phase-7-final-gate", state: "paused-hole", hole: { kind: "final-release-approval", pausedAt: 1000 } }],
    }),
  );

  const deniedResume = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "resume",
    runId: "run-hole-1",
    resolution: { approved: true },
    listPlugins,
  });
  assert.equal(deniedResume.ok, false);
  if (!deniedResume.ok) assert.equal(deniedResume.code, "production-approval-required");

  // Grant production approval via StoreReleaseRequest and resume
  setStoreReleaseRequest(stateDir, project.slug, {
    target: "production",
    resumeRunId: "run-hole-1",
    resolution: { approved: true },
  });
  const okResume = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "resume",
    listPlugins,
    notifyLead: (n) => { notifications.push(n); },
    runner: async (call) => {
      calls.push([...call.args]);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "run-hole-1", status: "completed", platforms: ["android", "ios"], phases: [] }),
        stderr: "",
      };
    },
  });
  assert.equal(okResume.ok, true);
  if (okResume.ok && "settled" in okResume) await okResume.settled;
  assert.deepEqual(calls[1], ["resume", "--run", "run-hole-1", "--resolution", JSON.stringify({ approved: true })]);
  assert.equal(readStoreReleaseRequest(stateDir, project.slug), undefined, "completed resume in on-request mode consumes pending request");

  // 3. Failure classifications: app-repo keeps request for retry; tool-bug records upstreamIssuePath and halts
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging" });
  const appRepoFail = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-fail-app",
        status: "failed",
        error: "Gradle compile failed",
        failure: {
          failureClass: "app-repo",
          platform: "android",
          phase: "phase-4-build",
          code: "gradle-compile-error",
          message: "Missing dependency in build.gradle",
          logTail: "FAILURE: Build failed with an exception.",
        },
        phases: [],
      }),
      stderr: "",
    }),
  });
  assert.equal(appRepoFail.ok, true);
  if (appRepoFail.ok && "settled" in appRepoFail) await appRepoFail.settled;
  assert.ok(readStoreReleaseRequest(stateDir, project.slug) !== undefined, "app-repo failure preserves on-request for bounded repair retry");
  assert.ok(factory.ledger.events.some((e) => e.event === "store_release_failed" && e.failureClass === "app-repo" && e.code === "gradle-compile-error"));
  assert.match(notifications[3]!.text, /failureClass=app-repo/);
  assert.match(notifications[3]!.text, /max 2 repair attempts/);

  const toolBugFail = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 1,
      stdout: "",
      stderr: JSON.stringify({
        ok: false,
        error: "ASC schema changed",
        failure: {
          failureClass: "tool-bug",
          platform: "ios",
          phase: "phase-5-upload",
          code: "asc-schema-drift",
          message: "Unexpected ASC API response",
          upstreamIssuePath: "/tmp/upstream-issues/01-asc-schema.md",
        },
      }),
    }),
  });
  assert.equal(toolBugFail.ok, true);
  if (toolBugFail.ok && "settled" in toolBugFail) await toolBugFail.settled;
  assert.ok(factory.ledger.events.some((e) => e.event === "store_release_failed" && e.failureClass === "tool-bug" && e.upstreamIssuePath === "/tmp/upstream-issues/01-asc-schema.md"));
  assert.match(notifications[4]!.text, /failureClass=tool-bug/);
  assert.match(notifications[4]!.text, /Upstream issue: \/tmp\/upstream-issues\/01-asc-schema\.md/);
  assert.match(notifications[4]!.text, /halt immediately/i);

  // 4. submit maps to submit-production --project <dir> --slug <slug> [--run <id>] --approve
  setStoreReleaseRequest(stateDir, project.slug, { target: "production" });
  const submitRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "submit",
    runId: "run-stage-1",
    listPlugins,
    notifyLead: (n) => { notifications.push(n); },
    runner: async (call) => {
      calls.push([...call.args]);
      return { exitCode: 0, stdout: JSON.stringify({ id: "run-stage-1", status: "completed", platforms: ["android", "ios"], phases: [] }), stderr: "" };
    },
  });
  assert.equal(submitRes.ok, true);
  if (submitRes.ok && "settled" in submitRes) await submitRes.settled;
  assert.deepEqual(calls[2], ["submit-production", "--project", repoDir, "--slug", project.slug, "--run", "run-stage-1", "--approve"]);
});

test("recordStoreNote enforces <= 120-line lessons.md cap, writes 0o400 to vault-runtime/store-memory, syncs to bare Vault, and leaves project-root clean", async (t) => {
  const dir = makeTempDir("store-note-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const repoDir = makeMobileRepo(dir, ["android"]);

  const bareVault = join(dir, "vault.git");
  execFileSync("git", ["init", "--bare", bareVault], { stdio: "pipe" });
  const seedClone = join(dir, "seed-vault");
  execFileSync("git", ["clone", bareVault, seedClone], { stdio: "pipe" });
  execFileSync("git", ["-C", seedClone, "checkout", "-b", "main"], { stdio: "pipe" });
  writeFileSync(join(seedClone, "README.md"), "# Vault\n");
  execFileSync("git", ["-C", seedClone, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", seedClone, "-c", "user.name=Test", "-c", "user.email=t@test.invalid", "commit", "-m", "init"], { stdio: "pipe" });
  execFileSync("git", ["-C", seedClone, "push", "-u", "origin", "main"], { stdio: "pipe" });
  saveVaultConfig(paseoHome, { repo: bareVault, branch: "main", nodeId: "test-node" });

  // Over-limit lessons.md (>120 lines) is refused cleanly
  const over121 = Array.from({ length: 121 }, (_, i) => `line ${i + 1}`).join("\n");
  const refused = await recordStoreNote({
    paseoHome,
    target: "lessons",
    content: over121,
    projectRoot: repoDir,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "store-notebook-limit-exceeded");

  // Valid lessons.md writes 0o400 and syncs to Vault
  const lessonsContent = "# Store Lessons\n\n| ID | Platform | Cause | Prevention |\n| --- | --- | --- | --- |\n| L-1 | ios | Missing privacy manifest | Add PrivacyInfo.xcprivacy |\n";
  const lessonsOk = await recordStoreNote({
    paseoHome,
    target: "lessons",
    content: lessonsContent,
    projectRoot: repoDir,
  });
  assert.equal(lessonsOk.ok, true);
  if (lessonsOk.ok) {
    assert.equal(lessonsOk.synced, true);
    assert.equal(lessonsOk.pushed, true);
    assert.equal(readFileSync(lessonsOk.path, "utf8"), lessonsContent);
    assert.equal(statSync(lessonsOk.path).mode & 0o222, 0);
  }

  // Per-app card writes 0o400 and syncs to Vault without dirtying repoDir
  const appContent = "# Synth App\n\n- Rejected 1.0.1 for demo login missing\n";
  const appOk = await recordStoreNote({
    paseoHome,
    target: "app",
    appKey: "synth-app",
    content: appContent,
    projectRoot: repoDir,
  });
  assert.equal(appOk.ok, true);
  if (appOk.ok) {
    assert.equal(appOk.synced, true);
    assert.equal(appOk.pushed, true);
    assert.equal(readFileSync(appOk.path, "utf8"), appContent);
    assert.equal(statSync(appOk.path).mode & 0o222, 0);
  }

  // Verify repoDir has zero untracked/modified files
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim(), "");
});

test("releaseProject and Spool release reply signal storeReleaseAutoStaging when Store release mode is auto-staging on a mobile project", async (t) => {
  const dir = makeTempDir("store-auto-staging-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");

  const mobileRepo = makeMobileRepo(dir, ["android"]);
  const nonMobileRepo = join(dir, "plain-lib");
  mkdirSync(nonMobileRepo, { recursive: true });
  writeFileSync(join(nonMobileRepo, "README.md"), "# Plain\n");
  gitCommitAll(nonMobileRepo);

  const setupRepo = async (repoRoot: string, bareName: string, version: string) => {
    const bare = join(dir, bareName);
    execFileSync("git", ["branch", "-M", "main"], { cwd: repoRoot, stdio: "pipe" });
    execFileSync("git", ["init", "--bare", bare], { stdio: "pipe" });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: repoRoot, stdio: "pipe" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repoRoot, stdio: "pipe" });
    const proj = ensureProjectRegistered(stateDir, repoRoot);
    assert.ok(proj.ok);
    const factory = createFactory({ stateDir: join(stateDir, "projects", proj.slug) });
    t.after(() => factory.history.stop());
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    factory.setContract({ task: "T-1", workspace: repoRoot, gate: "true", artifact: "README.md" });
    factory.ledger.append({ event: "claim_reported", task: "T-1", attempt: 1, sha });
    factory.ledger.append({ event: "gate_started", task: "T-1", attempt: 1, cmd: "true" });
    factory.ledger.append({ event: "gate_finished", task: "T-1", attempt: 1, exit: 0, verdict: "green", note: "ok", sha });
    factory.ledger.append({ event: "report_written", task: "T-1", attempt: 1, path: "report-T-1-1.md" });
    await factory.accept({ task: "T-1", attempt: 1, accepted_by: "lead" });
    setProjectReleaseSettings(stateDir, proj.slug, { mode: "auto", branch: "main" });
    const fakeVaultRunner = async (call: { command: string; args: readonly string[]; cwd?: string }) => {
      if (call.command === "gh" && call.args[0] === "release" && call.args[1] === "view") {
        throw new Error("release not found");
      }
      if (call.command === "gh" && call.args[0] === "release" && call.args[1] === "create") {
        return Buffer.from(`https://github.com/owner/app/releases/tag/v${version}\n`);
      }
      return execFileSync(call.command, [...call.args], { cwd: call.cwd, stdio: ["ignore", "pipe", "pipe"] });
    };
    return { slug: proj.slug, factory, fakeVaultRunner };
  };

  const mob = await setupRepo(mobileRepo, "mob-origin.git", "1.0.0");
  setProjectStoreReleaseSettings(stateDir, mob.slug, { mode: "auto-staging" });

  const mobRes = await releaseProject({
    factory: mob.factory,
    stateDir,
    projectSlug: mob.slug,
    projectRoot: mobileRepo,
    version: "1.0.0",
    runner: mob.fakeVaultRunner,
  });
  assert.equal(mobRes.ok, true);
  if (mobRes.ok) {
    assert.equal(mobRes.storeReleaseAutoStaging, true);
  }

  // Spool reply also carries the auto-staging follow-up hint after a new landed wave
  writeFileSync(join(mobileRepo, "feature.txt"), "v1.0.1\n");
  const nextSha = gitCommitAll(mobileRepo, "feat: v1.0.1");
  mob.factory.setContract({ task: "T-2", workspace: mobileRepo, gate: "true", artifact: "README.md" });
  mob.factory.ledger.append({ event: "claim_reported", task: "T-2", attempt: 1, sha: nextSha });
  mob.factory.ledger.append({ event: "gate_started", task: "T-2", attempt: 1, cmd: "true" });
  mob.factory.ledger.append({ event: "gate_finished", task: "T-2", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: nextSha });
  mob.factory.ledger.append({ event: "report_written", task: "T-2", attempt: 1, path: "report-T-2-1.md" });
  await mob.factory.accept({ task: "T-2", attempt: 1, accepted_by: "lead" });
  const registry = createFactoryRegistry({ stateDir });
  t.after(() => registry.stop());
  const spoolMob = await handleSpoolRequest(
    registry.root,
    { id: "rel-mob-2", kind: "release", version: "1.0.1", workspace: mobileRepo, projectSlug: mob.slug, seat: "lead" },
    { home: paseoHome, vaultRunner: mob.fakeVaultRunner },
    registry,
  );
  assert.equal(spoolMob.ok, true);
  if (spoolMob.ok) {
    assert.equal((spoolMob as { storeReleaseAutoStaging?: boolean }).storeReleaseAutoStaging, true);
    assert.match(spoolMob.summary ?? "", /auto-staging.*lead_store_release/i);
    assert.match(spoolMob.summary ?? "", /lead_record_store_note/);
    assert.match(spoolMob.summary ?? "", /app-repo/);
    assert.match(spoolMob.summary ?? "", /tool-bug|account-policy/);
    assert.match(spoolMob.summary ?? "", /Console handoff guide/);
  }

  // Non-mobile project even with auto-staging stays clean (no storeReleaseAutoStaging)
  const plain = await setupRepo(nonMobileRepo, "plain-origin.git", "1.0.0");
  setProjectStoreReleaseSettings(stateDir, plain.slug, { mode: "auto-staging" });
  const plainRes = await releaseProject({
    factory: plain.factory,
    stateDir,
    projectSlug: plain.slug,
    projectRoot: nonMobileRepo,
    version: "1.0.0",
    runner: plain.fakeVaultRunner,
  });
  assert.equal(plainRes.ok, true);
  if (plainRes.ok) {
    assert.equal(plainRes.storeReleaseAutoStaging, undefined);
  }
});

test("C1: on-request target=production preserves pending request across stage until submit completes", async (t) => {
  const dir = makeTempDir("store-release-c1-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-C1");
  await factory.accept({ task: "T-C1", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });

  const listPlugins = async () => ({ ok: false as const, reason: "offline" });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "production" });

  // Stage completes but MUST keep pending target=production request for follow-up submit
  const stageRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: "run-prod-stage", status: "completed", platforms: ["android", "ios"], phases: [] }),
      stderr: "",
    }),
  });
  assert.equal(stageRes.ok, true);
  if (stageRes.ok && "settled" in stageRes) await stageRes.settled;
  assert.equal(
    readStoreReleaseRequest(stateDir, project.slug)?.target,
    "production",
    "stage completion in on-request mode must preserve target=production for follow-up submit",
  );

  // Follow-up submit passes on-request + production gates and clears request on completion
  const submitRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "submit",
    runId: "run-prod-stage",
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: "run-prod-stage", status: "completed", platforms: ["android", "ios"], phases: [] }),
      stderr: "",
    }),
  });
  assert.equal(submitRes.ok, true, JSON.stringify(submitRes));
  if (submitRes.ok && "settled" in submitRes) await submitRes.settled;
  assert.equal(readStoreReleaseRequest(stateDir, project.slug), undefined, "submit completion consumes pending production request");

  // Staging request still clears on stage completion
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging" });
  const stagingRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: "run-staging-only", status: "completed", platforms: ["android"], phases: [] }),
      stderr: "",
    }),
  });
  assert.equal(stagingRes.ok, true);
  if (stagingRes.ok && "settled" in stagingRes) await stagingRes.settled;
  assert.equal(readStoreReleaseRequest(stateDir, project.slug), undefined, "stage completion consumes staging request");
});

test("C2: day0-store-init paused-hole extracts keystore from pausedAtHole.payload and writes it back to Vault", async (t) => {
  const dir = makeTempDir("store-release-c2-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-C2");
  await factory.accept({ task: "T-C2", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, { GPLAY_KEY_PATH: "/tmp/synth-gplay.json" });

  const bareVault = join(dir, "vault.git");
  execFileSync("git", ["init", "--bare", bareVault], { stdio: "pipe" });
  const seedClone = join(dir, "seed-vault");
  execFileSync("git", ["clone", bareVault, seedClone], { stdio: "pipe" });
  execFileSync("git", ["-C", seedClone, "checkout", "-b", "main"], { stdio: "pipe" });
  writeFileSync(join(seedClone, "README.md"), "# Vault\n");
  execFileSync("git", ["-C", seedClone, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", seedClone, "-c", "user.name=Test", "-c", "user.email=t@test.invalid", "commit", "-m", "init"], { stdio: "pipe" });
  execFileSync("git", ["-C", seedClone, "push", "-u", "origin", "main"], { stdio: "pipe" });
  saveVaultConfig(paseoHome, { repo: bareVault, branch: "main", nodeId: "test-node" });

  const createdKeystorePath = join(paseoHome, "release-lab", "keystores", project.slug, "release.keystore");
  mkdirSync(join(paseoHome, "release-lab", "keystores", project.slug), { recursive: true });
  writeFileSync(createdKeystorePath, "DAY0_PAUSED_KEYSTORE_BYTES");
  writeFileSync(
    join(paseoHome, "release-lab", "keystores", project.slug, "keystore.properties"),
    "storePassword=synthpass\nkeyPassword=synthpass\nkeyAlias=upload\n",
  );

  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });
  const notifications: Array<{ slug: string; text: string }> = [];
  const res = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-day0-hole",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-2-day0-and-signing", state: "paused-hole", hole: "day0-store-init" }],
        pausedAtHole: {
          phase: "phase-2-day0-and-signing",
          kind: "day0-store-init",
          payload: {
            keystoreCreated: true,
            keystore: { path: createdKeystorePath, alias: "upload", created: true },
          },
        },
      }),
      stderr: "",
    }),
  });
  assert.equal(res.ok, true);
  if (res.ok && "settled" in res) await res.settled;
  assert.ok(existsSync(join(paseoHome, "vault-runtime", "secrets", "apps", "mobile-app", "release.keystore")));
  assert.match(notifications[0]?.text ?? "", /Vault write-back:/);
});

test("A1: buildCliArgs forwards explicit --platforms filter for probe, stage, and submit", async (t) => {
  const dir = makeTempDir("store-release-a1-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-A1");
  await factory.accept({ task: "T-A1", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "production", platforms: ["android", "ios"] });

  const recordedArgs: string[][] = [];
  const listPlugins = async () => ({ ok: false as const, reason: "offline" });
  const runner = async (call: { args: readonly string[] }) => {
    recordedArgs.push([...call.args]);
    return { exitCode: 0, stdout: JSON.stringify({ id: "run-a1", status: "completed", platforms: ["android"], phases: [] }), stderr: "" };
  };

  await storeReleaseProject({ factory, stateDir, paseoHome, projectSlug: project.slug, projectRoot: repoDir, action: "probe", platforms: ["android"], listPlugins, runner });
  const stageRes = await storeReleaseProject({ factory, stateDir, paseoHome, projectSlug: project.slug, projectRoot: repoDir, action: "stage", platforms: ["android", "ios"], listPlugins, runner });
  if (stageRes.ok && "settled" in stageRes) await stageRes.settled;
  const submitRes = await storeReleaseProject({ factory, stateDir, paseoHome, projectSlug: project.slug, projectRoot: repoDir, action: "submit", platforms: ["android"], runId: "run-a1", listPlugins, runner });
  if (submitRes.ok && "settled" in submitRes) await submitRes.settled;

  assert.deepEqual(recordedArgs[0], ["probe", "--project", repoDir, "--platforms", "android"]);
  assert.deepEqual(recordedArgs[1], ["run", "--playbook", "stage-release", "--project", repoDir, "--slug", project.slug, "--platforms", "android,ios"]);
  assert.deepEqual(recordedArgs[2], ["submit-production", "--project", repoDir, "--slug", project.slug, "--run", "run-a1", "--platforms", "android", "--approve"]);

  // When caller omits platforms, buildCliArgs inherits pendingRequest.platforms
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android"] });
  const inheritedRes = await storeReleaseProject({ factory, stateDir, paseoHome, projectSlug: project.slug, projectRoot: repoDir, action: "stage", listPlugins, runner });
  if (inheritedRes.ok && "settled" in inheritedRes) await inheritedRes.settled;
  assert.deepEqual(recordedArgs[3], ["run", "--playbook", "stage-release", "--project", repoDir, "--slug", project.slug, "--platforms", "android"]);
});

test("paused-hole with consoleGuide formats lossless guide into Lead wakeup and keeps ledger compact while preserving legacy fallback", async (t) => {
  const dir = makeTempDir("store-release-console-guide-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-GUIDE");
  await factory.accept({ task: "T-GUIDE", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android", "ios"] });

  const guidePath = join(repoDir, ".store-release", "day0-kit", "CONSOLE_GUIDE.md");
  const day0KitPath = join(repoDir, ".store-release", "day0-kit", "listing-copy.json");
  const listPlugins = async () => ({ ok: false as const, reason: "offline" });
  const notifications: Array<{ slug: string; text: string }> = [];

  const guidedRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-guide-1",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-2-day0-and-signing", state: "paused-hole", hole: "day0-store-init" }],
        pausedAtHole: {
          phase: "phase-2-day0-and-signing",
          kind: "day0-store-init",
          resolutionSpec: { kind: "day0-store-init", type: "object", properties: { completed: "boolean" } },
          payload: {
            platforms: ["android", "ios"],
            bundleId: "com.example.demoapp",
            packageName: "com.example.demoapp",
            consoleGuidePath: guidePath,
            day0KitPath,
            consoleGuide: {
              version: "2026-11",
              consoleGuideVersion: "2026-11",
              generatedAt: "2026-11-22T00:00:00.000Z",
              appName: "Demo App",
              slug: "demo-app",
              platforms: ["android", "ios"],
              completedByApi: [
                {
                  id: "ios-bundle-id",
                  platform: "ios",
                  label: "Apple Bundle ID registered",
                  detail: "com.example.demoapp created with push capability",
                },
              ],
              antiRejectionWarnings: [
                {
                  id: "warn-data-safety",
                  platform: "android",
                  title: "Data Safety must match SDKs",
                  lesson: "Declare crash telemetry if Crashlytics is bundled.",
                  matchedTraits: ["crashlytics"],
                },
              ],
              sections: [
                {
                  id: "android-play",
                  platform: "android",
                  title: "Google Play Console Setup",
                  steps: [
                    {
                      id: "gplay-create",
                      order: 1,
                      title: "Create Android app",
                      menuPath: "All apps -> Create app",
                      url: "https://console.example.invalid/play/create",
                      instructions: ["Enter exact app name and select Free."],
                      copyFields: [{ id: "pkg", label: "Package name", value: "com.example.demoapp" }],
                      answers: [
                        {
                          question: "Does your app contain ads?",
                          answer: "No",
                          reason: "No ad SDK detected",
                        },
                      ],
                    },
                  ],
                },
                {
                  id: "shared-legal",
                  platform: "shared",
                  title: "Legal Pages",
                  steps: [
                    {
                      id: "legal-host",
                      order: 1,
                      title: "Host privacy policy",
                      menuPath: "Store Listing -> Privacy Policy URL",
                      instructions: ["Publish generated HTML to HTTPS URL."],
                      copyFields: [{ id: "pp", label: "Privacy Policy URL", value: "https://example.invalid/privacy" }],
                    },
                  ],
                },
              ],
            },
          },
        },
      }),
      stderr: "",
    }),
  });

  assert.equal(guidedRes.ok, true);
  assert.ok("settled" in guidedRes);
  const guidedOutcome = await guidedRes.settled;
  assert.deepEqual(guidedOutcome, {
    status: "paused-hole",
    runId: "run-guide-1",
    holeKind: "day0-store-init",
    phase: "phase-2-day0-and-signing",
    hasConsoleGuide: true,
    guidePath,
  });

  const wakeupText = notifications[0]?.text ?? "";
  assert.match(wakeupText, /Console handoff guide/i);
  assert.match(wakeupText, /2026-11/);
  assert.match(wakeupText, /Data Safety must match SDKs/);
  assert.match(wakeupText, /Declare crash telemetry if Crashlytics is bundled\./);
  assert.match(wakeupText, /crashlytics/);
  assert.match(wakeupText, /Apple Bundle ID registered/);
  assert.match(wakeupText, /com\.example\.demoapp created with push capability/);
  assert.match(wakeupText, /Google Play Console Setup/);
  assert.match(wakeupText, /1\. Create Android app/);
  assert.match(wakeupText, /All apps -> Create app/);
  assert.match(wakeupText, /https:\/\/console\.example\.invalid\/play\/create/);
  assert.match(wakeupText, /Package name.*com\.example\.demoapp/);
  assert.match(wakeupText, /Does your app contain ads\?/);
  assert.match(wakeupText, /No ad SDK detected/);
  assert.match(wakeupText, /1\. Host privacy policy/);
  assert.match(wakeupText, /https:\/\/example\.invalid\/privacy/);
  assert.ok(wakeupText.includes(guidePath), "wakeup includes CONSOLE_GUIDE.md path");
  assert.ok(wakeupText.includes(day0KitPath), "wakeup includes day0KitPath");
  assert.doesNotMatch(wakeupText, /^Payload: \{"platforms"/m, "does not dump raw JSON payload when consoleGuide is formatted");

  const pausedEvent = factory.ledger.events.find(
    (e) => e.event === "store_release_paused" && e.runId === "run-guide-1",
  );
  assert.ok(pausedEvent !== undefined && pausedEvent.event === "store_release_paused");
  assert.equal(pausedEvent.holeKind, "day0-store-init");
  assert.equal(pausedEvent.phase, "phase-2-day0-and-signing");
  assert.equal(pausedEvent.hasConsoleGuide, true);
  assert.equal(pausedEvent.guidePath, guidePath);
  const serializedPaused = JSON.stringify(pausedEvent);
  assert.ok(serializedPaused.length < 512, `store_release_paused must remain compact, got ${serializedPaused.length} chars`);
  assert.doesNotMatch(serializedPaused, /Data Safety must match SDKs/);
  assert.doesNotMatch(serializedPaused, /console\.example\.invalid/);

  // Legacy run without consoleGuide preserves minimal summary + omitted guide metadata
  const legacyRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-legacy-1",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-4-pricing", state: "paused-hole", hole: "price-conflict" }],
        pausedAtHole: {
          phase: "phase-4-pricing",
          kind: "price-conflict",
          payload: { packageName: "com.example.demoapp", conflicts: ["tier-mismatch"] },
        },
      }),
      stderr: "",
    }),
  });
  assert.equal(legacyRes.ok, true);
  assert.ok("settled" in legacyRes);
  const legacyOutcome = await legacyRes.settled;
  assert.deepEqual(legacyOutcome, {
    status: "paused-hole",
    runId: "run-legacy-1",
    holeKind: "price-conflict",
    phase: "phase-4-pricing",
    hasConsoleGuide: false,
  });
  assert.match(notifications[1]?.text ?? "", /Payload: \{"packageName":"com\.example\.demoapp"/);
  const legacyEvent = factory.ledger.events.find((e) => e.event === "store_release_paused" && e.runId === "run-legacy-1");
  assert.ok(legacyEvent !== undefined && legacyEvent.event === "store_release_paused");
  assert.equal(legacyEvent.hasConsoleGuide, undefined);
  assert.equal(legacyEvent.guidePath, undefined);
});

test("paused-hole with consoleGuide preserves sibling payload context while omitting consoleGuide and consoleChecklist", async (t) => {
  const dir = makeTempDir("store-release-sibling-payload-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-SIBLING");
  await factory.accept({ task: "T-SIBLING", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const listPlugins = async () => ({ ok: false as const, reason: "offline" });
  const notifications: Array<{ slug: string; text: string }> = [];

  const withSiblingsRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-final-approval",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-7-final-gate", state: "paused-hole", hole: "final-release-approval" }],
        pausedAtHole: {
          phase: "phase-7-final-gate",
          kind: "final-release-approval",
          payload: {
            readiness: { android: "internal-uploaded", ios: "testflight-valid" },
            missingInputs: ["privacyPolicyUrl"],
            legalPages: { mode: "day0-kit", manualHostingRequired: true },
            consoleChecklist: ["redundant legacy checklist item"],
            consoleGuide: {
              consoleGuideVersion: "2026-11",
              appName: "Demo App",
              platforms: ["android", "ios"],
              completedByApi: [],
              antiRejectionWarnings: [],
              sections: [
                {
                  id: "final",
                  platform: "shared",
                  title: "Final Approval",
                  steps: [
                    {
                      id: "approve-prod",
                      order: 1,
                      title: "Approve production release",
                      menuPath: "App Review -> Submit",
                      instructions: ["Confirm readiness and reply to submit."],
                      copyFields: [],
                    },
                  ],
                },
              ],
            },
          },
        },
      }),
      stderr: "",
    }),
  });
  assert.equal(withSiblingsRes.ok, true);
  if (withSiblingsRes.ok && "settled" in withSiblingsRes) await withSiblingsRes.settled;

  const withSiblingsText = notifications[0]?.text ?? "";
  assert.match(withSiblingsText, /^Payload context: /m);
  const contextLine = withSiblingsText.split("\n").find((l) => l.startsWith("Payload context: ")) ?? "";
  const parsedContext = JSON.parse(contextLine.slice("Payload context: ".length)) as Record<string, unknown>;
  assert.deepEqual(parsedContext, {
    readiness: { android: "internal-uploaded", ios: "testflight-valid" },
    missingInputs: ["privacyPolicyUrl"],
    legalPages: { mode: "day0-kit", manualHostingRequired: true },
  });

  // When payload only has consoleGuide + consoleChecklist, Payload context line is omitted
  const onlyGuideRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-guide-only",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-2-day0-and-signing", state: "paused-hole", hole: "day0-store-init" }],
        pausedAtHole: {
          phase: "phase-2-day0-and-signing",
          kind: "day0-store-init",
          payload: {
            consoleChecklist: ["legacy checklist"],
            consoleGuide: {
              consoleGuideVersion: "2026-11",
              sections: [],
            },
          },
        },
      }),
      stderr: "",
    }),
  });
  assert.equal(onlyGuideRes.ok, true);
  if (onlyGuideRes.ok && "settled" in onlyGuideRes) await onlyGuideRes.settled;
  assert.doesNotMatch(notifications[1]?.text ?? "", /^Payload context:/m);
});

test("paused-hole with oversized consoleGuide bounds digest cleanly on a line boundary and points to full guide", async (t) => {
  const dir = makeTempDir("store-release-guide-bound-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-BOUND");
  await factory.accept({ task: "T-BOUND", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, { GPLAY_KEY_PATH: "/tmp/synth-gplay.json" });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const guidePath = join(repoDir, ".store-release", "day0-kit", "CONSOLE_GUIDE.md");
  const manySteps = Array.from({ length: 120 }, (_, i) => ({
    id: `step-${i + 1}`,
    order: i + 1,
    title: `Configure Play Console section ${i + 1}`,
    menuPath: `Policy -> Section ${i + 1}`,
    url: `https://console.example.invalid/play/step-${i + 1}`,
    instructions: [
      `Enter deterministic synthetic value-${i + 1} for compliance checklist line item ${i + 1} and save.`,
    ],
    copyFields: [{ id: `f-${i + 1}`, label: `Field ${i + 1}`, value: `synthetic-copy-value-${i + 1}` }],
  }));

  const notifications: Array<{ slug: string; text: string }> = [];
  const makeOversizedRunner = (includeGuidePath: boolean) => async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      id: includeGuidePath ? "run-bound-with-path" : "run-bound-no-path",
      playbook: "stage-release",
      status: "paused-hole",
      phases: [{ id: "phase-2-day0-and-signing", state: "paused-hole", hole: "day0-store-init" }],
      pausedAtHole: {
        phase: "phase-2-day0-and-signing",
        kind: "day0-store-init",
        payload: {
          ...(includeGuidePath ? { consoleGuidePath: guidePath } : {}),
          consoleGuide: {
            consoleGuideVersion: "2026-11",
            appName: "Oversized Demo App",
            platforms: ["android"],
            completedByApi: [],
            antiRejectionWarnings: [],
            sections: [
              {
                id: "android-play",
                platform: "android",
                title: "Google Play Console Setup",
                steps: manySteps,
              },
            ],
          },
        },
      },
    }),
    stderr: "",
  });

  const withPathRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: makeOversizedRunner(true),
  });
  assert.equal(withPathRes.ok, true);
  if (withPathRes.ok && "settled" in withPathRes) await withPathRes.settled;

  const textWithPath = notifications[0]?.text ?? "";
  const linesWithPath = textWithPath.split("\n");
  const digestStart = linesWithPath.findIndex((l) => l.startsWith("## Console handoff guide"));
  const digestEnd = linesWithPath.findIndex((l) => l.startsWith("Payload context: ") || l.startsWith("Next: "));
  assert.ok(digestStart >= 0 && digestEnd > digestStart);
  const digestWithPath = linesWithPath.slice(digestStart, digestEnd).join("\n");
  assert.ok(digestWithPath.length <= 16000, `expected digest <= 16000 chars, got ${digestWithPath.length}`);
  assert.match(digestWithPath, /^## Console handoff guide \(version 2026-11\)/);
  assert.ok(digestWithPath.includes(`- CONSOLE_GUIDE.md: ${guidePath}`));
  assert.match(digestWithPath, new RegExp(`truncated.*${guidePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i"));
  // Clean line boundary: the line right before the truncation notice must be a complete step/field line, never cut mid-line
  const noticeLineIdx = linesWithPath.findIndex((l) => /truncated/i.test(l));
  assert.ok(noticeLineIdx > digestStart);
  const lineBeforeNotice = linesWithPath[noticeLineIdx - 1] ?? "";
  assert.match(lineBeforeNotice, /(?:[Ss]ection \d+|step-\d+|save\.|Copy values:|synthetic-copy-value-\d+)$/);

  // Without guidePath, truncation notice falls back to "CONSOLE_GUIDE.md"
  const noPathRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: makeOversizedRunner(false),
  });
  assert.equal(noPathRes.ok, true);
  if (noPathRes.ok && "settled" in noPathRes) await noPathRes.settled;

  const textNoPath = notifications[1]?.text ?? "";
  const linesNoPath = textNoPath.split("\n");
  const digestNoPath = linesNoPath
    .slice(
      linesNoPath.findIndex((l) => l.startsWith("## Console handoff guide")),
      linesNoPath.findIndex((l) => l.startsWith("Next: ")),
    )
    .join("\n");
  assert.ok(digestNoPath.length <= 16000, `expected digest <= 16000 chars, got ${digestNoPath.length}`);
  assert.match(digestNoPath, /truncated.*CONSOLE_GUIDE\.md/i);
});

test("paused-hole Update release without consoleGuide formats reviewPreflight, deduplicates antiRejectionWarnings, omits raw Payload, and emits tailored Next", async (t) => {
  const dir = makeTempDir("store-release-preflight-update-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-PREFLIGHT-UPD");
  await factory.accept({ task: "T-PREFLIGHT-UPD", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const notifications: Array<{ slug: string; text: string }> = [];
  const res = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-update-preflight-1",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-7-final-release-gate", state: "paused-hole", hole: "final-release-approval" }],
        pausedAtHole: {
          phase: "phase-7-final-release-gate",
          kind: "final-release-approval",
          payload: {
            readiness: { android: "internal-uploaded", ios: "testflight-valid" },
            reviewPreflight: {
              status: "warnings",
              platforms: ["ios", "android"],
              requiresRestorePurchases: true,
              restorePurchasesSources: ["manifest:non-consumable", "signal:StoreKit"],
              attestations: {
                hasUserAuth: true,
                restorePurchases: {
                  status: "supported",
                  trigger: "distinct-button",
                  surface: "PaywallScreen",
                  accessibleBeforeLogin: true,
                  verifiedBy: "reviewer",
                },
                accountDeletionMethod: "in-app",
                reviewDemoAccountConfigured: true,
                privacyPolicyUrl: "https://example.invalid/privacy",
                supportUrl: "https://example.invalid/support",
              },
              blockers: [
                {
                  code: "ios-missing-demo-notes",
                  platform: "ios",
                  guideline: "2.1",
                  message: "Review notes should explain demo login.",
                  hint: "Add reviewNotes in manifest.",
                  failureClass: "app-repo",
                },
              ],
              warnings: [
                {
                  code: "ios-data-collection",
                  platform: "ios",
                  message: "Verify App Privacy labels.",
                  hint: "Check ASC App Privacy.",
                },
              ],
              antiRejectionWarnings: [
                {
                  id: "IOS-3.1.1",
                  platform: "ios",
                  title: "Restore Purchases before login",
                  lesson: "Expose distinct Restore Purchases button before login.",
                  matchedTraits: ["iaps"],
                },
              ],
            },
            antiRejectionWarnings: [
              {
                id: "IOS-3.1.1",
                platform: "ios",
                title: "Restore Purchases before login",
                lesson: "Expose distinct Restore Purchases button before login.",
                matchedTraits: ["iaps"],
              },
              {
                id: "IOS-5.1.1V",
                platform: "ios",
                title: "In-app account deletion",
                lesson: "Provide in-app account deletion when account creation exists.",
                matchedTraits: ["hasUserAuth"],
              },
            ],
          },
        },
      }),
      stderr: "",
    }),
  });

  assert.equal(res.ok, true);
  assert.ok("settled" in res);
  const settled = await res.settled;
  assert.deepEqual(settled, {
    status: "paused-hole",
    runId: "run-update-preflight-1",
    holeKind: "final-release-approval",
    phase: "phase-7-final-release-gate",
    hasConsoleGuide: false,
  });

  const text = notifications[0]?.text ?? "";
  assert.match(text, /^## Review preflight \(status: warnings\)/m);
  assert.match(text, /restorePurchases: supported/);
  assert.match(text, /surface=PaywallScreen/);
  assert.match(text, /accessibleBeforeLogin=true/);
  assert.match(text, /verifiedBy=reviewer/);
  assert.match(text, /accountDeletionMethod: in-app/);
  assert.match(text, /ios-missing-demo-notes/);
  assert.match(text, /ios-data-collection/);
  assert.match(text, /^### Anti-rejection warnings$/m);
  const matches311 = text.match(/Restore Purchases before login/g) ?? [];
  assert.equal(matches311.length, 1, "IOS-3.1.1 anti-rejection warning must be deduplicated across reviewPreflight and top-level payload");
  const matches511v = text.match(/In-app account deletion/g) ?? [];
  assert.equal(matches511v.length, 1, "IOS-5.1.1V top-level anti-rejection warning must render once");
  assert.doesNotMatch(text, /^Payload: /m, "must not emit raw Payload JSON dump");

  const contextLine = text.split("\n").find((l) => l.startsWith("Payload context: ")) ?? "";
  assert.ok(contextLine !== "", "preserves remaining sibling payload in Payload context");
  const parsedContext = JSON.parse(contextLine.slice("Payload context: ".length)) as Record<string, unknown>;
  assert.deepEqual(parsedContext, { readiness: { android: "internal-uploaded", ios: "testflight-valid" } });
  assert.equal("reviewPreflight" in parsedContext, false);
  assert.equal("antiRejectionWarnings" in parsedContext, false);

  const nextLine = text.split("\n").find((l) => l.startsWith("Next: ")) ?? "";
  assert.match(nextLine, /Review preflight/);
  assert.match(nextLine, /anti-rejection warnings/i);
  assert.match(nextLine, /verbatim/i);
  assert.match(nextLine, /runId=run-update-preflight-1/);
});

test("paused-hole Day-0 with both consoleGuide and reviewPreflight deduplicates warnings and omits guide/preflight keys from Payload context", async (t) => {
  const dir = makeTempDir("store-release-day0-both-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-DAY0-BOTH");
  await factory.accept({ task: "T-DAY0-BOTH", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const notifications: Array<{ slug: string; text: string }> = [];
  const res = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-day0-both-1",
        playbook: "full-release",
        status: "paused-hole",
        phases: [{ id: "phase-7-final-release-gate", state: "paused-hole", hole: "final-release-approval" }],
        pausedAtHole: {
          phase: "phase-7-final-release-gate",
          kind: "final-release-approval",
          payload: {
            readiness: { android: "internal-uploaded", ios: "testflight-valid" },
            consoleChecklist: ["legacy checklist"],
            consoleGuide: {
              consoleGuideVersion: "2026-11",
              appName: "Demo App",
              platforms: ["android", "ios"],
              completedByApi: [],
              antiRejectionWarnings: [
                {
                  platform: "ios",
                  title: "Restore Purchases before login",
                  lesson: "Expose distinct Restore Purchases button before login.",
                  matchedTraits: ["iaps"],
                },
              ],
              sections: [],
            },
            reviewPreflight: {
              status: "blocked",
              platforms: ["android", "ios"],
              requiresRestorePurchases: true,
              restorePurchasesSources: ["manifest:non-consumable"],
              attestations: {
                hasUserAuth: true,
                restorePurchases: {
                  status: "supported",
                  trigger: "distinct-button",
                  surface: "OnboardingPaywall",
                  accessibleBeforeLogin: true,
                  verifiedBy: "e2e",
                },
                accountDeletionMethod: "in-app-and-web",
              },
              blockers: [
                {
                  code: "missing-privacy-url",
                  platform: "shared",
                  message: "privacyPolicyUrl is required.",
                  failureClass: "app-repo",
                },
              ],
              warnings: [],
              antiRejectionWarnings: [
                {
                  id: "IOS-3.1.1",
                  platform: "ios",
                  title: "Restore Purchases before login",
                  lesson: "Expose distinct Restore Purchases button before login.",
                  matchedTraits: ["iaps"],
                },
                {
                  id: "IOS-5.1.1V",
                  platform: "ios",
                  title: "In-app account deletion",
                  lesson: "Provide in-app account deletion when account creation exists.",
                  matchedTraits: ["hasUserAuth"],
                },
              ],
            },
            antiRejectionWarnings: [
              {
                id: "IOS-3.1.1",
                platform: "ios",
                title: "Restore Purchases before login",
                lesson: "Expose distinct Restore Purchases button before login.",
                matchedTraits: ["iaps"],
              },
            ],
          },
        },
      }),
      stderr: "",
    }),
  });

  assert.equal(res.ok, true);
  assert.ok("settled" in res);
  const settled = await res.settled;
  assert.equal(settled?.hasConsoleGuide, true);

  const text = notifications[0]?.text ?? "";
  assert.match(text, /^## Console handoff guide/m);
  assert.match(text, /^## Review preflight \(status: blocked\)/m);
  assert.match(text, /OnboardingPaywall/);
  assert.match(text, /verifiedBy=e2e/);
  assert.match(text, /accountDeletionMethod: in-app-and-web/);
  assert.match(text, /missing-privacy-url/);
  assert.equal((text.match(/Restore Purchases before login/g) ?? []).length, 1, "already-rendered consoleGuide warning must not repeat under Review preflight");
  assert.equal((text.match(/In-app account deletion/g) ?? []).length, 1, "extra warning not in consoleGuide renders once");
  assert.doesNotMatch(text, /^Payload: /m);

  const contextLine = text.split("\n").find((l) => l.startsWith("Payload context: ")) ?? "";
  const parsedContext = JSON.parse(contextLine.slice("Payload context: ".length)) as Record<string, unknown>;
  assert.deepEqual(parsedContext, { readiness: { android: "internal-uploaded", ios: "testflight-valid" } });
});

test("paused-hole standalone antiRejectionWarnings, oversized reviewPreflight truncation <= 8000 chars, and legacy fallback", async (t) => {
  const dir = makeTempDir("store-release-standalone-warnings-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-STANDALONE");
  await factory.accept({ task: "T-STANDALONE", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const notifications: Array<{ slug: string; text: string }> = [];

  // 1. Standalone top-level antiRejectionWarnings without consoleGuide or reviewPreflight
  const standaloneRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-standalone-warn-1",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-7-final-release-gate", state: "paused-hole", hole: "final-release-approval" }],
        pausedAtHole: {
          phase: "phase-7-final-release-gate",
          kind: "final-release-approval",
          payload: {
            antiRejectionWarnings: [
              {
                id: "IOS-3.1.1",
                platform: "ios",
                title: "Restore Purchases before login",
                lesson: "Expose distinct Restore Purchases button before login.",
                matchedTraits: ["iaps"],
              },
            ],
          },
        },
      }),
      stderr: "",
    }),
  });
  assert.equal(standaloneRes.ok, true);
  if (standaloneRes.ok && "settled" in standaloneRes) await standaloneRes.settled;
  const standaloneText = notifications[0]?.text ?? "";
  assert.match(standaloneText, /^### Anti-rejection warnings$/m);
  assert.match(standaloneText, /Restore Purchases before login/);
  assert.doesNotMatch(standaloneText, /^Payload: /m);
  assert.doesNotMatch(standaloneText, /^Payload context:/m);
  assert.match(standaloneText, /Next: .*runId=run-standalone-warn-1/);

  // 2. Oversized reviewPreflight truncates <= 8000 chars on clean line boundary
  const manyWarnings = Array.from({ length: 120 }, (_, idx) => ({
    code: `warn-${idx + 1}`,
    platform: "ios",
    message: `Detailed synthetic warning message number ${idx + 1} checking StoreKit compliance line item ${idx + 1}.`,
    hint: `Resolve synthetic item ${idx + 1} in .store-release/manifest.json.`,
  }));
  const oversizedRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-oversized-preflight-1",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-7-final-release-gate", state: "paused-hole", hole: "final-release-approval" }],
        pausedAtHole: {
          phase: "phase-7-final-release-gate",
          kind: "final-release-approval",
          payload: {
            reviewPreflight: {
              status: "warnings",
              platforms: ["ios"],
              requiresRestorePurchases: false,
              restorePurchasesSources: [],
              attestations: { hasUserAuth: false },
              blockers: [],
              warnings: manyWarnings,
              antiRejectionWarnings: [],
            },
          },
        },
      }),
      stderr: "",
    }),
  });
  assert.equal(oversizedRes.ok, true);
  if (oversizedRes.ok && "settled" in oversizedRes) await oversizedRes.settled;
  const oversizedText = notifications[1]?.text ?? "";
  const lines = oversizedText.split("\n");
  const pfStart = lines.findIndex((l) => l.startsWith("## Review preflight"));
  const pfEnd = lines.findIndex((l) => l.startsWith("Payload context: ") || l.startsWith("Next: "));
  assert.ok(pfStart >= 0 && pfEnd > pfStart);
  const pfDigest = lines.slice(pfStart, pfEnd).join("\n");
  assert.ok(pfDigest.length <= 8000, `expected reviewPreflight digest <= 8000 chars, got ${pfDigest.length}`);
  assert.match(pfDigest, /truncated at 8000 chars/i);
  const truncIdx = lines.findIndex((l) => /truncated at 8000 chars/i.test(l));
  assert.ok(truncIdx > pfStart);
  assert.match(lines[truncIdx - 1] ?? "", /\.$/);

  // 3. Legacy price-conflict fallback without consoleGuide/reviewPreflight/antiRejectionWarnings
  const legacyRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-legacy-fallback-1",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-4-pricing", state: "paused-hole", hole: "price-conflict" }],
        pausedAtHole: {
          phase: "phase-4-pricing",
          kind: "price-conflict",
          payload: { bundleId: "com.example.demoapp", conflicts: ["price-tier"] },
        },
      }),
      stderr: "",
    }),
  });
  assert.equal(legacyRes.ok, true);
  if (legacyRes.ok && "settled" in legacyRes) await legacyRes.settled;
  const legacyText = notifications[2]?.text ?? "";
  assert.match(legacyText, /^Payload: \{"bundleId":"com\.example\.demoapp"/m);
  assert.match(legacyText, /Next: Report this Hole summary to Supervisor/);
});

async function assertPidDeadEsrch(pid: number, label: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  let lastCode: string | undefined;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return;
      lastCode = code;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.throws(
    () => process.kill(pid, 0),
    (err: NodeJS.ErrnoException) => err.code === "ESRCH",
    `${label} (pid=${pid}, lastCode=${lastCode ?? "alive"}) must be dead (ESRCH)`,
  );
}

test("Store release default outer timeout is 75 minutes and grace window is 5 seconds", () => {
  assert.equal(DEFAULT_RUNNER_TIMEOUT_MS, 75 * 60 * 1000);
  assert.equal(DEFAULT_RUNNER_GRACE_MS, 5_000);
});

test("builtinStoreReleaseRunner kills detached runner and sleeping grandchild via -pgid SIGKILL after SIGTERM grace", { skip: process.platform === "win32" }, async (t) => {
  const dir = makeTempDir("store-release-pgid-kill-");
  const pidsPath = join(dir, "pids.json");
  const sigtermMarkerPath = join(dir, "sigterm.marker");
  t.after(() => {
    if (!existsSync(pidsPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(pidsPath, "utf8")) as { runnerPid?: number; grandchildPid?: number };
      if (typeof parsed.grandchildPid === "number") {
        try { process.kill(parsed.grandchildPid, "SIGKILL"); } catch { /* already dead */ }
      }
      if (typeof parsed.runnerPid === "number") {
        try { process.kill(parsed.runnerPid, "SIGKILL"); } catch { /* already dead */ }
      }
    } catch { /* ignore */ }
  });
  disposeDir(t, dir);

  const scriptPath = join(dir, "stubborn-runner.mjs");
  const grandchildScriptPath = join(dir, "grandchild.mjs");
  writeFileSync(
    grandchildScriptPath,
    `process.on("SIGTERM", () => {});
setInterval(() => {}, 60000);
`,
  );
  writeFileSync(
    scriptPath,
    `import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(sigtermMarkerPath)}, String(Date.now()));
});
const grandchild = spawn(process.execPath, [${JSON.stringify(grandchildScriptPath)}], { stdio: "inherit" });
const tmpPath = ${JSON.stringify(`${pidsPath}.tmp`)};
writeFileSync(tmpPath, JSON.stringify({ runnerPid: process.pid, grandchildPid: grandchild.pid }));
renameSync(tmpPath, ${JSON.stringify(pidsPath)});
setInterval(() => {}, 60000);
`,
  );

  const timeoutMs = 450;
  const graceMs = 250;
  const startedAt = Date.now();
  const out = await builtinStoreReleaseRunner({
    binPath: scriptPath,
    args: [],
    cwd: dir,
    env: {},
    timeoutMs,
    graceMs,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(out.timedOut, true);
  assert.ok(existsSync(pidsPath), "runner spawned grandchild and wrote pids");
  assert.ok(existsSync(sigtermMarkerPath), "runner received SIGTERM before SIGKILL escalation");
  assert.ok(elapsedMs >= timeoutMs + graceMs - 50, `expected grace wait before SIGKILL (elapsed=${elapsedMs}ms)`);

  const { runnerPid, grandchildPid } = JSON.parse(readFileSync(pidsPath, "utf8")) as {
    runnerPid: number;
    grandchildPid: number;
  };
  await assertPidDeadEsrch(runnerPid, "runner");
  await assertPidDeadEsrch(grandchildPid, "grandchild");
});

test("builtinStoreReleaseRunner allows clean SIGTERM exit within grace without requiring SIGKILL", { skip: process.platform === "win32" }, async (t) => {
  const dir = makeTempDir("store-release-sigterm-grace-");
  const pidPath = join(dir, "runner.pid");
  t.after(() => {
    if (!existsSync(pidPath)) return;
    try { process.kill(Number(readFileSync(pidPath, "utf8")), "SIGKILL"); } catch { /* already dead */ }
  });
  disposeDir(t, dir);

  const markerPath = join(dir, "clean-exit.marker");
  const scriptPath = join(dir, "graceful-runner.mjs");
  writeFileSync(
    scriptPath,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(markerPath)}, "cleaned-up");
  process.exit(42);
});
setInterval(() => {}, 60000);
`,
  );

  const timeoutMs = 250;
  const graceMs = 4_000;
  const startedAt = Date.now();
  const out = await builtinStoreReleaseRunner({
    binPath: scriptPath,
    args: [],
    cwd: dir,
    env: {},
    timeoutMs,
    graceMs,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(out.timedOut, true);
  assert.equal(out.exitCode, 42, "runner exited cleanly via its SIGTERM handler without SIGKILL");
  assert.equal(readFileSync(markerPath, "utf8"), "cleaned-up");
  assert.ok(elapsedMs < timeoutMs + graceMs - 1_000, `expected clean exit before grace expiry (elapsed=${elapsedMs}ms)`);
});

test("storeReleaseProject records runner-timed-out tool-bug with read-only Phase diagnosis and byte-identical Release run file", { skip: process.platform === "win32" }, async (t) => {
  const dir = makeTempDir("store-release-timeout-e2e-");
  const runnerPidPath = join(dir, "runner.pid");
  t.after(() => {
    if (!existsSync(runnerPidPath)) return;
    try { process.kill(Number(readFileSync(runnerPidPath, "utf8")), "SIGKILL"); } catch { /* already dead */ }
  });
  disposeDir(t, dir);

  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["ios"]);
  const otherRepoDir = join(dir, "other-app");
  mkdirSync(otherRepoDir, { recursive: true });
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-TIMEOUT");
  await factory.accept({ task: "T-TIMEOUT", attempt: 1, accepted_by: "lead" });

  const binPath = installFakeRunnerPlugin(paseoHome);
  writeFileSync(
    binPath,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(runnerPidPath)}, String(process.pid));
console.error("still waiting on xcrun");
setInterval(() => {}, 60000);
`,
  );
  chmodSync(binPath, 0o755);

  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const runsDir = join(paseoHome, "release-lab", "runs");
  mkdirSync(runsDir, { recursive: true });
  const now = Date.now();
  // Stale prior run (must be ignored because it falls outside the start window)
  writeFileSync(
    join(runsDir, "rel-stale.json"),
    JSON.stringify({
      id: "rel-stale",
      playbook: "stage-release",
      projectSlug: project.slug,
      projectRoot: repoDir,
      status: "running",
      createdAt: now - 120_000,
      updatedAt: now - 120_000,
      phases: [{ id: "phase-1-preflight", state: "running" }],
    }),
  );
  // Active run for a different project (must be ignored)
  writeFileSync(
    join(runsDir, "rel-other.json"),
    JSON.stringify({
      id: "rel-other",
      playbook: "stage-release",
      projectSlug: "other-app",
      projectRoot: otherRepoDir,
      status: "running",
      createdAt: now,
      updatedAt: now,
      phases: [{ id: "phase-5-release-build", state: "running" }],
    }),
  );
  // Current matching active run
  const currentRunPath = join(runsDir, "rel-current-timeout.json");
  const currentRunContent = `${JSON.stringify(
    {
      id: "rel-current-timeout",
      playbook: "stage-release",
      projectSlug: project.slug,
      projectRoot: repoDir,
      status: "running",
      createdAt: now,
      updatedAt: now,
      phases: [
        { id: "phase-1-preflight", state: "green" },
        { id: "phase-3-e2e-and-screenshots", state: "running" },
        { id: "phase-5-release-build", state: "pending" },
      ],
    },
    null,
    2,
  )}\n`;
  writeFileSync(currentRunPath, currentRunContent);
  const beforeBytes = readFileSync(currentRunPath);

  const notifications: Array<{ slug: string; text: string }> = [];
  const res = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    timeoutMs: 300,
    graceMs: 120,
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
  });

  assert.equal(res.ok, true);
  assert.equal(hasActiveStoreReleases(), true, "active Store release counter stays > 0 until settlement");
  if (res.ok && "settled" in res) {
    await res.settled;
  }
  assert.equal(hasActiveStoreReleases(), false, "active Store release counter returns to 0 after timeout settles");

  const failedEvent = factory.ledger.events.find((e) => e.event === "store_release_failed");
  assert.ok(failedEvent !== undefined && failedEvent.event === "store_release_failed");
  assert.equal(failedEvent.code, "runner-timed-out");
  assert.equal(failedEvent.failureClass, "tool-bug");
  assert.equal(
    failedEvent.detail,
    "release-lab stage timed out after 300ms (run rel-current-timeout, phase phase-3-e2e-and-screenshots)",
  );

  assert.equal(notifications.length, 1);
  assert.match(notifications[0]!.text, /failureClass=tool-bug/);
  assert.match(notifications[0]!.text, /code=runner-timed-out/);
  assert.match(notifications[0]!.text, /rel-current-timeout/);
  assert.match(notifications[0]!.text, /phase-3-e2e-and-screenshots/);

  const afterBytes = readFileSync(currentRunPath);
  assert.equal(Buffer.compare(afterBytes, beforeBytes), 0, "Release lab run file must remain byte-identical");
});

test("storeReleaseProject forwards top-level failure.hint to Lead mailbox notification while preserving existing fields", async (t) => {
  const dir = makeTempDir("store-release-hint-top-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-HINT-1");
  await factory.accept({ task: "T-HINT-1", attempt: 1, accepted_by: "lead" });

  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const notifications: Array<{ slug: string; text: string }> = [];
  const hintText = "Configure toolchain.screenshotCmd and toolchain.screenshotOutputDir in .store-release/manifest.json, or set toolchain.screenshotCmd: null to opt out.";
  const res = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 1,
      stdout: JSON.stringify({
        id: "run-hint-top",
        status: "failed",
        failure: {
          failureClass: "app-repo",
          platform: "ios",
          phase: "phase-3-e2e-and-screenshots",
          code: "screenshot-cmd-missing",
          message: "No screenshot capture command configured for E2E phase.",
          hint: `  ${hintText}  `,
          logTail: "phase-3-e2e-and-screenshots failed",
        },
        phases: [],
      }),
      stderr: "",
    }),
  });

  assert.equal(res.ok, true);
  if (res.ok && "settled" in res) await res.settled;
  assert.equal(notifications.length, 1);
  const text = notifications[0]!.text;
  assert.match(text, /\[Store release failed\] action=stage runId=run-hint-top failureClass=app-repo code=screenshot-cmd-missing/);
  assert.match(text, /Detail: No screenshot capture command configured for E2E phase\./);
  assert.ok(text.split("\n").includes(`Hint: ${hintText}`), `Expected trimmed Hint line in notification:\n${text}`);
  assert.match(text, /Diagnostic tail:\nphase-3-e2e-and-screenshots failed/);
  assert.match(text, /Policy: app-repo/);
});

test("storeReleaseProject forwards nested phases[].failure.hint to Lead mailbox notification", async (t) => {
  const dir = makeTempDir("store-release-hint-phase-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-HINT-2");
  await factory.accept({ task: "T-HINT-2", attempt: 1, accepted_by: "lead" });

  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const notifications: Array<{ slug: string; text: string }> = [];
  const hintText = "Ensure portrait phone screenshots satisfy Google Play aspect ratio <= 2:1 and >= 320px minimum dimension.";
  const res = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-hint-phase",
        status: "failed",
        failure: null,
        phases: [
          { id: "phase-1-preflight", state: "green" },
          {
            id: "phase-4-metadata",
            state: "failed",
            failure: {
              failureClass: "app-repo",
              platform: "android",
              phase: "phase-4-metadata",
              code: "invalid-screenshot-dimensions",
              message: "Screenshot screen-1.png (1080x2400) exceeds Play aspect ratio.",
              hint: hintText,
            },
          },
        ],
      }),
      stderr: "",
    }),
  });

  assert.equal(res.ok, true);
  if (res.ok && "settled" in res) await res.settled;
  assert.equal(notifications.length, 1);
  const text = notifications[0]!.text;
  assert.match(text, /\[Store release failed\] action=stage runId=run-hint-phase failureClass=app-repo code=invalid-screenshot-dimensions/);
  assert.match(text, /Detail: Screenshot screen-1\.png \(1080x2400\) exceeds Play aspect ratio\./);
  assert.ok(text.split("\n").includes(`Hint: ${hintText}`), `Expected Hint line from nested phase failure:\n${text}`);
  assert.match(text, /Policy: app-repo/);
});

test("storeReleaseProject omits Hint line when failure.hint is absent or whitespace-only", async (t) => {
  const dir = makeTempDir("store-release-hint-omit-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-HINT-3");
  await factory.accept({ task: "T-HINT-3", attempt: 1, accepted_by: "lead" });

  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const notifications: Array<{ slug: string; text: string }> = [];
  for (const [label, extraFailure] of [
    ["absent", {}],
    ["whitespace", { hint: "   \t\n  " }],
  ] as const) {
    const res = await storeReleaseProject({
      factory,
      stateDir,
      paseoHome,
      projectSlug: project.slug,
      projectRoot: repoDir,
      action: "stage",
      listPlugins: async () => ({ ok: false as const, reason: "offline" }),
      notifyLead: (n) => { notifications.push(n); },
      runner: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          id: `run-no-hint-${label}`,
          status: "failed",
          failure: {
            failureClass: "app-repo",
            code: "gradle-compile-error",
            message: `Build failed (${label})`,
            ...extraFailure,
          },
          phases: [],
        }),
        stderr: "",
      }),
    });
    assert.equal(res.ok, true);
    if (res.ok && "settled" in res) await res.settled;
  }

  assert.equal(notifications.length, 2);
  for (const notification of notifications) {
    assert.equal(
      notification.text.split("\n").some((line) => line.startsWith("Hint:")),
      false,
      `Did not expect Hint line in:\n${notification.text}`,
    );
  }
});

test("storeReleaseProject skips redundant keystore write-back when factory-release-lab already reported vaultSync.keystoreWriteback", async (t) => {
  const dir = makeTempDir("store-release-no-double-push-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-STORE");
  await factory.accept({ task: "T-STORE", attempt: 1, accepted_by: "lead" });

  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, { GPLAY_KEY_PATH: "/tmp/synth-gplay.json" });
  saveVaultConfig(paseoHome, { repo: "owner/factory-vault", branch: "main", nodeId: "test-node" });

  const ksDir = join(paseoHome, "release-lab", "keystores", project.slug);
  const ksPath = join(ksDir, "release.keystore");
  mkdirSync(ksDir, { recursive: true });
  writeFileSync(ksPath, "FAKE_KEYSTORE");
  writeFileSync(join(ksDir, "keystore.properties"), "storePassword=synthpass\nkeyPassword=synthpass\nkeyAlias=release\n");

  const { builtinVaultRunner } = await import("../plugin/server/core/vault.ts");
  let vaultPushOrRemoteCalls = 0;
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });
  const notifications: Array<{ slug: string; text: string }> = [];
  const res = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    vaultRunner: async (call) => {
      if (call.cwd !== repoDir) {
        vaultPushOrRemoteCalls += 1;
        return Buffer.alloc(0);
      }
      return builtinVaultRunner(call);
    },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-already-synced",
        playbook: "stage-release",
        status: "completed",
        phases: [
          {
            id: "phase-2-day0-and-signing",
            state: "green",
            output: {
              mode: "day0",
              keystoreCreated: true,
              keystore: { path: ksPath, alias: "release", sha1: "AA", sha256: "BB", created: true },
              vaultSync: { keystoreWriteback: true, firebaseGoogleServicesImported: false },
            },
          },
        ],
      }),
      stderr: "",
    }),
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (res.ok && "settled" in res) await res.settled;
  assert.equal(vaultPushOrRemoteCalls, 0, "must not re-run writeBackAndroidKeystore when runner already synced");
  assert.equal(existsSync(join(paseoHome, "vault-runtime", "secrets", "apps", "mobile-app", "release.keystore")), false);
  assert.equal(notifications.length, 1);
  assert.doesNotMatch(notifications[0]!.text, /keystore write-back warning/i);
});

test("storeReleaseRead projects per-app Android keystore state and vaultInspectProjects scans registered projects", async (t) => {
  const { createSurfaceHandlers, registerSurfaceRpc } = await import("../plugin/server/surface-rpc.ts");
  const dir = makeTempDir("store-release-surface-vault-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir });
  t.after(() => factory.history.stop());

  const handlers = createSurfaceHandlers({
    factory,
    stateDir,
    home: paseoHome,
    daemon: {} as never,
    storeReleaseRunnerProbe: async () => ({
      installed: true,
      enabled: true,
      status: "running",
      path: "/tmp/release-lab",
      binPath: "/tmp/release-lab/bin/release-lab.mjs",
    }),
  });
  const registered: string[] = [];
  registerSurfaceRpc({ handle: (rpc: { name: string }) => { registered.push(rpc.name); } } as never, handlers);
  assert.ok(registered.includes("factory.vault.inspect_projects"));

  // 1. No keystore on disk or in Vault -> day0_auto
  const readDay0 = await handlers.storeReleaseRead({ projectRoot: repoDir });
  assert.equal(readDay0.ok, true);
  if (readDay0.ok) {
    assert.equal(readDay0.settings.vault.androidKeystore, "day0_auto");
    assert.equal(readDay0.settings.vault.appKey, "mobile-app");
  }

  // 2. Local keystore on disk -> local_only
  const ksPath = join(repoDir, "android", "app", "release.keystore");
  const propsPath = join(repoDir, "android", "keystore.properties");
  writeFileSync(ksPath, "LOCAL_KS");
  writeFileSync(propsPath, "storePassword=do-not-leak\nkeyAlias=release\n");

  const readLocal = await handlers.storeReleaseRead({ projectRoot: repoDir });
  assert.equal(readLocal.ok, true);
  if (readLocal.ok) {
    assert.equal(readLocal.settings.vault.androidKeystore, "local_only");
    assert.equal(readLocal.settings.vault.appKey, "mobile-app");
  }

  const inspected = await (handlers as unknown as { vaultInspectProjects: (input?: { projectRoot?: string }) => Promise<Record<string, unknown>> }).vaultInspectProjects({});
  assert.equal(inspected.ok, true);
  const projects = inspected.projects as Array<Record<string, unknown>>;
  assert.equal(projects.length, 1);
  assert.equal(projects[0]!.appKey, "mobile-app");
  assert.equal(projects[0]!.keystorePath, ksPath);
  assert.equal(projects[0]!.hasKeystorePassword, true);
  assert.equal(projects[0]!.androidKeystoreState, "local_only");
  assert.equal(JSON.stringify(inspected).includes("do-not-leak"), false);

  // 3. After staging in vault-runtime -> vault
  const appSecrets = join(paseoHome, "vault-runtime", "secrets", "apps", "mobile-app");
  mkdirSync(appSecrets, { recursive: true });
  writeFileSync(join(appSecrets, "release.keystore"), "VAULT_KS");

  const readVaulted = await handlers.storeReleaseRead({ projectRoot: repoDir });
  assert.equal(readVaulted.ok, true);
  if (readVaulted.ok) {
    assert.equal(readVaulted.settings.vault.androidKeystore, "vault");
  }
});

async function landAcceptedCommit(
  factory: ReturnType<typeof createFactory>,
  repoDir: string,
  task: string,
  fileName: string,
  content: string,
): Promise<string> {
  writeFileSync(join(repoDir, fileName), content);
  gitCommitAll(repoDir);
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  factory.setContract({ task, workspace: repoDir, gate: "true", artifact: fileName });
  factory.ledger.append({ event: "claim_reported", task, attempt: 1, sha });
  factory.ledger.append({ event: "gate_started", task, attempt: 1, cmd: "true" });
  factory.ledger.append({ event: "gate_finished", task, attempt: 1, exit: 0, verdict: "green", note: "ok", sha });
  factory.ledger.append({ event: "report_written", task, attempt: 1, path: `report-${task}-1.md` });
  await factory.accept({ task, attempt: 1, accepted_by: "lead" });
  return sha;
}

function writeReleaseLabTargetSettings(paseoHome: string, projectSlug: string, target: "local" | "github-actions"): void {
  const dir = join(paseoHome, "release-lab");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ version: 1, projects: { [projectSlug]: { executionTarget: target } } }, null, 2),
  );
}

test("Store release remote sync fast-forward pushes unpushed repair commits under github-actions without touching tags (ADR 0078)", async (t) => {
  const dir = makeTempDir("store-release-remote-sync-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const bareOrigin = join(dir, "origin.git");
  execFileSync("git", ["init", "--bare", bareOrigin]);
  execFileSync("git", ["remote", "add", "origin", bareOrigin], { cwd: repoDir });
  const branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  installFakeRunnerPlugin(paseoHome);
  const pluginDir = join(paseoHome, "plugins", "factory-release-lab", "ver-001", "plugin");
  const listPlugins = async () => ({
    ok: true as const,
    plugins: [{ id: "factory-release-lab", path: pluginDir, enabled: true, status: "running" as const }],
  });
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/asc.p8",
    ASC_KEY_ID: "KEY123",
    ASC_ISSUER: "ISSUER456",
    APPLE_TEAM_ID: "TEAM789",
    GPLAY_KEY_PATH: "/tmp/gplay.json",
  });

  // Seed c1, tag v1.2.0, and push both branch + tag to bare origin
  const c1 = await landAcceptedCommit(factory, repoDir, "T-1", "README.md", "# Mobile App v1.2.0\n");
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@local", "tag", "-a", "v1.2.0", "-m", "v1.2.0"], {
    cwd: repoDir,
  });
  execFileSync("git", ["push", "-u", "origin", branch], { cwd: repoDir });
  execFileSync("git", ["push", "origin", "v1.2.0"], { cwd: repoDir });

  // Land unpushed repair commit c2 ahead of v1.2.0; Release mode stays off/unset
  const c2 = await landAcceptedCommit(factory, repoDir, "T-2", "e2e-fix.txt", "fixed\n");
  assert.notEqual(c2, c1);
  writeReleaseLabTargetSettings(paseoHome, project.slug, "github-actions");
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["ios"] });

  let runnerCalls = 0;
  const stageRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    platforms: ["ios"],
    runner: async () => {
      runnerCalls += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "run-sync-1", status: "completed", platforms: ["ios"], phases: [] }),
        stderr: "",
      };
    },
    listPlugins,
  });
  assert.equal(stageRes.ok, true);
  if (stageRes.ok && stageRes.action !== "probe") {
    assert.equal(stageRes.syncedBranch, branch);
    assert.equal(stageRes.syncedCommit, c2);
    await stageRes.settled;
  }
  assert.equal(runnerCalls, 1);

  const remoteHead = execFileSync("git", ["rev-parse", `refs/heads/${branch}`], { cwd: bareOrigin, encoding: "utf8" }).trim();
  const remoteTagTarget = execFileSync("git", ["rev-list", "-n", "1", "v1.2.0"], { cwd: bareOrigin, encoding: "utf8" }).trim();
  const localTagTarget = execFileSync("git", ["rev-list", "-n", "1", "v1.2.0"], { cwd: repoDir, encoding: "utf8" }).trim();
  assert.equal(remoteHead, c2);
  assert.equal(remoteTagTarget, c1, "existing tag on origin must stay immutable");
  assert.equal(localTagTarget, c1, "existing local tag must stay immutable");

  const startedEvt = factory.ledger.events.find((e) => e.event === "store_release_started" && e.syncedCommit === c2);
  assert.ok(startedEvt && startedEvt.event === "store_release_started");
  assert.equal(startedEvt.syncedBranch, branch);

  // Already-pushed HEAD -> no-op (no git push, no syncedBranch/syncedCommit)
  const vaultCalls: VaultRunnerCall[] = [];
  const spyRunner: VaultRunner = async (call) => {
    vaultCalls.push(call);
    return builtinVaultRunner(call);
  };
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["ios"] });
  const noopRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    platforms: ["ios"],
    vaultRunner: spyRunner,
    runner: async () => {
      runnerCalls += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "run-sync-2", status: "completed", platforms: ["ios"], phases: [] }),
        stderr: "",
      };
    },
    listPlugins,
  });
  assert.equal(noopRes.ok, true);
  if (noopRes.ok && noopRes.action !== "probe") {
    assert.equal(noopRes.syncedBranch, undefined);
    assert.equal(noopRes.syncedCommit, undefined);
    await noopRes.settled;
  }
  assert.equal(runnerCalls, 2);
  assert.equal(vaultCalls.some((c) => c.command === "git" && c.args[0] === "push"), false);

  // submit under github-actions with unpushed commit + production request -> fast-forward pushes
  const c3 = await landAcceptedCommit(factory, repoDir, "T-3", "prod-prep.txt", "ready\n");
  setStoreReleaseRequest(stateDir, project.slug, { target: "production", platforms: ["ios"] });
  const submitRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "submit",
    platforms: ["ios"],
    runner: async () => {
      runnerCalls += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "run-sync-3", status: "completed", platforms: ["ios"], phases: [] }),
        stderr: "",
      };
    },
    listPlugins,
  });
  assert.equal(submitRes.ok, true);
  if (submitRes.ok && submitRes.action !== "probe") {
    assert.equal(submitRes.syncedBranch, branch);
    assert.equal(submitRes.syncedCommit, c3);
    await submitRes.settled;
  }
  const remoteAfterSubmit = execFileSync("git", ["rev-parse", `refs/heads/${branch}`], { cwd: bareOrigin, encoding: "utf8" }).trim();
  assert.equal(remoteAfterSubmit, c3);

  // Verify Spool response surfaces Synced <sha7> -> origin/<branch> and syncedBranch/syncedCommit
  const c4 = await landAcceptedCommit(factory, repoDir, "T-4", "e2e-fix-2.txt", "fixed2\n");
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["ios"] });
  factory.history.stop();
  const registry = createFactoryRegistry({ stateDir });
  t.after(() => registry.stop());
  const spoolRes = await handleSpoolRequest(
    registry.root,
    { id: "sr-sync-1", kind: "store-release", action: "stage", platforms: ["ios"], workspace: repoDir, projectSlug: project.slug, seat: "lead" },
    {
      home: paseoHome,
      listPlugins,
      storeReleaseRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ id: "run-sync-4", status: "completed", platforms: ["ios"], phases: [] }),
        stderr: "",
      }),
    },
    registry,
  );
  assert.equal(spoolRes.ok, true);
  if (spoolRes.ok) {
    assert.equal((spoolRes as { syncedBranch?: string }).syncedBranch, branch);
    assert.equal((spoolRes as { syncedCommit?: string }).syncedCommit, c4);
    assert.match(String(spoolRes.summary), new RegExp(`Synced ${c4.slice(0, 7)} -> origin/${branch}`));
  }

  // Wait briefly for fire-and-forget spool settlement before test cleanup
  await new Promise((r) => setTimeout(r, 50));
});

test("Store release remote sync skips local target, malformed settings, probe, and resume", async (t) => {
  const dir = makeTempDir("store-release-sync-skip-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["ios"]);
  const bareOrigin = join(dir, "origin.git");
  execFileSync("git", ["init", "--bare", bareOrigin]);
  execFileSync("git", ["remote", "add", "origin", bareOrigin], { cwd: repoDir });
  const branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  execFileSync("git", ["push", "-u", "origin", branch], { cwd: repoDir });
  const pushedSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  installFakeRunnerPlugin(paseoHome);
  const pluginDir = join(paseoHome, "plugins", "factory-release-lab", "ver-001", "plugin");
  const listPlugins = async () => ({
    ok: true as const,
    plugins: [{ id: "factory-release-lab", path: pluginDir, enabled: true, status: "running" as const }],
  });
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/asc.p8",
    ASC_KEY_ID: "KEY123",
    ASC_ISSUER: "ISSUER456",
    APPLE_TEAM_ID: "TEAM789",
  });
  await landAcceptedCommit(factory, repoDir, "T-1", "local-only.txt", "unpushed\n");
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const gitNetCalls: string[] = [];
  const spyRunner: VaultRunner = async (call) => {
    if (call.command === "git" && (call.args[0] === "fetch" || call.args[0] === "push")) {
      gitNetCalls.push(call.args[0]!);
    }
    return builtinVaultRunner(call);
  };

  // 1. Missing settings.json -> never fetch/push
  const missingSettingsRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    vaultRunner: spyRunner,
    runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ id: "r1", status: "completed", platforms: ["ios"] }), stderr: "" }),
    listPlugins,
  });
  assert.equal(missingSettingsRes.ok, true);
  if (missingSettingsRes.ok && missingSettingsRes.action !== "probe") {
    assert.equal(missingSettingsRes.syncedBranch, undefined);
    assert.equal(missingSettingsRes.syncedCommit, undefined);
    await missingSettingsRes.settled;
  }

  // 2. Malformed settings.json -> never fetch/push
  mkdirSync(join(paseoHome, "release-lab"), { recursive: true });
  writeFileSync(join(paseoHome, "release-lab", "settings.json"), "{not-json");
  const badSettingsRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    vaultRunner: spyRunner,
    runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ id: "r2", status: "completed", platforms: ["ios"] }), stderr: "" }),
    listPlugins,
  });
  assert.equal(badSettingsRes.ok, true);
  if (badSettingsRes.ok && badSettingsRes.action !== "probe") await badSettingsRes.settled;

  // 3. Explicit local target -> never fetch/push
  writeReleaseLabTargetSettings(paseoHome, project.slug, "local");
  const localRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    vaultRunner: spyRunner,
    runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ id: "r3", status: "completed", platforms: ["ios"] }), stderr: "" }),
    listPlugins,
  });
  assert.equal(localRes.ok, true);
  if (localRes.ok && localRes.action !== "probe") await localRes.settled;
  assert.deepEqual(gitNetCalls, []);

  // 4. github-actions with probe & resume -> never fetch/push
  writeReleaseLabTargetSettings(paseoHome, project.slug, "github-actions");
  const probeRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "probe",
    vaultRunner: spyRunner,
    runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, platforms: ["ios"] }), stderr: "" }),
    listPlugins,
  });
  assert.equal(probeRes.ok, true);

  const resumeRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "resume",
    runId: "run-paused-1",
    resolution: { ok: true },
    vaultRunner: spyRunner,
    runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ id: "run-paused-1", status: "completed", platforms: ["ios"] }), stderr: "" }),
    listPlugins,
  });
  assert.equal(resumeRes.ok, true);
  if (resumeRes.ok && resumeRes.action !== "probe") await resumeRes.settled;

  assert.deepEqual(gitNetCalls, []);
  const remoteHead = execFileSync("git", ["rev-parse", `refs/heads/${branch}`], { cwd: bareOrigin, encoding: "utf8" }).trim();
  assert.equal(remoteHead, pushedSha);
});

test("Store release remote sync fails closed synchronously on origin-missing, fetch-failed, non-fast-forward, and push-rejected", async (t) => {
  const dir = makeTempDir("store-release-sync-fail-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["ios"]);

  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  installFakeRunnerPlugin(paseoHome);
  const pluginDir = join(paseoHome, "plugins", "factory-release-lab", "ver-001", "plugin");
  const listPlugins = async () => ({
    ok: true as const,
    plugins: [{ id: "factory-release-lab", path: pluginDir, enabled: true, status: "running" as const }],
  });
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/asc.p8",
    ASC_KEY_ID: "KEY123",
    ASC_ISSUER: "ISSUER456",
    APPLE_TEAM_ID: "TEAM789",
  });
  writeReleaseLabTargetSettings(paseoHome, project.slug, "github-actions");
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  await landAcceptedCommit(factory, repoDir, "T-1", "init.txt", "v1\n");

  let runnerCalls = 0;
  const fakeRunner = async () => {
    runnerCalls += 1;
    return { exitCode: 0, stdout: "{}", stderr: "" };
  };

  // 1. Missing origin -> store-release-origin-missing
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["ios"] });
  const noOriginRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    runner: fakeRunner,
    listPlugins,
  });
  assert.equal(noOriginRes.ok, false);
  if (!noOriginRes.ok) assert.equal(noOriginRes.code, "store-release-origin-missing");
  assert.equal(runnerCalls, 0);
  assert.equal(factory.ledger.events.some((e) => e.event === "store_release_started"), false);
  assert.ok(readStoreReleaseRequest(stateDir, project.slug), "pending request must stay intact on sync precondition failure");

  // Add bare origin + push initial commit
  const bareOrigin = join(dir, "origin.git");
  execFileSync("git", ["init", "--bare", bareOrigin]);
  execFileSync("git", ["remote", "add", "origin", bareOrigin], { cwd: repoDir });
  const branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  execFileSync("git", ["push", "-u", "origin", branch], { cwd: repoDir });

  // Diverge remote via a second clone so local branch becomes non-fast-forward
  const otherClone = join(dir, "other-clone");
  execFileSync("git", ["clone", bareOrigin, otherClone]);
  writeFileSync(join(otherClone, "remote-only.txt"), "ahead\n");
  gitCommitAll(otherClone);
  execFileSync("git", ["push", "origin", branch], { cwd: otherClone });

  // Land a local unpushed commit
  await landAcceptedCommit(factory, repoDir, "T-2", "local-only.txt", "diverged\n");

  // 2. git fetch fails -> store-release-fetch-failed
  const fetchFailRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    vaultRunner: async (call) => {
      if (call.command === "git" && call.args[0] === "fetch") {
        throw new Error("fatal: could not read Username");
      }
      return builtinVaultRunner(call);
    },
    runner: fakeRunner,
    listPlugins,
  });
  assert.equal(fetchFailRes.ok, false);
  if (!fetchFailRes.ok) assert.equal(fetchFailRes.code, "store-release-fetch-failed");
  assert.equal(runnerCalls, 0);
  assert.equal(factory.ledger.events.some((e) => e.event === "store_release_started"), false);
  assert.ok(readStoreReleaseRequest(stateDir, project.slug));

  // 3. Real non-fast-forward against bare origin -> store-release-push-not-fast-forward
  const nonFfRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    runner: fakeRunner,
    listPlugins,
  });
  assert.equal(nonFfRes.ok, false);
  if (!nonFfRes.ok) assert.equal(nonFfRes.code, "store-release-push-not-fast-forward");
  assert.equal(runnerCalls, 0);
  assert.equal(factory.ledger.events.some((e) => e.event === "store_release_started"), false);
  assert.ok(readStoreReleaseRequest(stateDir, project.slug));

  // 4. Generic push rejection (e.g., branch protection) -> store-release-push-rejected
  const pushRejectedRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    vaultRunner: async (call) => {
      if (call.command === "git" && call.args[0] === "push") {
        throw new Error("remote: error: GH006: Protected branch update failed");
      }
      return builtinVaultRunner(call);
    },
    runner: fakeRunner,
    listPlugins,
  });
  assert.equal(pushRejectedRes.ok, false);
  if (!pushRejectedRes.ok) assert.equal(pushRejectedRes.code, "store-release-push-rejected");
  assert.equal(runnerCalls, 0);
  assert.equal(factory.ledger.events.some((e) => e.event === "store_release_started"), false);
  assert.ok(readStoreReleaseRequest(stateDir, project.slug));
});

test("auto & auto-staging consume single-use release-request and store-release-request cleanly while keeping production target across stage", async (t) => {
  const dir = makeTempDir("store-release-auto-consume-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const originDir = join(dir, "origin.git");
  execFileSync("git", ["init", "--bare", originDir], { stdio: "pipe" });
  execFileSync("git", ["remote", "add", "origin", originDir], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["push", "-u", "origin", "HEAD:refs/heads/master"], { cwd: repoDir, stdio: "pipe" });

  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-AUTO-1");
  await factory.accept({ task: "T-AUTO-1", attempt: 1, accepted_by: "lead" });

  // 1. Release mode "auto": pinned Release request enforces version-mismatch and clears on completion
  setProjectReleaseSettings(stateDir, project.slug, { mode: "auto", branch: "master" });
  setReleaseRequest(stateDir, project.slug, { version: "1.2.0", requestedAt: "2026-12-03T10:00:00.000Z" });
  const fakeVaultRunner: VaultRunner = async (call) => {
    if (call.command === "gh" && call.args[0] === "release" && call.args[1] === "view") {
      throw new Error("release not found");
    }
    if (call.command === "gh" && call.args[0] === "release" && call.args[1] === "create") {
      return Buffer.from("https://github.com/owner/app/releases/tag/v1.2.0\n");
    }
    return execFileSync(call.command, [...call.args], { cwd: call.cwd, stdio: ["ignore", "pipe", "pipe"] });
  };

  const mismatch = await releaseProject({
    factory,
    stateDir,
    projectSlug: project.slug,
    projectRoot: repoDir,
    version: "1.2.1",
    runner: fakeVaultRunner,
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.code, "version-mismatch");
  assert.equal(readReleaseRequest(stateDir, project.slug)?.version, "1.2.0");

  const relOk = await releaseProject({
    factory,
    stateDir,
    projectSlug: project.slug,
    projectRoot: repoDir,
    version: "1.2.0",
    runner: fakeVaultRunner,
  });
  assert.equal(relOk.ok, true);
  assert.equal(readReleaseRequest(stateDir, project.slug), undefined, "auto release consumes release-request.json");

  // 2. Store release mode "auto-staging": staging request clears on stage; production request survives stage and clears on submit
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  const listPlugins = async () => ({ ok: false as const, reason: "offline" });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android"] });
  const stageRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    platforms: ["android"],
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: "run-auto-stage", status: "completed", platforms: ["android"], phases: [] }),
      stderr: "",
    }),
  });
  assert.equal(stageRes.ok, true);
  if (stageRes.ok && "settled" in stageRes) await stageRes.settled;
  assert.equal(
    readStoreReleaseRequest(stateDir, project.slug),
    undefined,
    "auto-staging consumes target=staging store-release-request.json on stage completion",
  );

  setStoreReleaseRequest(stateDir, project.slug, { target: "production" });
  const stageBeforeSubmit = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: "run-auto-prod-stage", status: "completed", platforms: ["android", "ios"], phases: [] }),
      stderr: "",
    }),
  });
  assert.equal(stageBeforeSubmit.ok, true);
  if (stageBeforeSubmit.ok && "settled" in stageBeforeSubmit) await stageBeforeSubmit.settled;
  assert.equal(
    readStoreReleaseRequest(stateDir, project.slug)?.target,
    "production",
    "auto-staging preserves target=production across stage for follow-up submit",
  );

  const submitRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "submit",
    runId: "run-auto-prod-stage",
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: "run-auto-prod-stage", status: "completed", platforms: ["android", "ios"], phases: [] }),
      stderr: "",
    }),
  });
  assert.equal(submitRes.ok, true);
  if (submitRes.ok && "settled" in submitRes) await submitRes.settled;
  assert.equal(
    readStoreReleaseRequest(stateDir, project.slug),
    undefined,
    "auto-staging consumes target=production store-release-request.json on submit completion",
  );
});

test("ADR 0066 §7: read-only probe runs without Store release request in on-request mode and completion digests relay releaseNotes/whatsNew provenance", async (t) => {
  const dir = makeTempDir("store-release-probe-digest-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());
  acceptCommitOnRepo(factory, repoDir, "T-DIGEST-1");
  await factory.accept({ task: "T-DIGEST-1", attempt: 1, accepted_by: "lead" });

  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  const listPlugins = async () => ({ ok: false as const, reason: "offline" });

  // 1. mode=off still blocks probe
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "off" });
  const offProbe = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "probe",
    listPlugins,
    runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" }),
  });
  assert.equal(offProbe.ok, false);
  if (!offProbe.ok) assert.equal(offProbe.code, "store-release-not-granted");

  // 2. mode=on-request with NO pending request allows read-only probe while blocking stage/submit/resume
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  assert.equal(readStoreReleaseRequest(stateDir, project.slug), undefined);
  const probeWithoutIntent = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "probe",
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        stores: { android: { status: "update", tracks: { production: [{ releaseName: "11 (1.3.1)" }] } } },
      }),
      stderr: "",
    }),
  });
  assert.equal(probeWithoutIntent.ok, true);
  assert.equal(readStoreReleaseRequest(stateDir, project.slug), undefined);

  for (const gated of [
    { action: "stage" as const },
    { action: "submit" as const },
    { action: "resume" as const, runId: "rel-missing", resolution: { approved: true } },
  ]) {
    const blocked = await storeReleaseProject({
      factory,
      stateDir,
      paseoHome,
      projectSlug: project.slug,
      projectRoot: repoDir,
      ...gated,
      listPlugins,
      runner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
    });
    assert.equal(blocked.ok, false, `${gated.action} must still require pending request`);
    if (!blocked.ok) assert.equal(blocked.code, "no-store-release-intent");
  }

  // 3. Submit completion digest (manifest releaseNotes, zero fallback warning) + immediate post-submit probe
  const leadMessages: string[] = [];
  setStoreReleaseRequest(stateDir, project.slug, { target: "production", platforms: ["android"] });
  const submitRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "submit",
    platforms: ["android"],
    listPlugins,
    notifyLead: ({ text }) => {
      leadMessages.push(text);
    },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "rel-digest-1",
        status: "completed",
        platforms: ["android"],
        phases: [
          {
            id: "phase-7-final-release-gate",
            state: "green",
            output: {
              gplay: {
                track: "production",
                status: "completed",
                releaseName: "12 (1.3.2)",
                bundleVersionCode: 12,
                bundleSha256: "73db47a5ed59ad5476bab3eeacd8156f",
                releaseNotes: [
                  { language: "en-US", text: "Fixed setup crash.", source: "manifest" },
                  { language: "vi", text: "Sửa lỗi thiết lập.", source: "manifest" },
                ],
              },
              asc: { skipped: true, submitted: false, reason: "no-draft" },
            },
          },
        ],
      }),
      stderr: "",
    }),
  });
  assert.equal(submitRes.ok, true);
  if (submitRes.ok && "settled" in submitRes) await submitRes.settled;
  assert.equal(readStoreReleaseRequest(stateDir, project.slug), undefined, "submit consumes request");
  const submitMsg = leadMessages.at(-1) ?? "";
  assert.match(submitMsg, /Google Play: track=production status=completed releaseName="12 \(1\.3\.2\)" versionCode=12 sha256=73db47a5ed59/);
  assert.match(submitMsg, /Google Play releaseNotes: en-US \[manifest\] "Fixed setup crash\."; vi \[manifest\] "Sửa lỗi thiết lập\."/);
  assert.doesNotMatch(submitMsg, /Release notes warning:/);

  const postSubmitProbe = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "probe",
    listPlugins,
    runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" }),
  });
  assert.equal(postSubmitProbe.ok, true, "post-submit probe must succeed after submit cleared request");

  // 4. Dual-platform stage completion digest with fallback releaseNotes emits provenance + fallback warning
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android", "ios"] });
  const stageRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    platforms: ["android", "ios"],
    listPlugins,
    notifyLead: ({ text }) => {
      leadMessages.push(text);
    },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "rel-digest-2",
        status: "completed",
        platforms: ["android", "ios"],
        phases: [
          {
            id: "phase-6-upload-and-staging",
            state: "green",
            output: {
              android: {
                track: "internal",
                status: "completed",
                releaseName: "12 (1.3.2)",
                versionCode: 12,
                releaseNotes: [
                  { language: "en-US", text: "1.3.2: improvements and fixes.", source: "fallback" },
                ],
              },
              ios: {
                buildNumber: 21,
                buildId: "b-21",
                whatsNew: [
                  { language: "en-US", text: "1.3.2: improvements and fixes.", source: "fallback" },
                  { language: "vi", text: "Ghi chú iOS từ manifest.", source: "manifest" },
                ],
              },
            },
          },
        ],
      }),
      stderr: "",
    }),
  });
  assert.equal(stageRes.ok, true);
  if (stageRes.ok && "settled" in stageRes) await stageRes.settled;
  const stageMsg = leadMessages.at(-1) ?? "";
  assert.match(stageMsg, /Google Play: track=internal status=completed releaseName="12 \(1\.3\.2\)" versionCode=12/);
  assert.match(stageMsg, /Google Play releaseNotes: en-US \[fallback\] "1\.3\.2: improvements and fixes\."/);
  assert.match(stageMsg, /App Store: buildNumber=21 buildId=b-21/);
  assert.match(stageMsg, /App Store whatsNew: en-US \[fallback\] "1\.3\.2: improvements and fixes\."; vi \[manifest\] "Ghi chú iOS từ manifest\."/);
  assert.match(stageMsg, /Release notes warning: generic fallback text was used for en-US/);
});

test("store-assets-approval hole relay formats Studio URL + asset summary and fixes all three resume traps (Ticket 01)", async (t) => {
  const dir = makeTempDir("store-studio-bridge-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const remoteDir = makeTempDir("store-studio-remote-");
  disposeDir(t, remoteDir);
  execFileSync("git", ["init", "--bare", remoteDir], { stdio: "ignore" });

  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: repoDir, stdio: "ignore" });
  const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  execFileSync("git", ["push", "-u", "origin", branch], { cwd: repoDir, stdio: "ignore" });

  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());
  acceptCommitOnRepo(factory, repoDir, "T-STUDIO-1");
  await factory.accept({ task: "T-STUDIO-1", attempt: 1, accepted_by: "lead" });
  execFileSync("git", ["push", "origin", branch], { cwd: repoDir, stdio: "ignore" });

  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "SYNTHKEY",
    ASC_ISSUER: "00000000-0000-0000-0000-000000000001",
    APPLE_TEAM_ID: "SYNTHTEAM",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  const listPlugins = async () => ({ ok: false as const, reason: "offline" });

  // 1. Paused at store-assets-approval emits Studio URL, summary, and github-actions note
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android", "ios"] });
  const holeMsgs: string[] = [];
  const stagePause = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    platforms: ["android", "ios"],
    listPlugins,
    notifyLead: ({ text }) => {
      holeMsgs.push(text);
    },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-studio-hole-1",
        status: "paused-hole",
        executionTarget: "github-actions",
        platforms: ["android", "ios"],
        phases: [
          {
            id: "prepare-day0-kit",
            state: "paused-hole",
            hole: {
              kind: "store-assets-approval",
              rawShots: ["shot-1.png", "shot-2.png"],
              candidatesFound: 4,
              locales: ["en-US", "fr-FR"],
              studioUrl: "http://127.0.0.1:4188/?run=run-studio-hole-1",
              studioCommandHint: "release-lab studio --project /repo --run run-studio-hole-1",
              openStudio: true,
            },
          },
        ],
      }),
      stderr: "",
    }),
  });
  assert.equal(stagePause.ok, true);
  if (stagePause.ok && "settled" in stagePause) await stagePause.settled;
  const holeDigest = holeMsgs.at(-1) ?? "";
  assert.match(holeDigest, /Store Asset Studio/);
  assert.match(holeDigest, /http:\/\/127\.0\.0\.1:4188\/\?run=run-studio-hole-1/);
  assert.match(holeDigest, /Raw shots \(2\): shot-1\.png, shot-2\.png/);
  assert.match(holeDigest, /Brand candidates found: 4/);
  assert.match(holeDigest, /Locales: en-US, fr-FR/);
  assert.match(holeDigest, /approving in Studio auto-commits, pushes, and wakes Supervisor to resume/i);

  // Persist paused run file under <paseoHome>/release-lab/runs so extractRunHoleInfo inspects holeKind="store-assets-approval"
  const runsDir = join(paseoHome, "release-lab", "runs");
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(
    join(runsDir, "run-studio-hole-1.json"),
    JSON.stringify({
      id: "run-studio-hole-1",
      projectRoot: repoDir,
      playbook: "staging",
      status: "paused-hole",
      executionTarget: "github-actions",
      createdAt: "2026-12-14T00:00:00Z",
      updatedAt: "2026-12-14T00:01:00Z",
      phases: [
        {
          id: "prepare-day0-kit",
          label: "Prepare Day-0 Kit",
          state: "paused-hole",
          startedAt: "2026-12-14T00:00:00Z",
          finishedAt: null,
          durationMs: null,
          hole: {
            kind: "store-assets-approval",
            executionTarget: "github-actions",
            rawShots: ["shot-1.png", "shot-2.png"],
            candidatesFound: 4,
            locales: ["en-US", "fr-FR"],
            studioUrl: "http://127.0.0.1:4188/?run=run-studio-hole-1",
          },
        },
      ],
    }),
    "utf8",
  );

  // Trap 3a: under github-actions, resume fails closed until .store-release/asset-studio.json has approved: true
  writeReleaseLabTargetSettings(paseoHome, project.slug, "github-actions");
  const blockedNoApproval = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "resume",
    runId: "run-studio-hole-1",
    resolution: { approved: true },
    listPlugins,
    runner: async () => {
      throw new Error("runner must not execute before asset-studio approval check");
    },
  });
  assert.equal(blockedNoApproval.ok, false);
  if (!blockedNoApproval.ok) {
    assert.match(blockedNoApproval.message, /asset-studio\.json/i);
  }

  // Write approved: true alongside an unrelated dirty file -> Trap 3b fails closed with root-dirty before committing or pushing
  mkdirSync(join(repoDir, ".store-release"), { recursive: true });
  writeFileSync(join(repoDir, ".store-release", "asset-studio.json"), JSON.stringify({ approved: true }), "utf8");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "unrelated.ts"), "export const dirty = true;\n", "utf8");
  const blockedDirty = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "resume",
    runId: "run-studio-hole-1",
    resolution: { approved: true },
    listPlugins,
    runner: async () => {
      throw new Error("runner must not execute on unrelated dirty working tree");
    },
  });
  assert.equal(blockedDirty.ok, false);
  if (!blockedDirty.ok) {
    assert.equal(blockedDirty.code, "root-dirty");
    assert.match(blockedDirty.message, /src\/unrelated\.ts/);
  }
  assert.notEqual(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim(), "");
  rmSync(join(repoDir, "src"), { recursive: true, force: true });
  rmSync(join(repoDir, ".store-release"), { recursive: true, force: true });

  // Land app.json declaring a custom Expo icon path, then leave approved asset-studio.json + custom icon dirty on root:
  // safety net auto-commits allowlisted Studio files, passes checkRepoReleaseIntegrity, and Trap 3 pushes HEAD to origin.
  await landAcceptedCommit(
    factory,
    repoDir,
    "T-STUDIO-APPJSON",
    "app.json",
    JSON.stringify({ expo: { icon: "./assets/brand/custom-icon.png" } }),
  );
  mkdirSync(join(repoDir, ".store-release"), { recursive: true });
  writeFileSync(join(repoDir, ".store-release", "asset-studio.json"), JSON.stringify({ approved: true }), "utf8");
  mkdirSync(join(repoDir, "assets", "brand"), { recursive: true });
  writeFileSync(join(repoDir, "assets", "brand", "custom-icon.png"), "PNGDATA", "utf8");

  // Trap 2a: resume settles at another paused-hole -> pendingRequest MUST NOT be cleared
  const resumeToSecondHole = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "resume",
    runId: "run-studio-hole-1",
    resolution: { approved: true },
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-studio-hole-1",
        status: "paused-hole",
        phases: [{ id: "console-setup", state: "paused-hole", hole: { kind: "manual-console-step" } }],
      }),
      stderr: "",
    }),
  });
  assert.equal(
    resumeToSecondHole.ok,
    true,
    resumeToSecondHole.ok
      ? "Trap 1: resume with approved:true allowed on non-production store-assets-approval"
      : `Trap 1 unexpected failure [${resumeToSecondHole.code}]: ${resumeToSecondHole.message}`,
  );
  if (resumeToSecondHole.ok && "settled" in resumeToSecondHole) await resumeToSecondHole.settled;
  const localHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  const remoteHead = execFileSync("git", ["rev-parse", `refs/heads/${branch}`], { cwd: remoteDir, encoding: "utf8" }).trim();
  assert.equal(remoteHead, localHead, "Trap 3 pushes auto-committed approved assets to origin before invoking runner");
  assert.notEqual(readStoreReleaseRequest(stateDir, project.slug), undefined, "Trap 2: second paused-hole keeps pendingRequest");

  // Trap 2b: resume settling at completed clears pendingRequest
  writeReleaseLabTargetSettings(paseoHome, project.slug, "local");
  const resumeComplete = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "resume",
    runId: "run-studio-hole-1",
    resolution: { done: true },
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: "run-studio-hole-1", status: "completed" }),
      stderr: "",
    }),
  });
  assert.equal(resumeComplete.ok, true);
  if (resumeComplete.ok && "settled" in resumeComplete) await resumeComplete.settled;
  assert.equal(readStoreReleaseRequest(stateDir, project.slug), undefined, "completed resume clears pendingRequest");
});

test("surface-rpc storeReleaseStudioOpen spawns, reuses per canonical root, restarts on runId change, and stops on shutdown", async (t) => {
  const dir = makeTempDir("store-studio-rpc-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  installFakeRunnerPlugin(paseoHome);
  const repoDir = makeMobileRepo(dir, ["android"]);

  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir });
  t.after(() => factory.history.stop());

  const { createSurfaceHandlers } = await import("../plugin/server/surface-rpc.ts");
  const launches: Array<{ runId?: string; projectSlug?: string; managedBy?: string; stopped: boolean }> = [];
  const handlers = createSurfaceHandlers({
    home: paseoHome,
    stateDir,
    factory,
    daemon: {} as never,
    storeReleaseRunnerProbe: async () => ({
      installed: true,
      enabled: true,
      status: "running",
      path: join(paseoHome, "plugins", "factory-release-lab"),
      binPath: join(paseoHome, "plugins", "factory-release-lab", "bin", "release-lab.mjs"),
    }),
    storeReleaseStudioLauncher: async (input) => {
      const rec = {
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.projectSlug !== undefined ? { projectSlug: input.projectSlug } : {}),
        ...(input.managedBy !== undefined ? { managedBy: input.managedBy } : {}),
        stopped: false,
      };
      launches.push(rec);
      const url = `http://127.0.0.1:${4200 + launches.length}/${input.runId ?? ""}`;
      return {
        ok: true as const,
        url,
        urls: [url],
        commandHint: `release-lab studio --project ${JSON.stringify(input.projectRoot)}`,
        stop: () => {
          rec.stopped = true;
        },
      };
    },
  });

  const first = await handlers.storeReleaseStudioOpen({ project: project.slug, runId: "run-1" });
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.url, "http://127.0.0.1:4201/run-1");
  assert.equal(launches.length, 1);
  assert.equal(launches[0]!.projectSlug, project.slug);
  assert.equal(launches[0]!.managedBy, "paseo-factory");

  // Reusing same canonical root + same runId (or omitted runId) returns cached URL without spawning again
  const reused = await handlers.storeReleaseStudioOpen({ projectRoot: join(repoDir, "."), runId: "run-1" });
  assert.equal(reused.ok, true);
  if (reused.ok) assert.equal(reused.url, "http://127.0.0.1:4201/run-1");
  assert.equal(launches.length, 1);

  // Changing runId stops prior studio and spawns new one
  const second = await handlers.storeReleaseStudioOpen({ project: project.slug, runId: "run-2" });
  assert.equal(second.ok, true);
  if (second.ok) assert.equal(second.url, "http://127.0.0.1:4202/run-2");
  assert.equal(launches.length, 2);
  assert.equal(launches[0]!.stopped, true);
  assert.equal(launches[1]!.stopped, false);

  // handlers.stop() tears down remaining tracked Studio processes
  await handlers.stop();
  assert.equal(launches[1]!.stopped, true);
});

test("inspectStoreAssetsStatus and lead_store_release action=assets run screenshot-studio without Vault credentials and enforce target=assets matching", async (t) => {
  const dir = makeTempDir("store-assets-action-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  installFakeRunnerPlugin(paseoHome);
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);

  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  assert.equal(inspectStoreAssetsStatus(repoDir), "not-set");

  mkdirSync(join(repoDir, ".store-release", "brand", "candidates"), { recursive: true });
  writeFileSync(join(repoDir, ".store-release", "brand", "candidates", "01-mark.svg"), "<svg/>");
  assert.equal(inspectStoreAssetsStatus(repoDir), "draft");

  writeFileSync(join(repoDir, ".store-release", "asset-studio.json"), JSON.stringify({ approved: true }));
  assert.equal(inspectStoreAssetsStatus(repoDir), "approved");

  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "assets" });

  const pluginDir = join(paseoHome, "plugins", "factory-release-lab", "ver-001", "plugin");
  const listPlugins = async () => ({
    ok: true as const,
    plugins: [{ id: "factory-release-lab", enabled: true, status: "running" as const, path: pluginDir }],
  });

  // No Vault credentials configured — `stage` must fail with vault-credentials-missing (after target mismatch),
  // whereas `assets` runs `screenshot-studio` cleanly without Vault credentials.
  const wrongStage = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins,
  });
  assert.equal(wrongStage.ok, false);
  if (!wrongStage.ok) assert.equal(wrongStage.code, "no-store-release-intent");

  const seenArgs: string[][] = [];
  const assetsRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "assets",
    listPlugins,
    runner: async (call) => {
      seenArgs.push([...call.args]);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "run-assets-1",
          playbook: "screenshot-studio",
          status: "paused-hole",
          platforms: ["android", "ios"],
          pausedAtHole: {
            phase: "phase-3-e2e-and-screenshots",
            kind: "store-assets-approval",
            payload: {
              rawShots: [],
              candidatesFound: 2,
              locales: ["en-US"],
              recommendedTab: "brand",
              note: "No raw screenshots captured yet — review Brand & Icon first.",
            },
          },
        }),
        stderr: "",
      };
    },
  });
  assert.equal(assetsRes.ok, true, assetsRes.ok ? "" : `${assetsRes.code}: ${assetsRes.message}`);
  if (assetsRes.ok && "settled" in assetsRes) await assetsRes.settled;
  assert.ok(seenArgs[0]?.includes("--playbook"));
  assert.equal(seenArgs[0]?.[seenArgs[0].indexOf("--playbook") + 1], "screenshot-studio");
});

test("surface-rpc storeReleaseAssetsPrep dispatches vacant and live Supervisors and refuses non-mobile Projects", async (t) => {
  const dir = makeTempDir("store-assets-prep-rpc-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const mobileRepo = makeMobileRepo(dir, ["android"]);
  const webRepo = join(dir, "web-app");
  mkdirSync(webRepo, { recursive: true });
  writeFileSync(join(webRepo, "package.json"), JSON.stringify({ name: "web-app" }));
  gitCommitAll(webRepo);

  const mobileProj = ensureProjectRegistered(stateDir, mobileRepo);
  const webProj = ensureProjectRegistered(stateDir, webRepo);
  assert.ok(mobileProj.ok && webProj.ok);
  assert.deepEqual(detectMobilePlatforms(webRepo), []);

  const factory = createFactory({ stateDir });
  t.after(() => factory.history.stop());

  const { createSurfaceHandlers } = await import("../plugin/server/surface-rpc.ts");
  const sentMessages: Array<{ agentId: string; text: string }> = [];
  let createdCount = 0;
  const agentsList: Array<{
    id: string;
    provider: string;
    title: string | null;
    status: string;
    model: string | null;
    labels: Record<string, string>;
    archivedAt: string | null;
    cwd: string;
  }> = [];

  const fakeDaemon = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "anthropic", available: true }] }),
      listModels: async () => ({ models: [{ id: "claude-sonnet-4-5", label: "Sonnet" }] }),
    },
    agents: {
      list: async () => ({ entries: agentsList.map((agent) => ({ agent })) }),
      create: async (opts: { config: { provider: string }; cwd: string; title: string; labels: Record<string, string> }) => {
        createdCount += 1;
        const id = `sup-${createdCount}`;
        agentsList.push({
          id,
          provider: opts.config.provider,
          title: opts.title,
          status: "idle",
          model: null,
          labels: opts.labels,
          archivedAt: null,
          cwd: opts.cwd,
        });
        return { id };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sentMessages.push({ agentId: id, text });
        },
        archive: async () => {},
      }),
    },
  };

  const handlers = createSurfaceHandlers({
    home: paseoHome,
    stateDir,
    factory,
    daemon: fakeDaemon as never,
  });

  // 1. Refuses non-mobile project
  const nonMobile = await handlers.storeReleaseAssetsPrep({ projectRoot: webRepo });
  assert.equal(nonMobile.ok, false);
  if (!nonMobile.ok) assert.equal(nonMobile.code, "not-mobile-project");

  // 2. Vacant Supervisor in mode: "off" -> creates Supervisor and sends directive
  const vacantRes = await handlers.storeReleaseAssetsPrep({ projectRoot: mobileRepo });
  assert.equal(vacantRes.ok, true);
  if (vacantRes.ok) {
    assert.equal(vacantRes.created, true);
    assert.equal(vacantRes.mode, "off");
    assert.equal(vacantRes.assetsStatus, "not-set");
    assert.equal(vacantRes.agentId, "sup-1");
  }
  assert.equal(createdCount, 1);
  assert.match(sentMessages[0]?.text ?? "", /Store assets prep/);
  assert.match(sentMessages[0]?.text ?? "", /100% of `manifest\.locales`/);
  assert.match(sentMessages[0]?.text ?? "", /zero placeholder boilerplate/i);
  assert.match(sentMessages[0]?.text ?? "", /Store release mode is currently off/);
  assert.match(sentMessages[0]?.text ?? "", /art-direction\.json/);
  assert.match(sentMessages[0]?.text ?? "", /\*\.icon\.html/);
  assert.match(sentMessages[0]?.text ?? "", /studio-preview --strict/);
  assert.match(sentMessages[0]?.text ?? "", /store-simulation-sheet\.png/);
  assert.match(sentMessages[0]?.text ?? "", /reviewer.*--out \/tmp\/preview-/);

  // 3. Live Supervisor in mode: "on-request" -> reuses same agent and sends action: "assets" guidance
  setProjectStoreReleaseSettings(stateDir, mobileProj.slug, { mode: "on-request" });
  const liveRes = await handlers.storeReleaseAssetsPrep({ projectRoot: mobileRepo });
  assert.equal(liveRes.ok, true);
  if (liveRes.ok) {
    assert.equal(liveRes.created, false);
    assert.equal(liveRes.agentId, "sup-1");
    assert.equal(liveRes.mode, "on-request");
  }
  assert.equal(createdCount, 1);
  assert.match(sentMessages[1]?.text ?? "", /target: "assets"/);
});

test("ADR 0091: runStoreReleaseProbe and Spool store-release probe attach consoleGuideDigest surfacing non-secret serviceAccountEmail, legal URLs, signed .aab path, and copy fields without secrets", async (t) => {
  const dir = makeTempDir("store-probe-console-guide-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);

  installFakeRunnerPlugin(paseoHome);
  const pluginDir = join(paseoHome, "plugins", "factory-release-lab", "ver-001", "plugin");
  const listPlugins = async () => ({
    ok: true as const,
    plugins: [{ id: "factory-release-lab", path: pluginDir, enabled: true, status: "running" as const }],
  });

  const synthServiceAccountEmail = "release-bot@example.iam.gserviceaccount.com";
  const synthPrivateKey = "-----BEGIN PRIVATE KEY-----\nSYNTH_PRIVATE_KEY_NEVER_SURFACE\n-----END PRIVATE KEY-----";
  const synthKeyId = "synth-private-key-id-999";
  const synthStorePass = "SYNTH_KEYSTORE_PASS_NEVER_SURFACE";
  mkdirSync(join(paseoHome, "vault-runtime", "secrets", "shared"), { recursive: true });
  writeFileSync(
    join(paseoHome, "vault-runtime", "secrets", "shared", "gplay-service-account.json"),
    JSON.stringify({
      type: "service_account",
      client_email: synthServiceAccountEmail,
      private_key: synthPrivateKey,
      private_key_id: synthKeyId,
    }),
  );
  writeFileSync(
    join(paseoHome, "vault-runtime", "env.json"),
    JSON.stringify({
      GPLAY_KEY_PATH: join(paseoHome, "vault-runtime", "secrets", "shared", "gplay-service-account.json"),
      RELEASE_LAB_KEYSTORE_STOREPASS: synthStorePass,
    }),
  );
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });

  const signedAabPath = join(repoDir, "app", "build", "outputs", "bundle", "prodRelease", "app-prod-release.aab");
  const privacyUrl = "https://daymanondev.github.io/privacy/pos-tax-android/";
  const supportUrl = "https://daymanondev.github.io/privacy/pos-tax-android/support/";
  const probeWithGuidePayload = {
    ok: true,
    platforms: ["android"],
    stores: { android: { status: "day0", appExists: false } },
    packageName: "eu.bdpos.pos",
    consoleGuide: {
      consoleGuideVersion: "1.0",
      appName: "BD POS Tax",
      slug: "pos-tax-android",
      serviceAccountEmail: synthServiceAccountEmail,
      platforms: ["android"],
      completedByApi: [],
      antiRejectionWarnings: [
        {
          id: "w-1",
          platform: "android",
          title: "First manual .aab upload",
          lesson: "Upload signed prodRelease .aab once manually to Internal testing.",
          matchedTraits: ["day0"],
        },
      ],
      sections: [
        {
          platform: "android",
          title: "Google Play Console",
          steps: [
            {
              order: 1,
              title: "Create app & grant Service Account Admin",
              menuPath: "All apps > Create app",
              url: "https://play.google.com/console",
              instructions: [
                `Invite ${synthServiceAccountEmail} with Account-level Admin permissions.`,
                `Upload signed AAB from ${signedAabPath} to Testing > Internal testing.`,
              ],
              copyFields: [
                { id: "gplay-app-name", label: "App Name", value: "BD POS Tax" },
                { id: "gplay-package", label: "Package Name", value: "eu.bdpos.pos" },
                { id: "gplay-service-account-email", label: "Service Account Email (Grant Admin)", value: synthServiceAccountEmail },
                { id: "gplay-privacy-url", label: "Privacy Policy URL", value: privacyUrl },
                { id: "gplay-support-url", label: "Support URL", value: supportUrl },
                { id: "gplay-aab-path", label: "Signed AAB Path", value: signedAabPath },
              ],
              answers: [
                { question: "Free or paid?", answer: "Free", reason: "No upfront purchase price" },
              ],
            },
          ],
        },
      ],
    },
  };

  // 1. storeReleaseProject(action: "probe") with consoleGuide attaches consoleGuideDigest
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  const directProbe = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "probe",
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify(probeWithGuidePayload),
      stderr: "",
    }),
  });
  assert.equal(directProbe.ok, true);
  if (directProbe.ok && directProbe.action === "probe") {
    assert.ok(directProbe.consoleGuideDigest !== undefined, "consoleGuideDigest attached when probe.consoleGuide is present");
    const digest = directProbe.consoleGuideDigest;
    assert.match(digest, /## Console handoff guide \(version 1\.0\)/);
    assert.match(digest, new RegExp(`Service Account Email \\(Grant Admin\\): ${synthServiceAccountEmail}`));
    assert.match(digest, /Privacy Policy URL: https:\/\/daymanondev\.github\.io\/privacy\/pos-tax-android\//);
    assert.match(digest, /Support URL: https:\/\/daymanondev\.github\.io\/privacy\/pos-tax-android\/support\//);
    assert.match(digest, /Signed AAB Path: .*app-prod-release\.aab/);
    assert.match(digest, /App Name: BD POS Tax/);
    assert.match(digest, /Package Name: eu\.bdpos\.pos/);
    assert.match(digest, /Free or paid\? -> Free/);
    assert.equal(digest.includes("SYNTH_PRIVATE_KEY_NEVER_SURFACE"), false);
    assert.equal(digest.includes(synthKeyId), false);
    assert.equal(digest.includes(synthStorePass), false);
  }

  // 2. Spool store-release probe attaches consoleGuideDigest + summary marker, and omits when probe.consoleGuide is absent
  factory.history.stop();
  const registry = createFactoryRegistry({ stateDir });
  t.after(() => registry.stop());

  const spoolWithGuide = await handleSpoolRequest(
    registry.root,
    { id: "sr-probe-guide", kind: "store-release", action: "probe", workspace: repoDir, projectSlug: project.slug, seat: "lead" },
    {
      home: paseoHome,
      listPlugins,
      storeReleaseRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify(probeWithGuidePayload),
        stderr: "",
      }),
    },
    registry,
  );
  assert.equal(spoolWithGuide.ok, true);
  if (spoolWithGuide.ok) {
    assert.match(String(spoolWithGuide.summary), /Console handoff guide ready/);
    const digest = (spoolWithGuide as { consoleGuideDigest?: string }).consoleGuideDigest ?? "";
    assert.match(digest, /## Console handoff guide \(version 1\.0\)/);
    assert.ok(digest.includes(synthServiceAccountEmail));
    assert.ok(digest.includes(privacyUrl));
    assert.ok(digest.includes(supportUrl));
    assert.ok(digest.includes(signedAabPath));
    assert.equal(digest.includes("SYNTH_PRIVATE_KEY_NEVER_SURFACE"), false);
    assert.equal(digest.includes(synthKeyId), false);
    assert.equal(digest.includes(synthStorePass), false);
  }

  const spoolWithoutGuide = await handleSpoolRequest(
    registry.root,
    { id: "sr-probe-no-guide", kind: "store-release", action: "probe", workspace: repoDir, projectSlug: project.slug, seat: "lead" },
    {
      home: paseoHome,
      listPlugins,
      storeReleaseRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, platforms: ["android"], stores: { android: { status: "ready", appExists: true } } }),
        stderr: "",
      }),
    },
    registry,
  );
  assert.equal(spoolWithoutGuide.ok, true);
  if (spoolWithoutGuide.ok) {
    assert.equal("consoleGuideDigest" in spoolWithoutGuide, false);
    assert.doesNotMatch(String(spoolWithoutGuide.summary), /Console handoff guide ready/);
  }
});

test("Q1+Q4: formatConsoleHandoffGuideDigest surfaces scope, serviceAccountStatus, and automatedByApi, and paused-hole omits Resolution spec JSON", async (t) => {
  const dir = makeTempDir("store-release-q4-digest-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-Q4-DIGEST");
  await factory.accept({ task: "T-Q4-DIGEST", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, { GPLAY_KEY_PATH: "/tmp/synth-gplay.json" });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  const notifications: Array<{ slug: string; text: string }> = [];
  const res = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => { notifications.push(n); },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "run-q4-1",
        playbook: "stage-release",
        status: "paused-hole",
        phases: [{ id: "phase-2-day0-and-signing", state: "paused-hole", hole: "day0-store-init" }],
        pausedAtHole: {
          phase: "phase-2-day0-and-signing",
          kind: "day0-store-init",
          resolutionSpec: { kind: "day0-store-init", type: "object", properties: { appShellsCreated: "boolean" } },
          payload: {
            packageName: "eu.bdpos.pos",
            consoleGuide: {
              consoleGuideVersion: "2026-11",
              scope: "staging-unlock",
              appName: "BDPOS Mobile",
              slug: "pos-tax-android",
              platforms: ["android"],
              serviceAccountEmail: "gplay@example.iam.gserviceaccount.com",
              serviceAccountStatus: "active-on-account",
              completedByApi: [],
              automatedByApi: [
                { platform: "android", label: "Google Play Data Safety CSV", detail: "Synced automatically after unlock" },
              ],
              antiRejectionWarnings: [],
              sections: [
                {
                  id: "android",
                  platform: "android",
                  title: "Google Play Console",
                  steps: [
                    {
                      id: "gplay-create-app",
                      order: 1,
                      title: "Create App Shell",
                      menuPath: "Google Play Console > All apps > Create app",
                      instructions: ["Google Play binds eu.bdpos.pos from Step 2 .aab."],
                      copyFields: [{ id: "app-name", label: "App Name", value: "BDPOS Mobile" }],
                      answers: [],
                    },
                  ],
                },
              ],
            },
          },
        },
      }),
      stderr: "",
    }),
  });
  assert.equal(res.ok, true);
  if (res.ok && "settled" in res) await res.settled;

  const text = notifications[0]?.text ?? "";
  assert.match(text, /Scope: staging-unlock/);
  assert.match(text, /Service Account Email \(Active on Account\): gplay@example\.iam\.gserviceaccount\.com/);
  assert.match(text, /^### Automated by API right after unlock$/m);
  assert.match(text, /Google Play Data Safety CSV — Synced automatically after unlock/);
  assert.doesNotMatch(text, /^Resolution spec:/m, "must omit raw Resolution spec JSON when consoleGuide is formatted");
  assert.match(text, /Owner's language.*3 concise blocks.*no raw JSON/i);
});

test("ADR 0094: consumeStudioEventsSweep processes approved, changes-requested, blocked, resumedLocally, standalone, and Product events idempotently", async (t) => {
  const dir = makeTempDir("studio-events-sweep-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const eventsDir = join(paseoHome, "release-lab", "studio-events");
  const runsDir = join(paseoHome, "release-lab", "runs");
  mkdirSync(eventsDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });

  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);

  // Register a second project as primary in a Product to verify projectSlug is preserved in notifySupervisor
  const primaryDir = join(dir, "web-primary");
  mkdirSync(primaryDir, { recursive: true });
  writeFileSync(join(primaryDir, "README.md"), "# Web\n");
  gitCommitAll(primaryDir);
  const primaryProj = ensureProjectRegistered(stateDir, primaryDir);
  assert.ok(primaryProj.ok);
  writeProductRegistration(stateDir, {
    schemaVersion: 1,
    slug: "suite-product",
    name: "Suite Product",
    primaryProject: primaryProj.slug,
    topologyRevision: 1,
    members: [
      { slug: primaryProj.slug, role: "web", dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
      { slug: project.slug, role: "mobile", dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
    ],
    createdAt: "2026-12-17T00:00:00Z",
    updatedAt: "2026-12-17T00:00:00Z",
  });

  const writeEvent = (filename: string, payload: unknown) => {
    writeFileSync(join(eventsDir, filename), JSON.stringify(payload, null, 2), "utf8");
  };

  // 1. Approved + paused-hole on store-assets-approval + resumedLocally=false -> auto-commits & instructs resume
  mkdirSync(join(repoDir, ".store-release", "brand"), { recursive: true });
  mkdirSync(join(repoDir, "app", "src", "main", "res", "drawable-nodpi"), { recursive: true });
  writeFileSync(join(repoDir, ".store-release", "asset-studio.json"), JSON.stringify({ approved: true }), "utf8");
  writeFileSync(join(repoDir, "app", "src", "main", "res", "drawable-nodpi", "ic_launcher_studio_foreground.png"), "PNG", "utf8");
  writeFileSync(
    join(runsDir, "run-paused-1.json"),
    JSON.stringify({
      id: "run-paused-1",
      playbook: "stage-release",
      status: "paused-hole",
      projectRoot: repoDir,
      pausedAtHole: { kind: "store-assets-approval", phase: "phase-3-e2e-and-screenshots" },
    }),
    "utf8",
  );
  writeEvent("studio-001.json", {
    schemaVersion: 1,
    id: "studio-001",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    runId: "run-paused-1",
    executionTarget: "github-actions",
    writtenFiles: [
      ".store-release/asset-studio.json",
      "app/src/main/res/drawable-nodpi/ic_launcher_studio_foreground.png",
    ],
    unwiredTargets: [],
    copyWarnings: [
      {
        locale: "vi-VN",
        scope: "slide",
        slideId: "slide-1",
        field: "headline",
        reason: "identical-to-english",
        value: "Track taxes",
        message: "Matches en-US copy",
      },
    ],
    resumedLocally: false,
    createdAt: "2026-12-17T01:00:00Z",
  });

  const ensuredCalls: Array<{ projectSlug: string; projectRoot: string }> = [];
  const supervisorNotices: Array<{ projectSlug: string; requestId: string; text: string }> = [];

  // Run two concurrent sweeps to verify atomic claim + per-home lock
  const [r1, r2] = await Promise.all([
    consumeStudioEventsSweep({
      paseoHome,
      stateDir,
      ensureSupervisorWakeup: async (inp) => {
        ensuredCalls.push(inp);
      },
      notifySupervisor: async (inp) => {
        supervisorNotices.push(inp);
      },
    }),
    consumeStudioEventsSweep({
      paseoHome,
      stateDir,
      ensureSupervisorWakeup: async (inp) => {
        ensuredCalls.push(inp);
      },
      notifySupervisor: async (inp) => {
        supervisorNotices.push(inp);
      },
    }),
  ]);
  assert.equal(r1.processed + r2.processed, 1, "concurrent sweeps must claim studio-001 exactly once");
  assert.equal(supervisorNotices.length, 1);
  assert.equal(supervisorNotices[0]!.projectSlug, project.slug, "must pass member project.slug, not anchorSlug");
  assert.equal(supervisorNotices[0]!.requestId, "studio-event:studio-001");
  assert.match(supervisorNotices[0]!.text, /supervisor_dispatch_lead/);
  assert.match(supervisorNotices[0]!.text, /resumeRunId: "run-paused-1"/);
  assert.match(supervisorNotices[0]!.text, /target: "staging"/);
  assert.match(supervisorNotices[0]!.text, /Copy warnings \(1, approved anyway by Owner; locales: vi-VN\)/);
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim(), "");
  assert.equal(existsSync(join(eventsDir, "processed", "studio-001.json")), true);

  // 2. Approved with resumedLocally=true -> commits any dirty studio files, posts confirmation only (no double-resume)
  writeEvent("studio-002.json", {
    schemaVersion: 1,
    id: "studio-002",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    runId: "run-paused-1",
    executionTarget: "local",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: [],
    copyWarnings: [],
    resumedLocally: true,
    createdAt: "2026-12-17T01:01:00Z",
  });
  await consumeStudioEventsSweep({
    paseoHome,
    stateDir,
    notifySupervisor: async (inp) => {
      supervisorNotices.push(inp);
    },
  });
  assert.equal(supervisorNotices.length, 2);
  assert.match(supervisorNotices[1]!.text, /already resumed locally/i);
  assert.match(supervisorNotices[1]!.text, /do NOT dispatch another resume/i);
  assert.doesNotMatch(supervisorNotices[1]!.text, /supervisor_dispatch_lead/);

  // 3. Approved with unwiredTargets=["android"] -> blocked, never resumes
  writeEvent("studio-003.json", {
    schemaVersion: 1,
    id: "studio-003",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    runId: "run-paused-1",
    executionTarget: "github-actions",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: ["android"],
    copyWarnings: [],
    resumedLocally: false,
    createdAt: "2026-12-17T01:02:00Z",
  });
  await consumeStudioEventsSweep({
    paseoHome,
    stateDir,
    notifySupervisor: async (inp) => {
      supervisorNotices.push(inp);
    },
  });
  assert.equal(supervisorNotices.length, 3);
  assert.match(supervisorNotices[2]!.text, /Unwired native icon targets: android/);
  assert.match(supervisorNotices[2]!.text, /\.store-release\/brand\/export\//);
  assert.match(supervisorNotices[2]!.text, /Do NOT resume automatically/);

  // 4. changes-requested -> auto-commits draft with draft commit message + wakes Supervisor with note/context + archetype
  writeFileSync(join(repoDir, ".store-release", "asset-studio.json"), JSON.stringify({ approved: false, draft: true }), "utf8");
  writeEvent("studio-004.json", {
    schemaVersion: 1,
    id: "studio-004",
    kind: "changes-requested",
    projectRoot: repoDir,
    projectSlug: project.slug,
    runId: "run-paused-1",
    executionTarget: "github-actions",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: [],
    copyWarnings: [],
    note: "Make slide 2 Vietnamese headline shorter",
    context: { tab: "screenshots", locale: "vi-VN", slideId: "slide-2", archetype: "ui-callout" },
    createdAt: "2026-12-17T01:03:00Z",
  });
  await consumeStudioEventsSweep({
    paseoHome,
    stateDir,
    notifySupervisor: async (inp) => {
      supervisorNotices.push(inp);
    },
  });
  assert.equal(supervisorNotices.length, 4);
  assert.match(supervisorNotices[3]!.text, /Make slide 2 Vietnamese headline shorter/);
  assert.match(supervisorNotices[3]!.text, /tab=screenshots, locale=vi-VN, slideId=slide-2/);
  assert.match(supervisorNotices[3]!.text, /^- Slide archetype: ui-callout$/m);
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim(), "");
  assert.equal(
    execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: repoDir, encoding: "utf8" }).trim(),
    "chore(store-assets): save Store Asset Studio draft",
  );

  // 5. Approved blocked by unrelated dirty file on root -> fails closed, reports blockedPaths
  writeFileSync(join(repoDir, "dirty-code.ts"), "export const x = 1;\n", "utf8");
  writeFileSync(join(repoDir, ".store-release", "asset-studio.json"), JSON.stringify({ approved: true }), "utf8");
  writeEvent("studio-005.json", {
    schemaVersion: 1,
    id: "studio-005",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    runId: "run-paused-1",
    executionTarget: "github-actions",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: [],
    copyWarnings: [],
    resumedLocally: false,
    createdAt: "2026-12-17T01:04:00Z",
  });
  await consumeStudioEventsSweep({
    paseoHome,
    stateDir,
    notifySupervisor: async (inp) => {
      supervisorNotices.push(inp);
    },
  });
  assert.equal(supervisorNotices.length, 5);
  assert.match(supervisorNotices[4]!.text, /Auto-commit blocked/);
  assert.match(supervisorNotices[4]!.text, /Blocked paths on <project-root>: dirty-code\.ts/);
  assert.match(supervisorNotices[4]!.text, /Do NOT resume automatically/);
  rmSync(join(repoDir, "dirty-code.ts"), { force: true });

  // 6. Malformed JSON is archived in processed/ without crashing
  writeFileSync(join(eventsDir, "studio-006-bad.json"), "{not-json", "utf8");
  const badRes = await consumeStudioEventsSweep({
    paseoHome,
    stateDir,
    notifySupervisor: async (inp) => {
      supervisorNotices.push(inp);
    },
  });
  assert.equal(badRes.errors, 1);
  assert.equal(existsSync(join(eventsDir, "processed", "studio-006-bad.json")), true);
  assert.equal(parseStudioEventRecord({ id: "x", kind: "approved" }), null);
});

test("local stage-release auto-commits pre-existing and runner-generated .store-release/manifest.json + toolchain.screenshotOutputDir PNGs across sequential iOS -> Android stage and executeAcceptance without manual git commit", async (t) => {
  const dir = makeTempDir("store-release-local-autocommit-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeMobileRepo(dir, ["android", "ios"]);
  mkdirSync(join(repoDir, ".store-release"), { recursive: true });
  mkdirSync(join(repoDir, "store-assets", "screenshots"), { recursive: true });
  writeFileSync(
    join(repoDir, ".store-release", "manifest.json"),
    JSON.stringify({ schemaVersion: 1, platforms: ["android", "ios"], toolchain: { screenshotOutputDir: "store-assets/screenshots" } }, null, 2),
  );
  writeFileSync(join(repoDir, "store-assets", "screenshots", "01-splash.png"), "raw-v0\n");
  gitCommitAll(repoDir, "seed store-release manifest and screenshots");

  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  acceptCommitOnRepo(factory, repoDir, "T-LOCAL-AUTOCOMMIT");
  await factory.accept({ task: "T-LOCAL-AUTOCOMMIT", attempt: 1, accepted_by: "lead" });
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/synth-asc.p8",
    ASC_KEY_ID: "KEY123",
    ASC_ISSUER: "ISSUER456",
    APPLE_TEAM_ID: "TEAM789",
    GPLAY_KEY_PATH: "/tmp/synth-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });

  // Simulate exact goal-partner state: 7 dirty files left from an earlier local Phase 2-3 run
  writeFileSync(
    join(repoDir, ".store-release", "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      platforms: ["android", "ios"],
      toolchain: { screenshotOutputDir: "store-assets/screenshots" },
      compliance: { supportUrl: "https://daymanondev.github.io/privacy/goal-partner/support/" },
    }, null, 2),
  );
  writeFileSync(join(repoDir, "store-assets", "screenshots", "01-splash.png"), "raw-v1\n");
  writeFileSync(join(repoDir, "store-assets", "screenshots", "02-home.png"), "raw-v1-new\n");

  const leadNotices: Array<{ slug: string; text: string }> = [];
  const iosStage = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    platforms: ["ios"],
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    notifyLead: (n) => {
      leadNotices.push(n);
    },
    runner: async ({ args }) => {
      assert.deepEqual(args.slice(0, 3), ["run", "--playbook", "testflight"]);
      // Simulate runner mutating raw PNGs and creating ephemeral build/framed outputs
      writeFileSync(join(repoDir, "store-assets", "screenshots", "01-splash.png"), "raw-v2-ios\n");
      mkdirSync(join(repoDir, ".store-release", "build", "GoalPartner.xcarchive"), { recursive: true });
      writeFileSync(join(repoDir, ".store-release", "build", "GoalPartner.xcarchive", "Info.plist"), "<plist/>\n");
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "run-local-ios", playbook: "testflight", status: "completed", platforms: ["ios"] }),
        stderr: "",
      };
    },
  });
  assert.equal(iosStage.ok, true, iosStage.ok ? "ok" : iosStage.message);
  if (iosStage.ok && "settled" in iosStage) await iosStage.settled;
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim(), "");
  assert.equal(
    execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: repoDir, encoding: "utf8" }).trim(),
    "chore(store-release): sync Store release manifest and raw screenshots",
  );
  assert.equal(
    execFileSync("git", ["ls-files", ".store-release/build"], { cwd: repoDir, encoding: "utf8" }).trim(),
    "",
  );

  // Immediately run sequential Android stage without any manual git commit
  const androidStage = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: repoDir,
    action: "stage",
    platforms: ["android"],
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    runner: async () => {
      writeFileSync(join(repoDir, "store-assets", "screenshots", "01-splash.png"), "raw-v3-android\n");
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "run-local-android", playbook: "stage-release", status: "completed", platforms: ["android"] }),
        stderr: "",
      };
    },
  });
  assert.equal(androidStage.ok, true, androidStage.ok ? "ok" : androidStage.message);
  if (androidStage.ok && "settled" in androidStage) await androidStage.settled;
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim(), "");

  // Dirty raw PNG on root again, then accept a Peer task touching README.md via executeAcceptance (lead_merge)
  writeFileSync(join(repoDir, "store-assets", "screenshots", "01-splash.png"), "raw-v4-dirty\n");
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  const wt = prepareTaskWorktree({ stateDir, workspace: repoDir, task: "T-MERGE-CLEAN", base: baseSha });
  assert.equal(wt.ok, true);
  if (!wt.ok) return;
  writeFileSync(join(wt.path, "README.md"), "# Updated by Peer\n");
  execFileSync("git", ["add", "README.md"], { cwd: wt.path });
  execFileSync("git", ["commit", "-m", "docs: peer update"], { cwd: wt.path });
  const peerSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt.path, encoding: "utf8" }).trim();
  factory.setContract({ task: "T-MERGE-CLEAN", workspace: repoDir, gate: "true", artifact: "README.md", scope: ["README.md"], base: baseSha });
  factory.requestSpawn({ task: "T-MERGE-CLEAN", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });
  const claim = await factory.claim({ task: "T-MERGE-CLEAN", sha: peerSha, handoff: { outcome: "complete", scope: "README.md", verification: "ok", unknowns: "none" } });
  assert.equal(claim.verdict, "green");
  const accepted = await executeAcceptance(
    factory,
    { task: "T-MERGE-CLEAN", attempt: claim.attempt },
    { authority: "lead", home: paseoHome, cleanup: async () => ({}) as never },
  );
  assert.equal(accepted.landing, "landed");
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim(), "");
});

test("v4 inspectStoreAssetsStatus returns draft for art-direction.json and *.icon.html candidates, and parseStudioEventRecord preserves archetype", (t) => {
  const dir = makeTempDir("store-assets-v4-probe-");
  disposeDir(t, dir);

  const artRepo = join(dir, "art-only");
  mkdirSync(join(artRepo, ".store-release"), { recursive: true });
  assert.equal(inspectStoreAssetsStatus(artRepo), "not-set");
  writeFileSync(join(artRepo, ".store-release", "art-direction.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");
  assert.equal(inspectStoreAssetsStatus(artRepo), "draft");

  const iconHtmlRepo = join(dir, "icon-html-only");
  mkdirSync(join(iconHtmlRepo, ".store-release", "brand", "candidates"), { recursive: true });
  assert.equal(inspectStoreAssetsStatus(iconHtmlRepo), "not-set");
  writeFileSync(join(iconHtmlRepo, ".store-release", "brand", "candidates", "01-clay.icon.html"), "<html></html>", "utf8");
  assert.equal(inspectStoreAssetsStatus(iconHtmlRepo), "draft");

  writeFileSync(join(iconHtmlRepo, ".store-release", "asset-studio.json"), JSON.stringify({ approved: true }), "utf8");
  assert.equal(inspectStoreAssetsStatus(iconHtmlRepo), "approved");

  const parsed = parseStudioEventRecord({
    schemaVersion: 1,
    id: "evt-archetype-1",
    kind: "changes-requested",
    projectRoot: artRepo,
    projectSlug: "art-only",
    executionTarget: "local",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: [],
    copyWarnings: [],
    context: { archetype: "bento-grid" },
    createdAt: "2026-12-18T00:00:00Z",
  });
  assert.equal(parsed?.context?.archetype, "bento-grid");
});

test("ADR 0099 parseStudioEventRecord validates iconWiring and consumeStudioEventsSweep dispatches automatic Launcher icon wiring wave", async (t) => {
  const dir = makeTempDir("store-assets-icon-wiring-");
  disposeDir(t, dir);

  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(dir, "state");
  const repoDir = join(dir, "print-connect-ios");
  mkdirSync(join(repoDir, ".store-release"), { recursive: true });
  mkdirSync(join(paseoHome, "release-lab", "runs"), { recursive: true });
  mkdirSync(join(paseoHome, "release-lab", "studio-events"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# PrintConnect\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  const project = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(project.ok);
  writeFileSync(
    join(paseoHome, "release-lab", "runs", "rel-ios-1.json"),
    JSON.stringify({
      id: "rel-ios-1",
      playbook: "screenshot-studio",
      projectSlug: project.slug,
      projectRoot: repoDir,
      status: "paused-hole",
      phases: [
        {
          id: "phase-3-e2e-and-screenshots",
          state: "paused-hole",
          hole: { kind: "store-assets-approval", payload: {} },
        },
      ],
    }),
    "utf8",
  );

  // 1. parseStudioEventRecord accepts valid iconWiring and drops malformed iconWiring
  const validParsed = parseStudioEventRecord({
    schemaVersion: 1,
    id: "evt-w-valid",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    executionTarget: "github-actions",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: [],
    iconWiring: {
      required: true,
      bundleHash: "0123456789abcdef",
      platforms: ["ios", "ios"],
      exportDir: "/tmp/exports/0123456789abcdef",
      manifestPath: "/tmp/exports/0123456789abcdef/manifest.json",
    },
    copyWarnings: [],
    createdAt: "2026-12-20T08:00:00Z",
  });
  assert.deepEqual(validParsed?.iconWiring, {
    required: true,
    bundleHash: "0123456789abcdef",
    platforms: ["ios"],
    exportDir: "/tmp/exports/0123456789abcdef",
    manifestPath: "/tmp/exports/0123456789abcdef/manifest.json",
  });

  const invalidParsed = parseStudioEventRecord({
    schemaVersion: 1,
    id: "evt-w-invalid",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    executionTarget: "github-actions",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: [],
    iconWiring: {
      required: true,
      bundleHash: "BAD_HASH",
      platforms: ["ios"],
    },
    copyWarnings: [],
    createdAt: "2026-12-20T08:00:00Z",
  });
  assert.equal(invalidParsed?.iconWiring, undefined);

  const eventsDir = join(paseoHome, "release-lab", "studio-events");
  const notices: Array<{ projectSlug: string; requestId: string; text: string }> = [];
  const writeEvt = (name: string, payload: unknown) =>
    writeFileSync(join(eventsDir, name), JSON.stringify(payload, null, 2), "utf8");

  // 2. github-actions + iconWiring.required=true + clean auto-commit -> automatic wiring wave + resume (NOT blocked!)
  writeFileSync(join(repoDir, ".store-release", "asset-studio.json"), JSON.stringify({ approved: true }), "utf8");
  writeEvt("studio-w-gh.json", {
    schemaVersion: 1,
    id: "studio-w-gh",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    runId: "rel-ios-1",
    executionTarget: "github-actions",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: [],
    iconWiring: {
      required: true,
      bundleHash: "abcdef0123456789",
      platforms: ["ios"],
      exportDir: "/host/studio-exports/print-connect-ios/abcdef0123456789",
      manifestPath: "/host/studio-exports/print-connect-ios/abcdef0123456789/manifest.json",
    },
    copyWarnings: [],
    resumedLocally: false,
    createdAt: "2026-12-20T08:01:00Z",
  });
  await consumeStudioEventsSweep({
    paseoHome,
    stateDir,
    notifySupervisor: async (n) => {
      notices.push(n);
    },
  });
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.text, /\[Store Asset Studio approved — icon wiring required\]/);
  assert.doesNotMatch(notices[0]!.text, /Do NOT resume automatically/);
  assert.match(notices[0]!.text, /supervisor_dispatch_lead/);
  assert.match(notices[0]!.text, /App Launcher Icon ONLY/);
  assert.match(notices[0]!.text, /brand\.launcherIconWiring/);
  assert.match(notices[0]!.text, /resumeRunId: "rel-ios-1"/);
  assert.match(notices[0]!.text, /target: "assets"/);
  assert.match(notices[0]!.text, /lead_store_release\(\{ action: "resume"/);

  // 3. local + iconWiring.required=true + resumedLocally=false -> automatic wiring wave before resume
  writeEvt("studio-w-local.json", {
    schemaVersion: 1,
    id: "studio-w-local",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    runId: "rel-ios-1",
    executionTarget: "local",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: [],
    iconWiring: {
      required: true,
      bundleHash: "1111222233334444",
      platforms: ["ios"],
      exportDir: "/host/studio-exports/print-connect-ios/1111222233334444",
    },
    copyWarnings: [],
    resumedLocally: false,
    createdAt: "2026-12-20T08:02:00Z",
  });
  await consumeStudioEventsSweep({
    paseoHome,
    stateDir,
    notifySupervisor: async (n) => {
      notices.push(n);
    },
  });
  assert.equal(notices.length, 2);
  assert.match(notices[1]!.text, /\[Store Asset Studio approved — icon wiring required\]/);
  assert.match(notices[1]!.text, /executionTarget=local/);
  assert.match(notices[1]!.text, /resumeRunId: "rel-ios-1"/);

  // 4. iconWiring.required=false -> fast-path immediate resume with 0 Peer wiring wave
  writeEvt("studio-w-false.json", {
    schemaVersion: 1,
    id: "studio-w-false",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    runId: "rel-ios-1",
    executionTarget: "github-actions",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: [],
    iconWiring: {
      required: false,
      bundleHash: "1111222233334444",
      platforms: ["ios"],
    },
    copyWarnings: [],
    resumedLocally: false,
    createdAt: "2026-12-20T08:03:00Z",
  });
  await consumeStudioEventsSweep({
    paseoHome,
    stateDir,
    notifySupervisor: async (n) => {
      notices.push(n);
    },
  });
  assert.equal(notices.length, 3);
  assert.match(notices[2]!.text, /^\[Store Asset Studio approved\] /);
  assert.doesNotMatch(notices[2]!.text, /Launcher icon wiring wave/);
  assert.match(notices[2]!.text, /resumeRunId: "rel-ios-1"/);

  // 5. iconWiring.required=true + unrelated dirty file -> still fails closed!
  writeFileSync(join(repoDir, "dirty.swift"), "// uncommitted\n", "utf8");
  writeFileSync(join(repoDir, ".store-release", "asset-studio.json"), JSON.stringify({ approved: true, rev: 2 }), "utf8");
  writeEvt("studio-w-dirty.json", {
    schemaVersion: 1,
    id: "studio-w-dirty",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    runId: "rel-ios-1",
    executionTarget: "github-actions",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: [],
    iconWiring: {
      required: true,
      bundleHash: "5555666677778888",
      platforms: ["ios"],
      exportDir: "/host/studio-exports/print-connect-ios/5555666677778888",
    },
    copyWarnings: [],
    resumedLocally: false,
    createdAt: "2026-12-20T08:04:00Z",
  });
  await consumeStudioEventsSweep({
    paseoHome,
    stateDir,
    notifySupervisor: async (n) => {
      notices.push(n);
    },
  });
  assert.equal(notices.length, 4);
  assert.match(notices[3]!.text, /\[Store Asset Studio approved — blocked\]/);
  assert.match(notices[3]!.text, /Blocked paths on <project-root>: dirty\.swift/);
  assert.match(notices[3]!.text, /Do NOT resume automatically/);
  rmSync(join(repoDir, "dirty.swift"), { force: true });

  // 6. Legacy event with unwiredTargets=["android"] and no iconWiring -> preserves legacy blocked behavior
  writeEvt("studio-w-legacy.json", {
    schemaVersion: 1,
    id: "studio-w-legacy",
    kind: "approved",
    projectRoot: repoDir,
    projectSlug: project.slug,
    runId: "rel-ios-1",
    executionTarget: "github-actions",
    writtenFiles: [".store-release/asset-studio.json"],
    unwiredTargets: ["android"],
    copyWarnings: [],
    resumedLocally: false,
    createdAt: "2026-12-20T08:05:00Z",
  });
  await consumeStudioEventsSweep({
    paseoHome,
    stateDir,
    notifySupervisor: async (n) => {
      notices.push(n);
    },
  });
  assert.equal(notices.length, 5);
  assert.match(notices[4]!.text, /Unwired native icon targets: android/);
  assert.match(notices[4]!.text, /Do NOT resume automatically/);
});

test("Play actions match the recorded Android plan and consume approval once even in auto-staging", async t => {
  const dir = makeTempDir("play-intent-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const projectRoot = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, projectRoot);
  assert.ok(project.ok);
  const projectSlug = project.slug;
  const factory = createFactory({ stateDir: join(stateDir, "projects", projectSlug) });
  t.after(() => factory.history.stop());
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, { GPLAY_KEY_PATH: "/tmp/synth-gplay.json" });
  const calls: string[][] = [];
  const runId = "rel-three";
  const plan = "a".repeat(64);
  const base = {
    factory, stateDir, paseoHome, projectSlug, projectRoot, runId,
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    runner: async ({args}: {args: readonly string[]}) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: JSON.stringify({ action: args[0], runId }), stderr: "" };
    },
  };
  assert.equal((await playOperationProject({ ...base, action: "inspect-store" })).ok, false);
  setProjectStoreReleaseSettings(stateDir, projectSlug, { mode: "auto-staging" });
  const resolution = { playAction: "create-draft", plan, approved: true };
  assert.equal((await playOperationProject({ ...base, action: "create-draft", resolution })).ok, false);
  setStoreReleaseRequest(stateDir, projectSlug, { target: "staging", platforms: ["android"], resumeRunId: runId, resolution });
  assert.equal((await playOperationProject({ ...base, action: "submit-review" })).ok, false);
  assert.equal((await playOperationProject({ ...base, action: "create-draft", runId: "wrong" })).ok, false);
  assert.equal((await playOperationProject({ ...base, action: "create-draft", platforms: ["ios"] })).ok, false);
  assert.equal((await storeReleaseProject({ ...base, action: "resume" })).ok, false);
  assert.equal(calls.length, 0);
  const results = await Promise.all([1,2].map(() => playOperationProject({ ...base, action: "create-draft" })));
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.deepEqual(calls, [["create-draft", "--project", projectRoot, "--platforms", "android", "--run", runId, "--approved-plan", plan]]);
  const concurrent = await Promise.all(["audit-listing", "prepare-production"].map(action =>
    playOperationProject({ ...base, action: action as "audit-listing" | "prepare-production" })));
  assert.ok(concurrent.some(result => !result.ok && result.code === "play-edit-busy"));
  assert.equal(concurrent.filter(result => result.ok).length, 1);
  assert.ok((await playOperationProject({ ...base, action: "audit-listing" })).ok);
  assert.equal(readStoreReleaseRequest(stateDir, projectSlug), undefined);
});

test("Studio stops after the original failure and two unsuccessful repairs, until reassessment", async t => {
  const dir = makeTempDir("assets-repairs-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  installFakeRunnerPlugin(paseoHome);
  const projectRoot = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, projectRoot);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "assets" });
  const messages: string[] = [];
  let runs = 0;
  const dispatch = async () => {
    const reply = await storeReleaseProject({
      factory, projectRoot, projectSlug: project.slug, stateDir, paseoHome, action: "assets",
      listPlugins: async () => ({ ok: true as const, plugins: [{
        id: "factory-release-lab", enabled: true, status: "running" as const,
        path: join(paseoHome, "plugins", "factory-release-lab", "ver-001", "plugin"),
      }] }),
      notifyLead: n => { messages.push(n.text); },
      runner: async () => ({
        exitCode: 1, stderr: "", stdout: JSON.stringify({
          id: "rel-test-" + (++runs), status: "failed", phases: [],
          failure: { failureClass: "app-repo", code: "capture-" + runs, message: "No raw image" },
        }),
      }),
    });
    if (reply.ok && "settled" in reply) await reply.settled;
    return reply;
  };
  for (let i = 0; i < 3; i++) assert.ok((await dispatch()).ok);
  assert.match(messages.at(-1)!, /reassess/i);
  assert.doesNotMatch(messages.at(-1)!, /dispatch a bounded Peer repair/);
  const stopped = await dispatch();
  assert.equal(stopped.ok, false);
  if (!stopped.ok) assert.equal(stopped.code, "screenshot-reassessment-required");
  assert.equal(runs, 3);
  setStoreReleaseRequest(stateDir, project.slug, { target: "assets", requestedAt: new Date(Date.now() + 1).toISOString() });
  assert.ok((await dispatch()).ok);
  assert.equal(runs, 4);
});

test("Lead forwards Supervisor screenshot selection only to a compatible Release Lab CLI", async t => {
  const dir = makeTempDir("shot-plan-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const bin = installFakeRunnerPlugin(paseoHome);
  const projectRoot = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, projectRoot);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());
  const request = { factory, stateDir, paseoHome, projectSlug: project.slug, projectRoot, action: "assets" as const,
    listPlugins: async () => ({ ok: true as const, plugins: [{ id: "factory-release-lab", enabled: true, status: "running" as const, path: join(bin, "../../plugin") }] }) };
  mkdirSync(join(projectRoot, ".store-release"), { recursive: true });
  writeFileSync(join(projectRoot, ".store-release/screenshot-scenes.json"), '["photo.png"]');
  writeFileSync(join(projectRoot, ".store-release/screenshot-locales.json"), '["fr-FR"]');
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });
  const missing = await storeReleaseProject(request);
  assert.ok(!missing.ok && missing.code === "screenshot-plan-required");
  const screenshots = { mode: "full" as const };
  setStoreReleaseRequest(stateDir, project.slug, { target: "assets", screenshots });
  const old = await storeReleaseProject(request);
  assert.ok(!old.ok && old.code === "screenshot-plan-unsupported");
  mkdirSync(join(bin, "../../src"));
  writeFileSync(join(bin, "../../src/screenshot-plan.ts"), "");
  let args: readonly string[] = [];
  const res = await storeReleaseProject({ ...request, runner: async call => {
    args = call.args;
    return { exitCode: 0, stdout: JSON.stringify({ id: "run-plan", status: "completed" }), stderr: "" };
  } });
  assert.ok(res.ok && "settled" in res);
  await res.settled;
  assert.deepEqual(JSON.parse(args[args.indexOf("--screenshot-plan") + 1]!), screenshots);
});

test("storeReleaseProject forwards --executor override on assets/stage/resume, omits on probe/submit, and enforces on-request intent fence", async t => {
  const { writeReleaseLabProjectExecutionTarget } = await import("../src/release-lab-settings.ts");
  const dir = makeTempDir("store-exec-override-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, { GPLAY_KEY_PATH: "/tmp/synth-gplay.json" });
  const projectRoot = makeMobileRepo(dir, ["android"]);
  const project = ensureProjectRegistered(stateDir, projectRoot);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8" }).trim();
  factory.setContract({ task: "T-1", workspace: projectRoot, gate: "true", artifact: "README.md" });
  factory.ledger.append({ event: "claim_reported", task: "T-1", attempt: 1, sha: headSha });
  factory.ledger.append({ event: "gate_started", task: "T-1", attempt: 1, cmd: "true" });
  factory.ledger.append({ event: "gate_finished", task: "T-1", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: headSha });
  factory.ledger.append({ event: "report_written", task: "T-1", attempt: 1, path: "report-T-1-1.md" });
  await factory.accept({ task: "T-1", attempt: 1, accepted_by: "lead" });

  writeReleaseLabProjectExecutionTarget(paseoHome, project.slug, "github-actions");
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });

  const calls: Array<readonly string[]> = [];
  const base = {
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot,
    platforms: ["android" as const],
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    runner: async (call: { args: readonly string[] }) => {
      calls.push(call.args);
      return { exitCode: 0, stdout: JSON.stringify({ id: "run-exec-1", status: "completed" }), stderr: "" };
    },
  };

  // Unauthorized Lead override when pendingRequest.executionTarget is unset -> blocked
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android"] });
  const refused = await storeReleaseProject({ ...base, action: "stage", executionTarget: "local" });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "no-store-release-intent");

  // Authorized request with executionTarget: "local" passes --executor local on stage (no remote origin required!)
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android"], executionTarget: "local" });
  const staged = await storeReleaseProject({ ...base, action: "stage" });
  assert.ok(staged.ok && "settled" in staged);
  await staged.settled;
  assert.deepEqual(calls.at(-1)?.slice(-2), ["--executor", "local"]);

  // probe omits --executor even when executionTarget is passed
  const probed = await storeReleaseProject({ ...base, action: "probe", executionTarget: "local" });
  assert.ok(probed.ok);
  assert.equal(calls.at(-1)?.includes("--executor"), false);

  // submit omits --executor (submit-production is always local)
  setStoreReleaseRequest(stateDir, project.slug, { target: "production", platforms: ["android"], executionTarget: "local" });
  const submitted = await storeReleaseProject({ ...base, action: "submit" });
  assert.ok(submitted.ok && "settled" in submitted);
  await submitted.settled;
  assert.equal(calls.at(-1)?.includes("--executor"), false);

  // resume forwards --executor local
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android"], resumeRunId: "run-exec-1", executionTarget: "local" });
  const resumed = await storeReleaseProject({ ...base, action: "resume", runId: "run-exec-1" });
  assert.ok(resumed.ok && "settled" in resumed);
  await resumed.settled;
  assert.deepEqual(calls.at(-1)?.slice(-2), ["--executor", "local"]);
});

test("storeReleaseProject rejects duplicate concurrent same-project run with store-release-busy and serializes two local projects FIFO", async t => {
  const dir = makeTempDir("store-fifo-busy-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, { GPLAY_KEY_PATH: "/tmp/synth-gplay.json" });

  const rootA = makeMobileRepo(join(dir, "a"), ["android"]);
  const rootB = makeMobileRepo(join(dir, "b"), ["android"]);
  const projA = ensureProjectRegistered(stateDir, rootA);
  const projB = ensureProjectRegistered(stateDir, rootB);
  assert.ok(projA.ok && projB.ok);

  const factoryA = createFactory({ stateDir: join(stateDir, "projects", projA.slug) });
  const factoryB = createFactory({ stateDir: join(stateDir, "projects", projB.slug) });
  t.after(() => {
    factoryA.history.stop();
    factoryB.history.stop();
  });

  setProjectStoreReleaseSettings(stateDir, projA.slug, { mode: "auto-staging" });
  setProjectStoreReleaseSettings(stateDir, projB.slug, { mode: "auto-staging" });

  const events: string[] = [];
  let releaseA!: () => void;
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });

  const runA = await storeReleaseProject({
    factory: factoryA,
    stateDir,
    paseoHome,
    projectSlug: projA.slug,
    projectRoot: rootA,
    action: "assets",
    platforms: ["android"],
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    runner: async () => {
      events.push("A-start");
      await gateA;
      events.push("A-end");
      return { exitCode: 0, stdout: JSON.stringify({ id: "run-a", status: "completed" }), stderr: "" };
    },
  });
  assert.ok(runA.ok && "settled" in runA);

  // Same project while active -> store-release-busy
  const dupA = await storeReleaseProject({
    factory: factoryA,
    stateDir,
    paseoHome,
    projectSlug: projA.slug,
    projectRoot: rootA,
    action: "assets",
    platforms: ["android"],
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    runner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
  });
  assert.equal(dupA.ok, false);
  if (!dupA.ok) assert.equal(dupA.code, "store-release-busy");

  // Different project on same paseoHome queues FIFO behind A
  const runB = await storeReleaseProject({
    factory: factoryB,
    stateDir,
    paseoHome,
    projectSlug: projB.slug,
    projectRoot: rootB,
    action: "assets",
    platforms: ["android"],
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
    runner: async () => {
      events.push("B-start");
      events.push("B-end");
      return { exitCode: 0, stdout: JSON.stringify({ id: "run-b", status: "completed" }), stderr: "" };
    },
  });
  assert.ok(runB.ok && "settled" in runB);

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ["A-start"], "project B must wait FIFO until project A finishes");

  releaseA();
  await Promise.all([runA.settled, runB.settled]);
  assert.deepEqual(events, ["A-start", "A-end", "B-start", "B-end"]);
});

test("builtinStoreReleaseRunner remote watchdog stays alive while run is queued behind busy runner", async t => {
  const dir = makeTempDir("store-watchdog-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const runsDir = join(paseoHome, "release-lab", "runs");
  mkdirSync(runsDir, { recursive: true });
  const runId = "run-watchdog-q";
  const scriptPath = join(dir, "child.mjs");
  writeFileSync(scriptPath, "setTimeout(() => { process.stdout.write('done'); }, 220);\n", "utf8");
  writeFileSync(
    join(runsDir, `${runId}.json`),
    JSON.stringify({
      id: runId,
      projectSlug: "demo",
      projectRoot: dir,
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      remoteDispatch: { status: "queued" },
    }),
    "utf8",
  );

  const out = await builtinStoreReleaseRunner({
    binPath: scriptPath,
    args: [],
    cwd: dir,
    env: {},
    executionTarget: "github-actions",
    paseoHome,
    projectSlug: "demo",
    runId,
    watchdogPollMs: 50,
    queueCeilingMs: 1_500,
  });
  assert.equal(out.timedOut, false);
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout, "done");
});

test("storeReleaseProject restores leaked ephemeral build mutations on local stage completion and allows follow-up submit", async (t) => {
  const dir = makeTempDir("store-release-rollback-guard-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = join(dir, "mobile-app");
  mkdirSync(join(repoDir, "PrintConnect.xcodeproj"), { recursive: true });
  mkdirSync(join(repoDir, "android", "app"), { recursive: true });
  mkdirSync(join(repoDir, ".store-release"), { recursive: true });
  const pbxPath = join(repoDir, "PrintConnect.xcodeproj", "project.pbxproj");
  const gradlePath = join(repoDir, "android", "app", "build.gradle");
  const manifestPath = join(repoDir, ".store-release", "manifest.json");
  const origPbx = "CURRENT_PROJECT_VERSION = 1;\n";
  const origGradle = "versionCode 1\n";
  writeFileSync(pbxPath, origPbx);
  writeFileSync(gradlePath, origGradle);
  writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, platforms: ["android", "ios"], versionName: "1.0.4" }));
  gitCommitAll(repoDir);
  const realRepo = realpathSync(repoDir);

  const project = ensureProjectRegistered(stateDir, realRepo);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  await landAcceptedCommit(factory, realRepo, "T-1", "README.md", "# Demo\n");

  installFakeRunnerPlugin(paseoHome);
  const pluginDir = join(paseoHome, "plugins", "factory-release-lab", "ver-001", "plugin");
  const listPlugins = async () => ({
    ok: true as const,
    plugins: [{ id: "factory-release-lab", path: pluginDir, enabled: true, status: "running" as const }],
  });
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/secret-asc.p8",
    ASC_KEY_ID: "KEY123",
    ASC_ISSUER: "ISSUER456",
    APPLE_TEAM_ID: "TEAM123",
    GPLAY_KEY_PATH: "/tmp/secret-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android", "ios"] });

  const stageRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: realRepo,
    action: "stage",
    platforms: ["android", "ios"],
    listPlugins,
    runner: async () => {
      // Simulate a runner mutating tracked build files AND .store-release/manifest.json without cleaning up
      writeFileSync(pbxPath, "CURRENT_PROJECT_VERSION = 13;\n");
      writeFileSync(gradlePath, "versionCode 13\n");
      writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, platforms: ["android", "ios"], versionName: "1.0.4", iosBuildNumber: 13 }));
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "run-leak-1", status: "completed", platforms: ["android", "ios"], phases: [] }),
        stderr: "",
      };
    },
  });
  assert.equal(stageRes.ok, true);
  if (stageRes.ok && stageRes.action !== "probe") {
    await stageRes.settled;
  }

  assert.equal(readFileSync(pbxPath, "utf8"), origPbx);
  assert.equal(readFileSync(gradlePath, "utf8"), origGradle);
  const statusAfterStage = execFileSync("git", ["status", "--porcelain"], { cwd: realRepo, encoding: "utf8" }).trim();
  assert.equal(statusAfterStage, "", "manifest auto-commit succeeds and leaked build files are restored");

  // Follow-up submit passes checkRepoReleaseIntegrity cleanly without root-dirty
  setStoreReleaseRequest(stateDir, project.slug, { target: "production", platforms: ["ios"] });
  const submitRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: realRepo,
    action: "submit",
    platforms: ["ios"],
    listPlugins,
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: "run-leak-2", status: "completed", platforms: ["ios"], phases: [] }),
      stderr: "",
    }),
  });
  assert.equal(submitRes.ok, true);
  if (submitRes.ok && submitRes.action !== "probe") {
    await submitRes.settled;
  }
});

test("storeReleaseProject restores leaked pbxproj on local stage timeout while preserving pre-existing dirty files on resume", async (t) => {
  const dir = makeTempDir("store-release-rollback-timeout-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = join(dir, "mobile-app");
  mkdirSync(join(repoDir, "PrintConnect.xcodeproj"), { recursive: true });
  mkdirSync(join(repoDir, "ios", "Demo"), { recursive: true });
  mkdirSync(join(repoDir, ".store-release"), { recursive: true });
  const pbxPath = join(repoDir, "PrintConnect.xcodeproj", "project.pbxproj");
  const plistPath = join(repoDir, "ios", "Demo", "Info.plist");
  const origPbx = "CURRENT_PROJECT_VERSION = 1;\n";
  const origPlist = "<plist><dict/></plist>\n";
  writeFileSync(pbxPath, origPbx);
  writeFileSync(plistPath, origPlist);
  writeFileSync(join(repoDir, ".store-release", "manifest.json"), JSON.stringify({ schemaVersion: 1, platforms: ["ios"], versionName: "1.0.4" }));
  gitCommitAll(repoDir);
  const realRepo = realpathSync(repoDir);

  const project = ensureProjectRegistered(stateDir, realRepo);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  await landAcceptedCommit(factory, realRepo, "T-1", "README.md", "# Demo\n");

  installFakeRunnerPlugin(paseoHome);
  const pluginDir = join(paseoHome, "plugins", "factory-release-lab", "ver-001", "plugin");
  const listPlugins = async () => ({
    ok: true as const,
    plugins: [{ id: "factory-release-lab", path: pluginDir, enabled: true, status: "running" as const }],
  });
  writeVaultStoreEnv(paseoHome, {
    ASC_KEY_PATH: "/tmp/secret-asc.p8",
    ASC_KEY_ID: "KEY123",
    ASC_ISSUER: "ISSUER456",
    APPLE_TEAM_ID: "TEAM123",
    GPLAY_KEY_PATH: "/tmp/secret-gplay.json",
  });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });

  // 1. Timed-out local stage restores leaked pbxproj
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["ios"] });
  const timedOutRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: realRepo,
    action: "stage",
    platforms: ["ios"],
    listPlugins,
    runner: async () => {
      writeFileSync(pbxPath, "CURRENT_PROJECT_VERSION = 99;\n");
      return { exitCode: -1, stdout: "", stderr: "killed", timedOut: true };
    },
  });
  assert.equal(timedOutRes.ok, true, timedOutRes.ok ? "" : `${timedOutRes.code}: ${timedOutRes.message}`);
  if (timedOutRes.ok && timedOutRes.action !== "probe") {
    await timedOutRes.settled;
  }
  assert.equal(readFileSync(pbxPath, "utf8"), origPbx);

  // 2. Pre-existing dirty Info.plist is NOT touched on resume (which skips checkRepoReleaseIntegrity)
  const userPlistEdit = "<plist><dict><key>UserEdit</key><true/></dict></plist>\n";
  writeFileSync(plistPath, userPlistEdit);
  const runsDir = join(paseoHome, "release-lab", "runs");
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(
    join(runsDir, "rel-paused-1.json"),
    JSON.stringify({
      id: "rel-paused-1",
      playbook: "stage-release",
      status: "paused-hole",
      pausedAtHole: { kind: "price-conflict", phase: "phase-4-iap-and-metadata-sync" },
    }),
  );
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["ios"], resumeRunId: "rel-paused-1" });
  const resumeRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: realRepo,
    action: "resume",
    runId: "rel-paused-1",
    resolution: "Keep Live Store Price",
    platforms: ["ios"],
    listPlugins,
    runner: async () => {
      writeFileSync(pbxPath, "CURRENT_PROJECT_VERSION = 14;\n");
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "rel-paused-1", status: "completed", platforms: ["ios"], phases: [] }),
        stderr: "",
      };
    },
  });
  assert.equal(resumeRes.ok, true);
  if (resumeRes.ok && resumeRes.action !== "probe") {
    await resumeRes.settled;
  }
  assert.equal(readFileSync(pbxPath, "utf8"), origPbx, "newly leaked pbxproj is restored");
  assert.equal(readFileSync(plistPath, "utf8"), userPlistEdit, "pre-existing dirty Info.plist is preserved");
});

test("storeReleaseProject fast-forward pushes unpushed repair + post-stage auto-commit on local target when release.mode=auto, without moving tags or failing without origin", async (t) => {
  const dir = makeTempDir("store-release-post-sync-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = join(dir, "mobile-app");
  const bareOrigin = join(dir, "origin.git");
  mkdirSync(join(repoDir, "android", "app"), { recursive: true });
  mkdirSync(join(repoDir, ".store-release"), { recursive: true });
  const manifestPath = join(repoDir, ".store-release", "manifest.json");
  writeFileSync(join(repoDir, "android", "app", "build.gradle"), "versionCode 14\n");
  writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, platforms: ["android"], versionName: "1.4.1" }));
  gitCommitAll(repoDir);
  const realRepo = realpathSync(repoDir);
  const branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: realRepo, encoding: "utf8" }).trim();
  const taggedSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: realRepo, encoding: "utf8" }).trim();

  execFileSync("git", ["init", "--bare", bareOrigin], { stdio: "pipe" });
  execFileSync("git", ["remote", "add", "origin", bareOrigin], { cwd: realRepo, stdio: "pipe" });
  execFileSync("git", ["tag", "-a", "v1.4.1", "-m", "v1.4.1"], { cwd: realRepo, stdio: "pipe" });
  execFileSync("git", ["push", "-u", "origin", `HEAD:refs/heads/${branch}`], { cwd: realRepo, stdio: "pipe" });
  execFileSync("git", ["push", "origin", "v1.4.1"], { cwd: realRepo, stdio: "pipe" });

  const project = ensureProjectRegistered(stateDir, realRepo);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());

  // Unpushed accepted repair wave (like T-84) after tag v1.4.1
  await landAcceptedCommit(factory, realRepo, "T-84", "preflight.py", "# local preflight\n");

  installFakeRunnerPlugin(paseoHome);
  const pluginDir = join(paseoHome, "plugins", "factory-release-lab", "ver-001", "plugin");
  const listPlugins = async () => ({
    ok: true as const,
    plugins: [{ id: "factory-release-lab", path: pluginDir, enabled: true, status: "running" as const }],
  });
  writeVaultStoreEnv(paseoHome, {
    GPLAY_KEY_PATH: "/tmp/secret-gplay.json",
  });
  writeReleaseLabTargetSettings(paseoHome, project.slug, "local");
  setProjectReleaseSettings(stateDir, project.slug, { mode: "auto" });
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "staging", platforms: ["android"] });

  const wakeups: string[] = [];
  const stageRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: realRepo,
    action: "stage",
    platforms: ["android"],
    listPlugins,
    notifyLead: async (msg) => {
      wakeups.push(msg.text);
    },
    runner: async () => {
      // Simulate post-stage manifest mutation auto-committed as 4207bcf
      writeFileSync(
        manifestPath,
        JSON.stringify({ schemaVersion: 1, platforms: ["android"], versionName: "1.4.1", androidVersionCode: 14 }),
      );
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "run-post-sync-1", status: "completed", platforms: ["android"], phases: [] }),
        stderr: "",
      };
    },
  });
  assert.equal(stageRes.ok, true);
  if (stageRes.ok && stageRes.action !== "probe") {
    await stageRes.settled;
  }

  const localHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: realRepo, encoding: "utf8" }).trim();
  const originHead = execFileSync("git", ["rev-parse", `refs/heads/${branch}`], { cwd: bareOrigin, encoding: "utf8" }).trim();
  const originTagCommit = execFileSync("git", ["rev-parse", "v1.4.1^{commit}"], { cwd: bareOrigin, encoding: "utf8" }).trim();
  assert.equal(originHead, localHead, "repair commit + post-stage manifest auto-commit must be pushed to origin");
  assert.equal(originTagCommit, taggedSha, "existing v1.4.1 tag must remain immutable");
  assert.ok(
    wakeups.some((text) => text.includes("Remote branch sync: pushed") && text.includes(`-> origin/${branch}`)),
    `expected Remote branch sync note in Lead wakeup, got: ${wakeups.join("\n---\n")}`,
  );

  // Removing origin is non-fatal on local submit completion
  execFileSync("git", ["remote", "remove", "origin"], { cwd: realRepo, stdio: "pipe" });
  setStoreReleaseRequest(stateDir, project.slug, { target: "production", platforms: ["android"] });
  const submitRes = await storeReleaseProject({
    factory,
    stateDir,
    paseoHome,
    projectSlug: project.slug,
    projectRoot: realRepo,
    action: "submit",
    platforms: ["android"],
    listPlugins,
    notifyLead: async (msg) => {
      wakeups.push(msg.text);
    },
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: "run-post-sync-2", status: "completed", platforms: ["android"], phases: [] }),
      stderr: "",
    }),
  });
  assert.equal(submitRes.ok, true);
  if (submitRes.ok && submitRes.action !== "probe") {
    await submitRes.settled;
  }
  assert.equal(
    factory.ledger.events.some((e) => e.event === "store_release_completed" && e.runId === "run-post-sync-2"),
    true,
  );
  assert.ok(
    wakeups.some((text) => text.includes("Remote branch sync skipped (store-release-origin-missing)")),
    `expected non-fatal sync warning in Lead wakeup, got: ${wakeups.join("\n---\n")}`,
  );
});

test("R3 six outcomes require both variants before release, and staging proof before final closure", async (t) => {
  const { enqueueLeadMail } = await import("../plugin/server/core/mailbox.ts");
  const { reviewRequirements, requirementBlock } = await import("../plugin/server/requirements.ts");
  const dir = makeTempDir("requirements-stage-");
  disposeDir(t, dir);
  const paseoHome = join(dir, "home"),
    stateDir = join(paseoHome, "state");
  const root = makeMobileRepo(dir, ["android"]);
  const reg = ensureProjectRegistered(stateDir, root);
  assert(reg.ok);
  const { slug } = reg;
  const factory = createFactory({ stateDir: join(stateDir, "projects", slug) });
  t.after(() => factory.history.stop());
  const mailbox = join(factory.stateDir, "mailbox.jsonl");
  const source = enqueueLeadMail(mailbox, {
    from: "supervisor",
    kind: "directive",
    text: [
      "@code R1 Lookup",
      "@code R2 Sync",
      "@code R3 Pricing",
      "@code R6-A Compact badge with contact popover on A",
      "@code R6-B Compact badge with contact popover on B",
      "@code R4 Print",
      "@code R5 Checkout",
      "@stop production Internal only",
      "@receipt internal stage Require a staging receipt",
    ].join("\n"),
  });
  const ctx = {
    stateDir,
    root,
    slug,
    get events() {
      return factory.ledger.events;
    },
  };
  const task = "integrate";
  writeFileSync(join(root, "features.txt"), "A B\n");
  const sha = gitCommitAll(root);
  factory.setContract({ task, workspace: root, gate: "true", gateTier: "checkpoint", artifact: "features.txt" });
  const contractSeq = ctx.events.find((e) => e.event === "contract_set")!.seq;
  factory.ledger.append({
    event: "claim_reported",
    task,
    attempt: 1,
    sha,
    handoff: {
      outcome: "complete",
      scope: "features",
      verification: "both variants and all five scenarios",
      unknowns: "none",
      ownership: "lease returned",
    },
  });
  factory.ledger.append({ event: "gate_started", task, attempt: 1, cmd: "true" });
  factory.ledger.append({
    event: "gate_finished",
    task,
    attempt: 1,
    exit: 0,
    verdict: "green",
    note: "tests passed",
    sha,
  });
  factory.ledger.append({ event: "report_written", task, attempt: 1, path: "report.md" });
  await factory.accept({ task, attempt: 1, accepted_by: "lead" });
  const review = (proofs: unknown, complete = false) =>
    reviewRequirements(ctx, source.mailId, source.mailId, proofs, complete);
  const proof = (id: string) => ({
    id,
    task,
    contractSeq,
    attempt: 1,
    sha,
    verification: "Verified behavior " + id + " in the fixture",
  });
  review(["R1", "R2", "R3", "R4", "R5"].map(proof));
  assert.throws(() => review(undefined, true), /R6-A/);
  const base = { stateDir, factory, projectSlug: slug, projectRoot: root, paseoHome };
  setProjectReleaseSettings(stateDir, slug, { mode: "auto" });
  setProjectStoreReleaseSettings(stateDir, slug, { mode: "auto-staging" });
  let writes = 0;
  const runner = async () => {
    writes++;
    return {
      exitCode: 0,
      stdout: JSON.stringify({ id: "fixture-stage", status: "completed", platforms: ["android"], phases: [] }),
      stderr: "",
    };
  };
  for (const action of ["stage", "submit", "resume", "assets"] as const) {
    const result = await storeReleaseProject({ ...base, action, runner });
    assert(!result.ok && result.code === "requirements-not-ready", JSON.stringify(result));
  }
  const publication = await releaseProject({
    ...base,
    version: "1.0.0",
    runner: async () => {
      writes++;
      throw Error("unexpected publish");
    },
  });
  assert(!publication.ok && publication.code === "requirements-not-ready");
  assert.equal(writes, 0);
  review([proof("R6-A")]);
  assert.match(requirementBlock(ctx, "stage")!, /R6-B/);
  assert.throws(() => review([{ ...proof("R6-B"), contractSeq: 0 }]), /stale/);
  for (const change of [
    { event: "claim_reported", handoff: { outcome: "partial", scope: "badge", verification: "A only", unknowns: "B" } },
    { event: "contract_set", disposition: "scout" },
    { event: "attempt_accepted", landing: "pending-conflict" },
  ]) {
    const events = ctx.events.map((e) => (e.event === change.event ? { ...e, ...change } : e)) as typeof ctx.events;
    assert.throws(() => reviewRequirements({ ...ctx, events }, source.mailId, source.mailId, [proof("R6-B")]), /stale/);
  }
  review([proof("R6-B"), { id: "production", verification: "Staging only" }]);
  assert.throws(() => review(undefined, true), /internal/);
  assert.equal(requirementBlock(ctx, "stage"), undefined);
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, { GPLAY_KEY_PATH: "/tmp/synth-gplay.json" });
  setStoreReleaseRequest(stateDir, slug, { target: "staging", platforms: ["android"] });
  const staged = await storeReleaseProject({
    ...base,
    action: "stage",
    platforms: ["android"],
    runner,
    listPlugins: async () => ({ ok: false as const, reason: "offline" }),
  });
  assert(staged.ok, JSON.stringify(staged));
  if ("settled" in staged) await staged.settled;
  assert.equal(writes, 1);
  assert.match(requirementBlock(ctx, "production")!, /prohibits/);
  assert.throws(() => review([{ id: "internal", receipt: "other", verification: "Wrong receipt" }], true));
  review([{ id: "internal", receipt: "fixture-stage", verification: "Confirmed internal run" }], true);
  assert.throws(() => review(undefined, true), /stale/);
  enqueueLeadMail(mailbox, {
    from: "supervisor",
    kind: "directive",
    text: "@replace " + source.mailId + " reopen\n@code R6-B Recheck popover",
  });
  assert.match(requirementBlock(ctx, "stage")!, /R6-B/);
});

test("R5.1 Store rechecks authority after waiting behind another Project's Gate", async t => {
  const { withHostExecution } = await import("../src/host-execution.ts");
  const paseoHome = makeTempDir("store-host-authority-");
  disposeDir(t, paseoHome);
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  installFakeRunnerPlugin(paseoHome);
  writeVaultStoreEnv(paseoHome, { GPLAY_KEY_PATH: "/tmp/synth-gplay.json" });
  const projectRoot = makeMobileRepo(join(paseoHome, "mobile"), ["android"]);
  const project = ensureProjectRegistered(stateDir, projectRoot);
  assert.ok(project.ok);
  const factory = createFactory({ stateDir: join(stateDir, "projects", project.slug) });
  t.after(() => factory.history.stop());
  setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "auto-staging" });
  let launches = 0;
  const request = await withHostExecution("gate", async () => {
    const queued = await storeReleaseProject({
      factory, stateDir, paseoHome, projectSlug: project.slug, projectRoot, action: "assets", platforms: ["android"],
      listPlugins: async () => ({ ok: false as const, reason: "offline" }),
      runner: async () => {
        launches++;
        return { exitCode: 0, stdout: JSON.stringify({ id: "unauthorized", status: "completed" }), stderr: "" };
      },
    });
    assert.ok(queued.ok && "settled" in queued);
    setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "off" });
    return queued;
  });
  await request.settled;
  assert.equal(launches, 0);
  assert.ok(factory.ledger.events.some(event => event.event === "store_release_failed"));
});
