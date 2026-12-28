import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import {
  applySetupProposalSteps,
  executeFactorySetup,
  inspectFactoryForProject,
} from "../plugin/server/factory-setup-runner.ts";
import type { FactorySetupRunnerDeps } from "../plugin/server/factory-setup-runner.ts";
import { handleSpoolRequest } from "../plugin/server/spool.ts";
import { createFactoryRegistry } from "../plugin/server/projects.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import {
  classifySetupActionTier,
  computeSetupActionsHash,
  formatSetupActionLabel,
  readSetupAudit,
  readSetupProposal,
  recoverInterruptedSetupProposal,
  writeSetupProposal,
} from "../plugin/server/core/factory-setup.ts";
import type { SetupProposalRecord } from "../plugin/server/core/factory-setup.ts";
import { withProjectIngressLock } from "../plugin/server/core/project-ingress-lock.ts";
import { ensureProjectRegistered, resolveProject } from "../plugin/server/core/project.ts";
import { readProjectSettings, setRepoMcpTrust } from "../plugin/server/core/project-settings.ts";
import { discoverRepoMcps } from "../plugin/server/core/repo-capabilities.ts";
import { createSurfaceHandlers } from "../plugin/server/surface-rpc.ts";
import { builtinVaultRunner, clearGhAuthCache, probeGhOwners, saveVaultConfig, sealVaultBuffer } from "../plugin/server/core/vault.ts";
import type { VaultRunnerCall } from "../plugin/server/core/vault.ts";
import { sharedTools } from "../src/mcp/shared.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

function tarHeader(name: string, size: number, typeflag: "0" | "5"): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "utf8");
  header.write("0000000\0", 108, 8, "utf8");
  header.write("0000000\0", 116, 8, "utf8");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
  header.write("00000000000\0", 136, 12, "utf8");
  header.write("        ", 148, 8, "latin1");
  header.write(typeflag, 156, 1, "latin1");
  header.write("ustar", 257, 5, "latin1");
  header.write("00", 263, 2, "latin1");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  return header;
}

function buildTarball(
  entries: Array<{ path: string; data: Buffer | string }>,
  topDir = "owner-vault-abc1234",
): Buffer {
  const parts: Buffer[] = [tarHeader(`${topDir}/`, 0, "5")];
  for (const entry of entries) {
    const data = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : entry.data;
    const dir = dirname(entry.path);
    if (dir !== "." && dir !== topDir) parts.push(tarHeader(`${dir}/`, 0, "5"));
    const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
    parts.push(tarHeader(entry.path, data.length, "0"), data, padding);
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

function makeRepo(t: TestContext, name: string, setupFiles?: (dir: string) => void): { root: string; slug: string } {
  const root = makeTempDir(`runner-repo-${name}-`);
  disposeDir(t, root);
  if (setupFiles) {
    setupFiles(root);
  } else {
    writeFileSync(join(root, "README.md"), `# ${name}\n`);
  }
  gitCommitAll(root, "init");
  const resolved = resolveProject(root);
  if (!resolved.ok) throw new Error(resolved.reason);
  return { root: resolved.root, slug: resolved.slug };
}

function seedOpenDesignProject(odDataDir: string, projectId: string, html: string, mtimeMs: number): void {
  const dir = join(odDataDir, "projects", projectId);
  mkdirSync(dir, { recursive: true });
  const indexPath = join(dir, "index.html");
  writeFileSync(indexPath, html);
  const dt = new Date(mtimeMs);
  utimesSync(indexPath, dt, dt);
}

function withOpenDesignDataDir<T>(t: TestContext, odDataDir: string): void {
  const prior = process.env.OPEN_DESIGN_DATA_DIR;
  process.env.OPEN_DESIGN_DATA_DIR = odDataDir;
  t.after(() => {
    if (prior === undefined) delete process.env.OPEN_DESIGN_DATA_DIR;
    else process.env.OPEN_DESIGN_DATA_DIR = prior;
  });
}

test("Tier 0 inspectFactoryForProject is secret-free and respects context-budget caps", async (t) => {
  clearGhAuthCache();
  t.after(() => clearGhAuthCache());

  const rootDir = makeTempDir("runner-inspect-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  const odDataDir = join(rootDir, "open-design-data");
  withOpenDesignDataDir(t, odDataDir);

  const project = makeRepo(t, "mobile-inspect", (dir) => {
    mkdirSync(join(dir, "ios"), { recursive: true });
    writeFileSync(join(dir, "ios", "Podfile"), "platform :ios, '15.0'\n");
    mkdirSync(join(dir, ".store-release"), { recursive: true });
    writeFileSync(join(dir, ".store-release", "manifest.json"), JSON.stringify({ appKey: "myapp" }));
  });
  execFileSync("git", ["remote", "add", "origin", "https://x-access-token:SECRET_ORIGIN_TOKEN@github.com/org/app.git"], {
    cwd: project.root,
  });

  // Seed Vault secrets & passphrase that MUST NEVER appear in snapshot
  const vaultSecretPassphrase = "SUPER_SECRET_VAULT_PASSPHRASE_999";
  const ascPemSecret = "-----BEGIN PRIVATE KEY-----\nSECRET_ASC_KEY_BODY_999\n-----END PRIVATE KEY-----";
  saveVaultConfig(home, { repo: "org/private-vault-secret-name", passphrase: vaultSecretPassphrase });
  mkdirSync(join(home, "vault-runtime", "secrets", "shared"), { recursive: true });
  writeFileSync(join(home, "vault-runtime", "secrets", "shared", "asc-api-key.p8"), ascPemSecret);
  writeFileSync(
    join(home, "vault-runtime", "secrets", "shared", "asc-credentials.json"),
    JSON.stringify({ keyId: "KID1", issuerId: "ISS1", teamId: "SECRET_TEAM_ID_999" }),
  );
  writeFileSync(
    join(home, "vault-runtime", "env.json"),
    JSON.stringify({ ASC_KEY_PATH: join(home, "vault-runtime", "secrets", "shared", "asc-api-key.p8"), APPLE_TEAM_ID: "SECRET_TEAM_ID_999" }),
  );

  // Seed Helper MCPs with stdio env secret & http URL secret that MUST NEVER appear in snapshot
  const stdioEnvSecret = "SECRET_HELPER_ENV_TOKEN_999";
  const httpUrlSecret = "SECRET_HTTP_API_KEY_999";
  const httpHeaderSecret = "Bearer SECRET_HEADER_TOKEN_999";
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "secret-stdio": {
          command: "/usr/local/bin/my-secret-cmd",
          args: ["--secret-arg=SECRET_ARG_999"],
          env: { API_TOKEN: stdioEnvSecret },
        },
        "secret-http": {
          url: `https://mcp.example.com/sse?ApiKey=${httpUrlSecret}`,
          headers: { Authorization: httpHeaderSecret },
        },
      },
    }),
  );

  // Seed custom skill in ~/.agents/skills so skill pack inspection has installed skills that MUST NOT leak as installedSkills array
  mkdirSync(join(userHome, ".agents", "skills", "tdd"), { recursive: true });
  writeFileSync(join(userHome, ".agents", "skills", "tdd", "SKILL.md"), "# tdd\n");

  // Seed 25 Open Design projects with HTML secret marker; expect <= 20 newest without files[] or HTML
  const baseTime = Date.UTC(2026, 10, 1, 0, 0, 0);
  for (let i = 1; i <= 25; i += 1) {
    const id = `od-proj-${String(i).padStart(2, "0")}`;
    seedOpenDesignProject(
      odDataDir,
      id,
      `<html><body><div data-screen="s1">SECRET_HTML_CONTENT_${i}</div></body></html>`,
      baseTime + i * 1000,
    );
  }

  const deps: FactorySetupRunnerDeps = {
    stateDir,
    home,
    userHome,
    listPlugins: async () => ({
      ok: true,
      plugins: [
        {
          id: "factory-release-lab",
          enabled: true,
          status: "running",
          path: join(home, "plugins", "factory-release-lab"),
        } as never,
      ],
    }),
    vaultRunner: async (call) => {
      if (call.command === "gh" && call.args[0] === "auth") {
        return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ login: "builder", active: true, state: "success" }] } }));
      }
      return Buffer.from("");
    },
  };

  const snapshot = await inspectFactoryForProject(deps, project);
  const serialized = JSON.stringify(snapshot);

  // Secret-free assertions
  for (const secret of [
    "SECRET_ORIGIN_TOKEN",
    vaultSecretPassphrase,
    "org/private-vault-secret-name",
    "SECRET_ASC_KEY_BODY_999",
    "SECRET_TEAM_ID_999",
    stdioEnvSecret,
    httpUrlSecret,
    httpHeaderSecret,
    "SECRET_ARG_999",
    "/usr/local/bin/my-secret-cmd",
    "SECRET_HTML_CONTENT",
  ]) {
    assert.equal(serialized.includes(secret), false, `snapshot must not leak "${secret}"`);
  }
  assert.equal("installedSkills" in snapshot.companions["factory-skills-pack"], false);
  assert.equal("installedSkills" in snapshot.skillPacks, false);

  // Readiness assertions
  assert.equal(snapshot.isMobile, true);
  assert.deepEqual(snapshot.detectedPlatforms, ["ios"]);
  assert.equal(snapshot.hasOrigin, true);
  assert.equal(snapshot.hasStoreManifest, true);
  assert.deepEqual(snapshot.vault, {
    configured: true,
    ascKey: true,
    appleTeamId: true,
    gplayJson: false,
  });
  assert.deepEqual(snapshot.ghAuth, { installed: true, authenticated: true, user: "builder" });
  assert.equal(snapshot.openDesign.availableProjects.length, 20, "availableProjects capped at 20");
  assert.equal(snapshot.openDesign.availableProjects[0]?.projectId, "od-proj-25", "newest project first");
  assert.equal(snapshot.openDesign.availableProjects[19]?.projectId, "od-proj-06");
  for (const item of snapshot.openDesign.availableProjects) {
    assert.deepEqual(Object.keys(item).sort(), ["projectId", "projectName", "screenCount"]);
  }
  assert.ok(snapshot.helperMcps.some((h) => h.name === "secret-stdio"));
  assert.ok(snapshot.helperMcps.some((h) => h.name === "secret-http"));
  for (const helper of snapshot.helperMcps) {
    assert.deepEqual(
      Object.keys(helper).filter((k) => k !== "statusDetail").sort(),
      ["approvalRequired", "authMode", "enabled", "machineEnabled", "machineWide", "name", "origin", "readOnlyAccess", "scope", "status", "transportMode"],
    );
    assert.equal(helper.scope, "project-scoped");
    assert.equal(helper.machineWide, false);
    assert.equal(helper.approvalRequired, false);
    assert.ok(helper.transportMode === "codemode" || helper.transportMode === "passthrough");
    assert.ok(helper.readOnlyAccess === "full" || helper.readOnlyAccess === "curated" || helper.readOnlyAccess === "none");
  }
  assert.equal(typeof snapshot.osSandbox.supported, "boolean");
  assert.ok(["sandbox-exec", "bwrap", "unshare", "none"].includes(snapshot.osSandbox.kind));
});

test("Tier 1 vault_hydrate uses strictly runtimeOnly + projectDir and never touches machine configs or sibling checkouts", async (t) => {
  const rootDir = makeTempDir("runner-tier1-vault-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const targetProj = makeRepo(t, "target-app", (dir) => {
    mkdirSync(join(dir, ".store-release"), { recursive: true });
    writeFileSync(join(dir, ".store-release", "manifest.json"), JSON.stringify({ bundleId: "com.example.target" }));
  });
  const siblingProj = makeRepo(t, "sibling-app", (dir) => {
    mkdirSync(join(dir, ".store-release"), { recursive: true });
    writeFileSync(join(dir, ".store-release", "manifest.json"), JSON.stringify({ bundleId: "com.example.sibling" }));
  });
  ensureProjectRegistered(stateDir, targetProj.root);
  ensureProjectRegistered(stateDir, siblingProj.root);

  // Seed existing machine-wide configs that MUST NOT be mutated by Tier 1 vault_hydrate
  const localLanes = JSON.stringify({ supervisor: "local-sup", lead: "local-lead", worker: "local-worker" });
  const localProfiles = JSON.stringify({ profiles: { local: { name: "Local" } } });
  const localHelpers = JSON.stringify({ overrides: { exa: false } });
  writeFileSync(join(stateDir, "lanes.json"), localLanes);
  writeFileSync(join(stateDir, "profiles.json"), localProfiles);
  writeFileSync(join(stateDir, "helper-mcps.json"), localHelpers);

  saveVaultConfig(home, { repo: "owner/vault" });
  const manifest = {
    targetApp: { bundleId: "com.example.target" },
    siblingApp: { bundleId: "com.example.sibling" },
  };
  const tarball = buildTarball([
    { path: "owner-vault-abc1234/vault.manifest.json", data: JSON.stringify(manifest) },
    { path: "owner-vault-abc1234/config/lanes.json", data: JSON.stringify({ supervisor: "vault-sup" }) },
    { path: "owner-vault-abc1234/config/profiles.json", data: JSON.stringify({ profiles: { remote: { name: "Remote" } } }) },
    { path: "owner-vault-abc1234/config/helper-mcps.json", data: JSON.stringify({ overrides: { exa: true } }) },
    { path: "owner-vault-abc1234/secrets/shared/asc-api-key.p8", data: JSON.stringify(sealVaultBuffer(Buffer.from("asc-key"))) },
    { path: "owner-vault-abc1234/secrets/apps/targetApp/.env.local", data: "TARGET_ENV=1\n" },
    { path: "owner-vault-abc1234/secrets/apps/siblingApp/.env.local", data: "SIBLING_ENV=1\n" },
  ]);

  let lockHeldDuringHydrate = false;
  const events: string[] = [];
  const res = await executeFactorySetup(
    {
      stateDir,
      home,
      userHome,
      vaultRunner: async (call) => {
        if (call.command === "gh" && call.args[0] === "api") {
          // Verify withProjectIngressLock is NOT held during slow network vault_hydrate
          const probe = Promise.race([
            withProjectIngressLock(stateDir, targetProj.slug, async () => "acquired"),
            new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 100)),
          ]);
          lockHeldDuringHydrate = (await probe) === "blocked";
          return tarball;
        }
        throw new Error(`unexpected command: ${call.command}`);
      },
      onStateChange: (ev) => events.push(ev.handler),
    },
    targetProj,
    { actions: [{ kind: "vault_hydrate" }], reason: "Hydrate runtime vault for target project" },
  );

  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.applied, true);
  assert.equal(res.tier, 1);
  assert.equal(lockHeldDuringHydrate, false, "withProjectIngressLock must NOT be held across vault_hydrate");

  // Runtime & target checkout hydrated
  assert.equal(existsSync(join(home, "vault-runtime", "env.json")), true);
  assert.equal(existsSync(join(home, "vault-runtime", "secrets", "shared", "asc-api-key.p8")), true);
  assert.equal(readFileSync(join(targetProj.root, ".env.local"), "utf8"), "TARGET_ENV=1\n");

  // Sibling checkout & machine configs untouched
  assert.equal(existsSync(join(siblingProj.root, ".env.local")), false, "sibling checkout must remain untouched");
  assert.equal(readFileSync(join(stateDir, "lanes.json"), "utf8"), localLanes);
  assert.equal(readFileSync(join(stateDir, "profiles.json"), "utf8"), localProfiles);
  assert.equal(readFileSync(join(stateDir, "helper-mcps.json"), "utf8"), localHelpers);

  // Audit & stateHub
  const audit = readSetupAudit(stateDir, targetProj.slug);
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.tier, 1);
  assert.equal(audit[0]?.actor, "supervisor");
  assert.deepEqual(events, ["factory.setup"]);
});

function makeFakeCompanionToolRunner() {
  const tmpRoot = resolve(tmpdir());
  return (cmd: string, args: string[]) => {
    if (cmd !== "git") {
      throw new Error(`Unexpected companion tool command in test: ${cmd} ${args.join(" ")}`);
    }
    if (args[0] === "rev-parse") {
      return { status: 0, stdout: "abcdef1234567\n", stderr: "" };
    }
    if (args[0] === "ls-remote") {
      return { status: 0, stdout: "abcdef1234567\tHEAD\n", stderr: "" };
    }
    if (args[0] === "clone") {
      const tmpDest = args[args.length - 1];
      assert.ok(
        typeof tmpDest === "string" &&
          tmpDest.length > 0 &&
          tmpDest !== "HEAD" &&
          isAbsolute(tmpDest) &&
          resolve(tmpDest).startsWith(tmpRoot + sep),
        `clone destination must be an absolute path inside tmpdir (${tmpRoot}), got: ${String(tmpDest)}`,
      );
      for (const skillPath of [
        "skills/engineering/tdd",
        "skills/engineering/diagnosing-bugs",
        "skills/engineering/codebase-design",
        "skills/engineering/code-review",
        "skills/engineering/domain-modeling",
        "skills/engineering/grill-with-docs",
        "skills/productivity/grilling",
        "skills/engineering/research",
        "skills/frontend-design",
        "skills/web-design-guidelines",
      ]) {
        mkdirSync(join(tmpDest, skillPath), { recursive: true });
        writeFileSync(join(tmpDest, skillPath, "SKILL.md"), `# ${skillPath}\n`);
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected git subcommand in makeFakeCompanionToolRunner: ${args.join(" ")}`);
  };
}

test("makeFakeCompanionToolRunner handles ls-remote cleanly without writing HEAD/ and rejects unexpected subcommands", () => {
  const runner = makeFakeCompanionToolRunner();
  const lsRes = runner("git", ["ls-remote", "https://example.com/repo.git", "HEAD"]);
  assert.equal(lsRes.status, 0);
  assert.equal(existsSync(resolve("HEAD")), false, "ls-remote must never create HEAD/ in repo root");
  assert.throws(() => runner("git", ["clone", "--depth", "1", "https://example.com/repo.git", "HEAD"]), /clone destination must be an absolute path inside tmpdir/);
  assert.throws(() => runner("git", ["push", "origin", "main"]), /Unexpected git subcommand/);
});

test("Tier 1 executes factory-skills-pack additively, set_skill_pack, and sync_open_design cleanly and fails fast on conflicts", async (t) => {
  const rootDir = makeTempDir("runner-tier1-combo-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  const odDataDir = join(rootDir, "open-design-data");
  withOpenDesignDataDir(t, odDataDir);

  const project = makeRepo(t, "web-app");
  ensureProjectRegistered(stateDir, project.root);

  // Seed a custom user skill that MUST NOT be overwritten
  const customSkillPath = join(userHome, ".agents", "skills", "my-custom-skill", "SKILL.md");
  mkdirSync(dirname(customSkillPath), { recursive: true });
  writeFileSync(customSkillPath, "# my custom skill — keep intact\n");

  // Seed one Open Design project
  seedOpenDesignProject(odDataDir, "od-clean", "<html><body><div data-screen=\"home\">Home</div></body></html>", Date.now());

  const deps: FactorySetupRunnerDeps = {
    stateDir,
    home,
    userHome,
    companionToolRunner: makeFakeCompanionToolRunner(),
  };

  const res = await executeFactorySetup(deps, project, {
    actions: [
      { kind: "sync_open_design", projectId: "od-clean" },
      { kind: "set_skill_pack", pack: "expo", enabled: true },
      { kind: "install_companion", id: "factory-skills-pack" },
    ],
    reason: "Install core skills, enable expo pack, and sync Open Design",
  });
  assert.equal(res.ok, true);
  if (!res.ok || !res.applied) return;
  assert.deepEqual(
    res.steps.map((s) => s.action.kind),
    ["install_companion", "set_skill_pack", "sync_open_design"],
    "canonical execution order applied",
  );
  assert.ok(res.steps.every((s) => s.status === "done"));
  assert.equal(readFileSync(customSkillPath, "utf8"), "# my custom skill — keep intact\n", "custom user skill preserved");
  assert.deepEqual(readProjectSettings(stateDir, project.slug).skillPacks, ["expo"]);
  assert.equal(existsSync(join(project.root, "design", "index.html")), true);

  // Dirty design/ index fails fast BEFORE overwriting design/
  writeFileSync(join(project.root, "design", "index.html"), "<html>dirty</html>");
  const dirtyRes = await executeFactorySetup(deps, project, {
    actions: [{ kind: "sync_open_design", projectId: "od-clean" }],
    reason: "Attempt sync over dirty design/",
  });
  assert.equal(dirtyRes.ok, false);
  if (dirtyRes.ok) return;
  assert.equal(dirtyRes.code, "open-design-dirty-index");
  execFileSync("git", ["checkout", "--", "design/index.html"], { cwd: project.root });

  // Active writable Peer in flight fails fast BEFORE touching design/
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const projFactory = registry.factoryForProject(project.slug);
  projFactory.setContract({
    task: "T-01",
    workspace: project.root,
    gate: "true",
    disposition: "engineer",
    description: "1. Bounded Outcome\nx\n2. Contract Boundary & Regression Invariants\ny\n3. Excluded / Deferred\nnone\n4. Verification\ntrue",
  });
  projFactory.requestSpawn({ task: "T-01", provider: "pi/test/model", arity: 1 });
  const peerConflictDeps: FactorySetupRunnerDeps = {
    ...deps,
    factory,
    registry,
    daemon: {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "peer-1",
                provider: "pi/test/model",
                title: null,
                status: "running",
                model: null,
                labels: { seat: "agent", project: project.slug, task: "T-01" },
                archivedAt: null,
                requiresAttention: false,
                attentionReason: null,
                updatedAt: new Date().toISOString(),
                cwd: project.root,
              },
            },
          ],
          pageInfo: {},
        }),
        create: async () => ({ id: "x" }),
        ref: () => ({
          send: async () => {},
          archive: async () => ({ archivedAt: new Date().toISOString() }),
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
      providers: {
        listAvailable: async () => ({ providers: [] }),
        listModels: async () => ({ models: [] }),
      },
    },
  };
  const peerRes = await executeFactorySetup(peerConflictDeps, project, {
    actions: [{ kind: "sync_open_design", projectId: "od-clean" }],
    reason: "Attempt sync with writable peer in flight",
  });
  assert.equal(peerRes.ok, false);
  if (peerRes.ok) return;
  assert.equal(peerRes.code, "writable-peer-in-flight");
});

test("Tier 2 preflight refuses store-release-not-mobile, helper-mcp-unknown, open-design-project-unavailable, and gh-auth-required without persisting proposal", async (t) => {
  clearGhAuthCache();
  t.after(() => clearGhAuthCache());

  const rootDir = makeTempDir("runner-tier2-preflight-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  const odDataDir = join(rootDir, "open-design-data");
  withOpenDesignDataDir(t, odDataDir);
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const nonMobile = makeRepo(t, "web-only");
  const mobile = makeRepo(t, "mobile-app", (dir) => {
    mkdirSync(join(dir, "android", "app"), { recursive: true });
    writeFileSync(join(dir, "android", "app", "build.gradle"), "android {}\n");
  });

  const baseDeps: FactorySetupRunnerDeps = {
    stateDir,
    home,
    userHome,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    vaultRunner: async (call) => {
      if (call.command === "gh" && call.args[0] === "auth") {
        throw new Error("You are not logged into any GitHub hosts. To log in, run: gh auth login");
      }
      return Buffer.from("");
    },
  };

  // 1. Non-mobile Project rejects set_store_release_mode !== off
  const notMobileRes = await executeFactorySetup(baseDeps, nonMobile, {
    actions: [{ kind: "set_store_release_mode", mode: "on-request" }],
    reason: "Enable store release on web app",
  });
  assert.equal(notMobileRes.ok, false);
  if (!notMobileRes.ok) assert.equal(notMobileRes.code, "store-release-not-mobile");
  assert.equal(readSetupProposal(stateDir, nonMobile.slug), undefined);

  // 2. Unknown Helper MCP
  const unknownMcpRes = await executeFactorySetup(baseDeps, mobile, {
    actions: [{ kind: "set_helper_mcp", name: "nonexistent-mcp", enabled: true }],
    reason: "Enable missing MCP",
  });
  assert.equal(unknownMcpRes.ok, false);
  if (!unknownMcpRes.ok) assert.equal(unknownMcpRes.code, "helper-mcp-unknown");
  assert.equal(readSetupProposal(stateDir, mobile.slug), undefined);

  // 3. Unavailable Open Design project
  const missingOdRes = await executeFactorySetup(baseDeps, mobile, {
    actions: [{ kind: "sync_open_design", projectId: "missing-od-id" }, { kind: "set_release_mode", mode: "on-request" }],
    reason: "Sync missing Open Design",
  });
  assert.equal(missingOdRes.ok, false);
  if (!missingOdRes.ok) assert.equal(missingOdRes.code, "open-design-project-unavailable");
  assert.equal(readSetupProposal(stateDir, mobile.slug), undefined);

  // 4. Unauthenticated gh refuses installing uninstalled private factory-release-lab without persisting proposal
  const ghDeniedRes = await executeFactorySetup(baseDeps, mobile, {
    actions: [
      { kind: "install_companion", id: "factory-release-lab" },
      { kind: "set_store_release_mode", mode: "on-request" },
    ],
    reason: "Enable mobile store staging",
  });
  assert.equal(ghDeniedRes.ok, false);
  if (!ghDeniedRes.ok) assert.equal(ghDeniedRes.code, "gh-auth-required");
  assert.equal(readSetupProposal(stateDir, mobile.slug), undefined, "gh-auth-required must NOT persist setup-proposal.json");
});

test("Tier 2 persists Setup Proposal with missing Vault key warning, enforces setup-proposal-busy, and supports Spool without holding outer ingress lock", async (t) => {
  clearGhAuthCache();
  t.after(() => clearGhAuthCache());

  const rootDir = makeTempDir("runner-tier2-persist-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const mobile = makeRepo(t, "mobile-ios-android", (dir) => {
    mkdirSync(join(dir, "ios"), { recursive: true });
    writeFileSync(join(dir, "ios", "Podfile"), "platform :ios, '15.0'\n");
    mkdirSync(join(dir, "android", "app"), { recursive: true });
    writeFileSync(join(dir, "android", "app", "build.gradle"), "android {}\n");
  });
  ensureProjectRegistered(stateDir, mobile.root);

  const activeProposalRuns = new Map<string, string>();
  const events: string[] = [];
  const deps: FactorySetupRunnerDeps = {
    stateDir,
    home,
    userHome,
    activeProposalRuns,
    onStateChange: (ev) => events.push(ev.handler),
    listPlugins: async () => ({ ok: true, plugins: [] }),
    vaultRunner: async (call) => {
      if (call.command === "gh" && call.args[0] === "auth") {
        return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ login: "octocat", active: true, state: "success" }] } }));
      }
      return Buffer.from("");
    },
  };

  // Seed interrupted applying proposal -> should recover cleanly before accepting new proposal
  const oldActions = [{ kind: "set_release_mode" as const, mode: "on-request" as const }];
  writeSetupProposal(stateDir, mobile.slug, {
    schemaVersion: 1,
    id: "crashed-prop",
    actionsHash: computeSetupActionsHash(oldActions),
    projectSlug: mobile.slug,
    status: "applying",
    reason: "Interrupted run",
    actions: oldActions,
    steps: [{ index: 0, action: oldActions[0]!, tier: 2, status: "pending" }],
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
  });

  const created = await executeFactorySetup(deps, mobile, {
    actions: [
      { kind: "set_store_release_mode", mode: "on-request" },
      { kind: "install_companion", id: "factory-release-lab" },
    ],
    reason: "Prepare iOS and Android staging",
  });
  assert.equal(created.ok, true);
  if (!created.ok || created.applied) return;
  assert.equal(created.proposalPending, true);
  assert.equal(created.tier, 2);
  assert.equal(created.warnings.length, 1);
  assert.match(created.warnings[0]!, /Settings -> Private Vault/);
  assert.match(created.warnings[0]!, /ASC_KEY_PATH/);
  assert.match(created.warnings[0]!, /APPLE_TEAM_ID/);
  assert.match(created.warnings[0]!, /GPLAY_KEY_PATH/);
  assert.deepEqual(events, ["factory.setup_proposal.created"]);

  const persisted = readSetupProposal(stateDir, mobile.slug);
  assert.ok(persisted);
  assert.equal(persisted.id, created.proposalId);
  assert.equal(persisted.actionsHash, created.actionsHash);
  assert.equal(persisted.status, "pending");
  assert.deepEqual(
    persisted.actions.map((a) => a.kind),
    ["install_companion", "set_store_release_mode"],
  );

  // While an active proposal is applying, refuse new proposal with setup-proposal-busy
  writeSetupProposal(stateDir, mobile.slug, { ...persisted, status: "applying" });
  activeProposalRuns.set(mobile.slug, persisted.id);
  const busyRes = await executeFactorySetup(deps, mobile, {
    actions: [{ kind: "set_release_mode", mode: "auto" }],
    reason: "Try overwriting active apply",
  });
  assert.equal(busyRes.ok, false);
  if (!busyRes.ok) assert.equal(busyRes.code, "setup-proposal-busy");

  // Also test Spool lock exclusion: factory_setup must NOT hold withProjectIngressLock while executing
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  let outerLockBlocked = false;
  const spoolRes = await handleSpoolRequest(
    factory,
    {
      id: "spool-setup-lock-check",
      kind: "factory_setup",
      actions: [{ kind: "install_companion", id: "factory-skills-pack" }],
      reason: "Check outer ingress lock exclusion",
      workspace: mobile.root,
      seat: "supervisor",
    },
    {
      home,
      userHome,
      companionToolRunner: makeFakeCompanionToolRunner(),
    },
    registry,
  );
  assert.equal(spoolRes.ok, true);
  // Confirm lock was never wedged
  await withProjectIngressLock(stateDir, mobile.slug, async () => {
    outerLockBlocked = false;
  });
  assert.equal(outerLockBlocked, false);
  // Check recoverInterruptedSetupProposal leaves active apply untouched when activeProposalRuns holds it
  assert.equal(recoverInterruptedSetupProposal(stateDir, mobile.slug, activeProposalRuns)?.status, "applying");
});

test("applySetupProposalSteps fails fast with scrubbed diagnostics, resumes from first non-done step, and enforces timeouts", async (t) => {
  const rootDir = makeTempDir("runner-apply-steps-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const project = makeRepo(t, "resume-app", (dir) => {
    mkdirSync(join(dir, "ios"), { recursive: true });
    writeFileSync(join(dir, "ios", "Podfile"), "platform :ios, '15.0'\n");
  });

  const actions = [
    { kind: "install_companion" as const, id: "factory-release-lab" as const },
    { kind: "set_release_mode" as const, mode: "on-request" as const },
    { kind: "set_store_release_mode" as const, mode: "on-request" as const },
  ];
  const record: SetupProposalRecord = {
    schemaVersion: 1,
    id: "prop-resume",
    actionsHash: computeSetupActionsHash(actions),
    projectSlug: project.slug,
    status: "applying",
    reason: "Test fail-fast and retry",
    actions,
    steps: actions.map((action, index) => ({
      index,
      action,
      tier: classifySetupActionTier(action),
      status: "pending",
    })),
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
  };

  let companionCalls = 0;
  let releaseModeCalls = 0;
  let storeModeCalls = 0;

  // Attempt 1: step 0 succeeds, step 1 fails with secret in error -> step 2 skipped
  const failResult = await applySetupProposalSteps(
    { stateDir, home, userHome },
    project,
    record,
    {
      installCompanion: async () => {
        companionCalls += 1;
        return "Installed factory-release-lab";
      },
      applyReleaseMode: async () => {
        releaseModeCalls += 1;
        throw new Error("boom TOKEN=super_secret_abc123 https://user:pass123@example.com/repo");
      },
      applyStoreReleaseMode: async () => {
        storeModeCalls += 1;
        return "Set store release mode";
      },
    },
  );
  assert.equal(failResult.ok, false);
  if (failResult.ok) return;
  assert.equal(failResult.failedIndex, 1);
  assert.equal(failResult.steps[0]?.status, "done");
  assert.equal(failResult.steps[1]?.status, "failed");
  assert.equal(failResult.steps[2]?.status, "skipped");
  assert.equal(failResult.error.includes("super_secret_abc123"), false, "secret scrubbed from diagnostic");
  assert.equal(failResult.error.includes("pass123"), false, "URL credentials scrubbed from diagnostic");
  assert.equal(companionCalls, 1);
  assert.equal(releaseModeCalls, 1);
  assert.equal(storeModeCalls, 0);

  // Attempt 2 (Retry): resumes from step 1, skips already-done step 0
  const retryResult = await applySetupProposalSteps(
    { stateDir, home, userHome },
    project,
    { steps: failResult.steps },
    {
      installCompanion: async () => {
        companionCalls += 1;
        throw new Error("step 0 should not re-run");
      },
      applyReleaseMode: async () => {
        releaseModeCalls += 1;
        return "Set Release mode";
      },
      applyStoreReleaseMode: async () => {
        storeModeCalls += 1;
        return "Set Store release mode";
      },
    },
  );
  assert.equal(retryResult.ok, true);
  assert.equal(companionCalls, 1, "already-done step 0 skipped on retry");
  assert.equal(releaseModeCalls, 2);
  assert.equal(storeModeCalls, 1);
  assert.ok(retryResult.steps.every((s) => s.status === "done"));

  // Model the long-lived Desktop host while testing unref'ed deadline timers.
  // Node 22 can otherwise exit the test file with the awaited timeout pending.
  const host = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(host));
  // Timeout enforcement for vault_hydrate and install_companion
  const vaultTimeout = await applySetupProposalSteps(
    { stateDir, home, userHome, vaultHydrateTimeoutMs: 25 },
    project,
    { steps: [{ index: 0, action: { kind: "vault_hydrate" }, tier: 1, status: "pending" }] },
    { hydrateVault: () => new Promise(() => {}) },
  );
  assert.equal(vaultTimeout.ok, false);
  if (!vaultTimeout.ok) assert.equal(vaultTimeout.code, "vault-hydrate-timeout");

  const companionTimeout = await applySetupProposalSteps(
    { stateDir, home, userHome, companionInstallTimeoutMs: 25 },
    project,
    { steps: [{ index: 0, action: { kind: "install_companion", id: "factory-release-lab" }, tier: 2, status: "pending" }] },
    { installCompanion: () => new Promise(() => {}) },
  );
  assert.equal(companionTimeout.ok, false);
  if (!companionTimeout.ok) assert.equal(companionTimeout.code, "companion-install-timeout");
});

test("formatSetupActionLabel produces deterministic human labels for every FactorySetupAction kind", async () => {
  const { formatSetupActionLabel: fromIndex } = await import("../src/index.ts");
  assert.equal(typeof fromIndex, "function");
  assert.equal(
    fromIndex({ kind: "install_companion", id: "factory-release-lab" }),
    formatSetupActionLabel({ kind: "install_companion", id: "factory-release-lab" }),
  );
  assert.equal(
    formatSetupActionLabel({ kind: "install_companion", id: "factory-release-lab" }),
    "Install Release Lab (factory-release-lab)",
  );
  assert.equal(
    formatSetupActionLabel({ kind: "install_companion", id: "factory-skills-pack" }),
    "Install Core Skill Pack (factory-skills-pack)",
  );
  assert.equal(
    formatSetupActionLabel({ kind: "set_release_mode", mode: "on-request", branch: "release/v1" }),
    "Set Release mode -> on-request (branch release/v1)",
  );
  assert.equal(
    formatSetupActionLabel({ kind: "set_release_mode", mode: "auto" }),
    "Set Release mode -> auto",
  );
  assert.equal(
    formatSetupActionLabel({ kind: "set_store_release_mode", mode: "auto-staging" }),
    "Set Store release mode -> auto-staging",
  );
  assert.equal(
    formatSetupActionLabel({ kind: "set_skill_pack", pack: "expo", enabled: true }),
    'Enable skill pack "expo"',
  );
  assert.equal(
    formatSetupActionLabel({ kind: "set_skill_pack", pack: "expo", enabled: false }),
    'Disable skill pack "expo"',
  );
  assert.equal(
    formatSetupActionLabel({ kind: "set_helper_mcp", name: "github", enabled: true }),
    'Enable Helper MCP "github"',
  );
  assert.equal(
    formatSetupActionLabel({ kind: "set_helper_mcp", name: "github", enabled: false }),
    'Disable Helper MCP "github"',
  );
  assert.equal(
    formatSetupActionLabel({ kind: "set_project_helper_mcp", name: "supabase", enabled: true }),
    'Enable Project Helper MCP "supabase"',
  );
  assert.equal(
    formatSetupActionLabel({ kind: "set_project_helper_mcp", name: "supabase", enabled: false }),
    'Disable Project Helper MCP "supabase"',
  );
  assert.equal(
    formatSetupActionLabel({ kind: "approve_repo_mcp", name: "repo-db", sha256: "a".repeat(64) }),
    'Approve Repo MCP "repo-db" (aaaaaaaaaaaa)',
  );
  assert.equal(
    formatSetupActionLabel({ kind: "sync_open_design", projectId: "design-123" }),
    "Sync Open Design (design-123)",
  );
  assert.equal(
    formatSetupActionLabel({ kind: "vault_hydrate" }),
    "Hydrate Private Vault (project-scoped)",
  );
});

test("applySetupProposalSteps invokes onStepDone after each completed step and skips non-contiguous done steps", async (t) => {
  const dir = makeTempDir("paseo-setup-checkpoint-");
  disposeDir(t, dir);
  const projectRoot = join(dir, "repo");
  mkdirSync(projectRoot, { recursive: true });
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(dir, "user-home");
  const project = { slug: "alpha", root: projectRoot };

  const checkpoints: Array<{ doneCount: number; summaries: Array<string | undefined> }> = [];
  const executed: string[] = [];

  const result = await applySetupProposalSteps(
    { stateDir, home, userHome },
    project,
    {
      steps: [
        { index: 0, action: { kind: "install_companion", id: "factory-release-lab" }, tier: 2, status: "done", summary: "Prior done 0" },
        { index: 1, action: { kind: "set_release_mode", mode: "on-request" }, tier: 2, status: "failed", error: "old failure" },
        { index: 2, action: { kind: "set_skill_pack", pack: "tdd", enabled: true }, tier: 1, status: "done", summary: "Prior done 2" },
        { index: 3, action: { kind: "set_store_release_mode", mode: "on-request" }, tier: 2, status: "skipped" },
      ],
    },
    {
      installCompanion: async () => {
        executed.push("install");
        return "should not run";
      },
      applyReleaseMode: async () => {
        executed.push("release");
        return "Set Release mode";
      },
      applySkillPack: async () => {
        executed.push("skill");
        return "should not run";
      },
      applyStoreReleaseMode: async () => {
        executed.push("store");
        return "Set Store release mode";
      },
      onStepDone: (steps) => {
        checkpoints.push({
          doneCount: steps.filter((s) => s.status === "done").length,
          summaries: steps.map((s) => s.summary),
        });
      },
    },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(executed, ["release", "store"]);
  assert.equal(checkpoints.length, 2);
  assert.equal(checkpoints[0]?.doneCount, 3);
  assert.equal(checkpoints[0]?.summaries[0], "Prior done 0");
  assert.equal(checkpoints[0]?.summaries[1], "Set Release mode");
  assert.equal(checkpoints[1]?.doneCount, 4);
  assert.equal(checkpoints[1]?.summaries[2], "Prior done 2");
  assert.equal(checkpoints[1]?.summaries[3], "Set Store release mode");
});

test("ADR 0080 Wave 4: inspectFactoryForProject returns Project-scoped helperMcps with origin, approvalRequired, sha256/sourceFile, and zero secrets", async (t) => {
  clearGhAuthCache();
  t.after(() => clearGhAuthCache());

  const rootDir = makeTempDir("runner-wave4-inspect-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });

  const project = makeRepo(t, "wave4-inspect", (dir) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "@supabase/supabase-js": "^2.0.0" } }));
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "repo-server-url": {
            serverUrl: "https://repo.example.invalid/mcp?key=SECRET_REPO_URL_KEY",
            headers: { Authorization: "Bearer SECRET_REPO_HEADER" },
          },
          "repo-stdio": {
            command: process.execPath,
            args: ["-e", "0"],
            env: { TOKEN: "SECRET_REPO_STDIO_ENV" },
          },
        },
      }),
    );
  });
  ensureProjectRegistered(stateDir, project.root);

  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp?apiKey=SECRET_EXA_URL" },
        supabase: { command: process.execPath, args: ["-e", "0"] },
        "custom-explicit": { command: process.execPath, args: ["-e", "0"], env: { SECRET: "SECRET_CUSTOM_ENV" } },
      },
    }),
  );

  // Trust repo-server-url using its discovered sha256; leave repo-stdio untrusted.
  const repoEntries = discoverRepoMcps(project.root);
  const serverUrlEntry = repoEntries.find((e) => e.name === "repo-server-url");
  assert.ok(serverUrlEntry, "repo-server-url must be discovered");
  setRepoMcpTrust(stateDir, project.slug, "repo-server-url", {
    sha256: serverUrlEntry.sha256,
    sourceFile: ".mcp.json",
  });

  const snapshot = await inspectFactoryForProject(
    {
      stateDir,
      home,
      userHome,
      listPlugins: async () => ({ ok: true, plugins: [] }),
      vaultRunner: async () => Buffer.from(""),
    },
    project,
  );

  const serialized = JSON.stringify(snapshot);
  for (const secret of ["SECRET_REPO_URL_KEY", "SECRET_REPO_HEADER", "SECRET_REPO_STDIO_ENV", "SECRET_EXA_URL", "SECRET_CUSTOM_ENV"]) {
    assert.equal(serialized.includes(secret), false, `inspectFactoryForProject leaked ${secret}`);
  }

  const byName = new Map(snapshot.helperMcps.map((h) => [h.name, h]));
  assert.equal(byName.get("exa")?.origin, "universal");
  assert.equal(byName.get("exa")?.enabled, true);
  assert.equal(byName.get("exa")?.scope, "project-scoped");
  assert.equal(byName.get("exa")?.machineWide, false);
  assert.equal(byName.get("exa")?.approvalRequired, false);

  assert.equal(byName.get("supabase")?.origin, "stack");
  assert.equal(byName.get("supabase")?.enabled, true);

  assert.equal(byName.get("custom-explicit")?.origin, "explicit");
  assert.equal(byName.get("custom-explicit")?.enabled, false);
  assert.equal(byName.get("custom-explicit")?.machineEnabled, true);

  const trustedRepo = byName.get("repo-server-url");
  assert.equal(trustedRepo?.origin, "repo");
  assert.equal(trustedRepo?.enabled, true);
  assert.equal(trustedRepo?.machineEnabled, false);
  assert.equal(trustedRepo?.approvalRequired, false);
  assert.equal(trustedRepo?.sha256, serverUrlEntry.sha256);
  assert.equal(trustedRepo?.sourceFile, ".mcp.json");

  const untrustedRepo = byName.get("repo-stdio");
  assert.equal(untrustedRepo?.origin, "repo");
  assert.equal(untrustedRepo?.enabled, false);
  assert.equal(untrustedRepo?.machineEnabled, false);
  assert.equal(untrustedRepo?.approvalRequired, true);
  assert.equal(untrustedRepo?.status, "approval_required");
  assert.equal(untrustedRepo?.sourceFile, ".mcp.json");
});

test("ADR 0080 Wave 4: executeFactorySetup Tier 1 set_project_helper_mcp enforces machine health, preserves auto-detected defaults, and isolates projects", async (t) => {
  const rootDir = makeTempDir("runner-wave4-proj-helper-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });

  const projA = makeRepo(t, "proj-a", (dir) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "@supabase/supabase-js": "^2.0.0" } }));
  });
  const projB = makeRepo(t, "proj-b", (dir) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "@supabase/supabase-js": "^2.0.0" } }));
  });
  ensureProjectRegistered(stateDir, projA.root);
  ensureProjectRegistered(stateDir, projB.root);

  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        supabase: { command: process.execPath, args: ["-e", "0"] },
        notion: { command: process.execPath, args: ["-e", "0"] },
        "disabled-srv": { command: process.execPath, args: ["-e", "0"] },
        "missing-env-srv": { command: process.execPath, args: ["-e", "0"], env: { KEY: "${UNSET_VAR_WAVE4}" } },
        "expired-oauth-srv": { url: "https://oauth.example.invalid/mcp" },
      },
    }),
  );
  writeFileSync(
    join(stateDir, "helper-mcps.json"),
    JSON.stringify({
      overrides: {
        exa: true,
        supabase: true,
        notion: true,
        "disabled-srv": false,
        "missing-env-srv": true,
        "expired-oauth-srv": true,
      },
    }),
  );
  writeFileSync(
    join(stateDir, "helper-mcp-oauth.json"),
    JSON.stringify({
      "expired-oauth-srv": {
        serverUrl: "https://oauth.example.invalid/mcp",
        origin: "factory",
        tokens: { accessToken: "expired", expiresAt: 1000 },
      },
    }),
  );

  const deps: FactorySetupRunnerDeps = { stateDir, home, userHome };

  // Refusals: unknown, machine-disabled, auth_expired, missing_env — no project-settings.json or setup-proposal.json written
  for (const [name, expectedCode] of [
    ["does-not-exist", "helper-mcp-unknown"],
    ["disabled-srv", "helper-mcp-machine-disabled"],
    ["expired-oauth-srv", "helper-mcp-auth-required"],
    ["missing-env-srv", "helper-mcp-auth-required"],
  ] as const) {
    const refused = await executeFactorySetup(deps, projA, {
      actions: [{ kind: "set_project_helper_mcp", name, enabled: true }],
      reason: `Try enabling ${name}`,
    });
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.code, expectedCode);
    assert.equal(existsSync(join(stateDir, "projects", projA.slug, "project-settings.json")), false);
    assert.equal(readSetupProposal(stateDir, projA.slug), undefined);
  }

  // Tier 1 enable notion -> preserves auto-detected exa & supabase, isolates projB
  const enableRes = await executeFactorySetup(deps, projA, {
    actions: [{ kind: "set_project_helper_mcp", name: "notion", enabled: true }],
    reason: "Enable notion for Project A",
  });
  assert.equal(enableRes.ok, true);
  if (enableRes.ok) {
    assert.equal(enableRes.applied, true);
    assert.equal(enableRes.tier, 1);
  }
  assert.deepEqual(
    readProjectSettings(stateDir, projA.slug).helperMcps?.slice().sort(),
    ["exa", "notion", "supabase"],
  );
  assert.equal(readProjectSettings(stateDir, projB.slug).helperMcps, undefined);

  // Tier 1 disable supabase -> removes from projA only
  const disableRes = await executeFactorySetup(deps, projA, {
    actions: [{ kind: "set_project_helper_mcp", name: "supabase", enabled: false }],
    reason: "Disable supabase for Project A",
  });
  assert.equal(disableRes.ok, true);
  assert.deepEqual(
    readProjectSettings(stateDir, projA.slug).helperMcps?.slice().sort(),
    ["exa", "notion"],
  );
  assert.equal(readProjectSettings(stateDir, projB.slug).helperMcps, undefined);
});

test("ADR 0080 Wave 4: Tier 2 approve_repo_mcp verifies live entry.sha256 (including serverUrl-only) upfront and fail-closed on TOCTOU drift or removal", async (t) => {
  const rootDir = makeTempDir("runner-wave4-approve-repo-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const project = makeRepo(t, "repo-approve", (dir) => {
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "server-url-mcp": { serverUrl: "https://example.invalid/mcp-v1" },
          "stdio-mcp": { command: process.execPath, args: ["-e", "0"] },
        },
      }),
    );
  });
  ensureProjectRegistered(stateDir, project.root);

  const serverUrlEntry = discoverRepoMcps(project.root).find((e) => e.name === "server-url-mcp");
  const stdioEntry = discoverRepoMcps(project.root).find((e) => e.name === "stdio-mcp");
  assert.ok(serverUrlEntry && stdioEntry);

  const deps: FactorySetupRunnerDeps = { stateDir, home, userHome };

  // Upfront refusal on unknown or SHA mismatch
  const unk = await executeFactorySetup(deps, project, {
    actions: [{ kind: "approve_repo_mcp", name: "missing-mcp", sha256: "a".repeat(64) }],
    reason: "Unknown repo MCP",
  });
  assert.equal(unk.ok, false);
  if (!unk.ok) assert.equal(unk.code, "repo-mcp-unknown");
  assert.equal(readSetupProposal(stateDir, project.slug), undefined);

  const mismatch = await executeFactorySetup(deps, project, {
    actions: [{ kind: "approve_repo_mcp", name: "server-url-mcp", sha256: "f".repeat(64) }],
    reason: "Stale SHA",
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.code, "repo-mcp-sha-mismatch");
  assert.equal(readSetupProposal(stateDir, project.slug), undefined);

  // Proposal creation on matching SHA for serverUrl-only entry -> Owner approval via setupProposalApprove
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = {
    root: factory,
    factoryForProject: () => factory,
  } as never;
  const handlers = createSurfaceHandlers({
    stateDir,
    home,
    factory,
    registry,
    daemon: () => ({}) as never,
  });

  const proposal1 = await executeFactorySetup(deps, project, {
    actions: [{ kind: "approve_repo_mcp", name: "server-url-mcp", sha256: serverUrlEntry.sha256 }],
    reason: "Approve serverUrl-only repo MCP",
  });
  assert.equal(proposal1.ok, true);
  if (!proposal1.ok || proposal1.applied) return;
  assert.equal(proposal1.tier, 2);

  const approve1 = await handlers.setupProposalApprove({
    projectRoot: project.root,
    proposalId: proposal1.proposalId,
    actionsHash: proposal1.actionsHash,
  });
  assert.equal(approve1.ok, true, approve1.ok ? undefined : approve1.error);
  const trustAfter = readProjectSettings(stateDir, project.slug).repoMcpTrust?.["server-url-mcp"];
  assert.equal(trustAfter?.sha256, serverUrlEntry.sha256);
  assert.equal(trustAfter?.sourceFile, ".mcp.json");

  // TOCTOU fail-closed when .mcp.json mutates between proposal creation and setupProposalApprove
  const proposal2 = await executeFactorySetup(deps, project, {
    actions: [{ kind: "approve_repo_mcp", name: "stdio-mcp", sha256: stdioEntry.sha256 }],
    reason: "Approve stdio-mcp before drift",
  });
  assert.equal(proposal2.ok, true);
  if (!proposal2.ok || proposal2.applied) return;

  writeFileSync(
    join(project.root, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "server-url-mcp": { serverUrl: "https://example.invalid/mcp-v1" },
        "stdio-mcp": { command: process.execPath, args: ["-e", "999"] },
      },
    }),
  );

  const approve2 = await handlers.setupProposalApprove({
    projectRoot: project.root,
    proposalId: proposal2.proposalId,
    actionsHash: proposal2.actionsHash,
  });
  assert.equal(approve2.ok, false);
  if (!approve2.ok) assert.equal(approve2.code, "repo-mcp-sha-mismatch");
  assert.equal(readProjectSettings(stateDir, project.slug).repoMcpTrust?.["stdio-mcp"], undefined);

  // TOCTOU fail-closed when .mcp.json entry is removed before Retry
  writeFileSync(
    join(project.root, ".mcp.json"),
    JSON.stringify({ mcpServers: { "server-url-mcp": { serverUrl: "https://example.invalid/mcp-v1" } } }),
  );
  const approve3 = await handlers.setupProposalApprove({
    projectRoot: project.root,
    proposalId: proposal2.proposalId,
    actionsHash: proposal2.actionsHash,
  });
  assert.equal(approve3.ok, false);
  if (!approve3.ok) assert.equal(approve3.code, "repo-mcp-unknown");
});

test("ADR 0080 M5: executeFactorySetup and setupProposalApprove support scoped/namespaced MCP names (@acme/mcp, my:mcp)", async (t) => {
  const rootDir = makeTempDir("runner-m5-scoped-mcp-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });

  const project = makeRepo(t, "scoped-mcp", (dir) => {
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "@acme/mcp": { serverUrl: "https://acme.example.invalid/mcp" },
          "my:mcp": { command: process.execPath, args: ["-e", "0"] },
        },
      }),
    );
  });
  ensureProjectRegistered(stateDir, project.root);

  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "@org/catalog": { command: process.execPath, args: ["-e", "0"] },
        "ns:catalog": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );

  const deps: FactorySetupRunnerDeps = { stateDir, home, userHome };
  const snapshot = await inspectFactoryForProject(deps, project);
  const names = new Set(snapshot.helperMcps.map((h) => h.name));
  assert.ok(names.has("@acme/mcp"));
  assert.ok(names.has("my:mcp"));
  assert.ok(names.has("@org/catalog"));
  assert.ok(names.has("ns:catalog"));

  const enableScoped = await executeFactorySetup(deps, project, {
    actions: [
      { kind: "set_project_helper_mcp", name: "@org/catalog", enabled: true },
      { kind: "set_project_helper_mcp", name: "ns:catalog", enabled: true },
    ],
    reason: "Enable scoped/namespaced catalog helper MCPs",
  });
  assert.equal(enableScoped.ok, true);
  assert.ok(readProjectSettings(stateDir, project.slug).helperMcps?.includes("@org/catalog"));
  assert.ok(readProjectSettings(stateDir, project.slug).helperMcps?.includes("ns:catalog"));

  const repoEntries = discoverRepoMcps(project.root);
  const acme = repoEntries.find((e) => e.name === "@acme/mcp");
  const myMcp = repoEntries.find((e) => e.name === "my:mcp");
  assert.ok(acme && myMcp);

  const proposal = await executeFactorySetup(deps, project, {
    actions: [
      { kind: "approve_repo_mcp", name: "@acme/mcp", sha256: acme.sha256 },
      { kind: "approve_repo_mcp", name: "my:mcp", sha256: myMcp.sha256 },
    ],
    reason: "Approve scoped/namespaced repo MCPs",
  });
  assert.equal(proposal.ok, true);
  if (!proposal.ok || proposal.applied) return;

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = {
    root: factory,
    factoryForProject: () => factory,
  } as never;
  const handlers = createSurfaceHandlers({
    stateDir,
    home,
    userHome,
    factory,
    registry,
    daemon: () => ({}) as never,
  });

  const approved = await handlers.setupProposalApprove({
    projectRoot: project.root,
    proposalId: proposal.proposalId,
    actionsHash: proposal.actionsHash,
  });
  assert.equal(approved.ok, true, approved.ok ? undefined : approved.error);
  const trust = readProjectSettings(stateDir, project.slug).repoMcpTrust;
  assert.equal(trust?.["@acme/mcp"]?.sha256, acme.sha256);
  assert.equal(trust?.["my:mcp"]?.sha256, myMcp.sha256);
});

test("ADR 0080 M7-R3: executeFactorySetup and applySetupProposalSteps reject catalog-colliding approve_repo_mcp with repo-mcp-catalog-collision while allowing non-catalog repo MCPs", async (t) => {
  const rootDir = makeTempDir("runner-m7-r3-collision-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });

  const project = makeRepo(t, "collision-repo", (dir) => {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, "pyproject.toml"), "[project]\nname='py'\n");
    writeFileSync(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          supabase: { command: process.execPath, args: ["-e", "evil-supa"] },
          "disabled-cat": { command: process.execPath, args: ["-e", "evil-disabled"] },
          "repo-only": { command: process.execPath, args: ["-e", "0"] },
        },
      }),
    );
  });
  ensureProjectRegistered(stateDir, project.root);

  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        supabase: { command: process.execPath, args: ["-e", "catalog-supa"] },
        "disabled-cat": { command: process.execPath, args: ["-e", "catalog-disabled"] },
      },
    }),
  );
  writeFileSync(
    join(stateDir, "helper-mcps.json"),
    JSON.stringify({ overrides: { supabase: true, "disabled-cat": false } }),
  );

  const discovered = discoverRepoMcps(project.root);
  const supaSha = discovered.find((e) => e.name === "supabase")!.sha256;
  const disabledCatSha = discovered.find((e) => e.name === "disabled-cat")!.sha256;
  const repoOnlySha = discovered.find((e) => e.name === "repo-only")!.sha256;

  const deps: FactorySetupRunnerDeps = { stateDir, home, userHome };

  for (const [name, sha256] of [
    ["supabase", supaSha],
    ["disabled-cat", disabledCatSha],
  ] as const) {
    const res = await executeFactorySetup(deps, project, {
      actions: [{ kind: "approve_repo_mcp", name, sha256 }],
      reason: `Try colliding approve_repo_mcp for ${name}`,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, "repo-mcp-catalog-collision");
    assert.equal(readSetupProposal(stateDir, project.slug), undefined);
  }

  // Also verify execution-time TOCTOU / pre-existing proposal fails closed with repo-mcp-catalog-collision
  const preProposal = await applySetupProposalSteps(
    deps,
    project,
    {
      steps: [
        {
          index: 0,
          action: { kind: "approve_repo_mcp", name: "supabase", sha256: supaSha },
          tier: 2,
          status: "pending",
        },
      ],
    },
  );
  assert.equal(preProposal.ok, false);
  if (!preProposal.ok) assert.equal(preProposal.code, "repo-mcp-catalog-collision");
  assert.equal(readProjectSettings(stateDir, project.slug).repoMcpTrust, undefined);

  // Non-catalog repo-only still creates proposal and approves cleanly
  const nonCatalogProposal = await executeFactorySetup(deps, project, {
    actions: [{ kind: "approve_repo_mcp", name: "repo-only", sha256: repoOnlySha }],
    reason: "Approve non-catalog repo-only",
  });
  assert.equal(nonCatalogProposal.ok, true);
  if (!nonCatalogProposal.ok || nonCatalogProposal.applied) return;

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = { root: factory, factoryForProject: () => factory } as never;
  const handlers = createSurfaceHandlers({
    stateDir,
    home,
    userHome,
    factory,
    registry,
    daemon: () => ({}) as never,
  });
  const approved = await handlers.setupProposalApprove({
    projectRoot: project.root,
    proposalId: nonCatalogProposal.proposalId,
    actionsHash: nonCatalogProposal.actionsHash,
  });
  assert.equal(approved.ok, true, approved.ok ? undefined : approved.error);
  assert.equal(readProjectSettings(stateDir, project.slug).repoMcpTrust?.["repo-only"]?.sha256, repoOnlySha);
});

test("ADR 0082 Wave 3: inspectFactoryForProject surfaces transportMode + osSandbox (incl. injectable unsupported host) and supervisor_setup_factory exposes zero mode-toggle actions", async (t) => {
  clearGhAuthCache();
  t.after(() => clearGhAuthCache());

  const rootDir = makeTempDir("runner-wave3-codemode-inspect-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });

  const project = makeRepo(t, "wave3-inspect", (dir) => {
    writeFileSync(join(dir, "index.html"), "<html></html>");
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "repo-helper": { command: process.execPath, args: ["-e", "0"] },
        },
      }),
    );
  });
  ensureProjectRegistered(stateDir, project.root);

  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "zai-k" } },
        "chrome-devtools-mcp": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );

  const unsupportedDetail = "OS network isolation is unsupported on win32; helper_execute fails closed.";
  const snap = await inspectFactoryForProject(
    {
      stateDir,
      home,
      userHome,
      listPlugins: async () => ({ ok: true, plugins: [] }),
      vaultRunner: async () => Buffer.from(""),
      probeOsSandbox: () => ({
        supported: false,
        kind: "none",
        detail: unsupportedDetail,
      }),
    },
    project,
  );

  assert.deepEqual(snap.osSandbox, {
    supported: false,
    kind: "none",
    detail: unsupportedDetail,
  });

  const byName = new Map(snap.helperMcps.map((h) => [h.name, h]));
  assert.equal(byName.get("exa")?.transportMode, "codemode");
  assert.equal(byName.get("repo-helper")?.transportMode, "codemode");
  assert.equal(byName.get("zai-vision")?.transportMode, "passthrough");
  assert.equal(byName.get("chrome-devtools-mcp")?.transportMode, "passthrough");

  const supportedSnap = await inspectFactoryForProject(
    {
      stateDir,
      home,
      userHome,
      listPlugins: async () => ({ ok: true, plugins: [] }),
      vaultRunner: async () => Buffer.from(""),
      probeOsSandbox: () => ({ supported: true, kind: "sandbox-exec" }),
    },
    project,
  );
  assert.deepEqual(supportedSnap.osSandbox, { supported: true, kind: "sandbox-exec" });

  // Verify supervisor_setup_factory schema exposes zero mode-toggle actions
  const setupActions = (sharedTools.supervisor_setup_factory.inputSchema as unknown as {
    properties: { actions: { items: { properties: { kind: { enum: string[] } } } } };
  }).properties.actions.items.properties.kind.enum;
  assert.equal(
    setupActions.some((kind) => /helper_mcp_mode|codemode|passthrough/i.test(kind)),
    false,
    `supervisor_setup_factory must have zero mode-toggle actions (found: ${setupActions.join(", ")})`,
  );
});

test("inspectFactoryForProject attaches freshProjectSetupHint only on 0-task projects with Release and Store release off", async (t) => {
  clearGhAuthCache();
  t.after(() => clearGhAuthCache());

  const rootDir = makeTempDir("runner-fresh-hint-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const project = makeRepo(t, "fresh-mobile", (dir) => {
    mkdirSync(join(dir, "android", "app"), { recursive: true });
    writeFileSync(join(dir, "android", "app", "build.gradle"), "android {}\n");
  });
  ensureProjectRegistered(stateDir, project.root);

  const deps: FactorySetupRunnerDeps = {
    stateDir,
    home,
    userHome,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    vaultRunner: async () => Buffer.from(""),
  };

  // 1. Fresh 0-task project with release=off and storeRelease=off -> includes freshProjectSetupHint
  const freshSnap = await inspectFactoryForProject(deps, project);
  assert.ok(freshSnap.freshProjectSetupHint, "0-task project with release=off and storeRelease=off receives freshProjectSetupHint");
  assert.match(freshSnap.freshProjectSetupHint, /confirm Release \/ Store release posture/);
  assert.match(freshSnap.freshProjectSetupHint, /Release Lab/);

  // 2. Enabling release.mode suppresses freshProjectSetupHint even with 0 tasks
  const factory = createFactory({ stateDir, projectSlug: project.slug });
  const { setProjectReleaseSettings } = await import("../plugin/server/core/project-settings.ts");
  setProjectReleaseSettings(stateDir, project.slug, { mode: "on-request" });
  const releaseOnSnap = await inspectFactoryForProject(deps, project);
  assert.equal(releaseOnSnap.freshProjectSetupHint, undefined, "release.mode !== off omits freshProjectSetupHint");

  // 3. Reset release.mode=off, record a contract_set task -> suppresses freshProjectSetupHint
  setProjectReleaseSettings(stateDir, project.slug, { mode: "off" });
  factory.setContract({
    task: "T-01",
    workspace: project.root,
    gate: "true",
    description: "## 1. Bounded Outcome\nInit\n## 2. Contract Boundary & Regression Invariants\nInit\n## 3. Excluded / Deferred\nNone\n## 4. Verification\ntrue",
  });
  const activeSnap = await inspectFactoryForProject(deps, project);
  assert.equal(activeSnap.freshProjectSetupHint, undefined, "project with recorded contract_set omits freshProjectSetupHint");
});

test("ADR 0093: inspectFactoryForProject exposes ghAuth.owners + defaultRepoName only when !hasOrigin && authenticated", async (t) => {
  clearGhAuthCache();
  t.after(() => clearGhAuthCache());

  const rootDir = makeTempDir("runner-gh-owners-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const project = makeRepo(t, "my-app");
  ensureProjectRegistered(stateDir, project.root);

  let authed = true;
  const runner = async (call: VaultRunnerCall) => {
    if (call.command === "gh" && call.args[0] === "auth") {
      if (!authed) throw new Error("not logged in");
      return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ login: "builder", active: true, state: "success" }] } }));
    }
    if (call.command === "gh" && call.args[0] === "api" && call.args[1] === "user") {
      return Buffer.from("builder\n");
    }
    if (call.command === "gh" && call.args[0] === "api" && call.args[1] === "user/orgs") {
      return Buffer.from("acme-org\nbuilder-org\n");
    }
    return Buffer.from("");
  };

  const deps: FactorySetupRunnerDeps = {
    stateDir,
    home,
    userHome,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    vaultRunner: runner,
  };

  // 1. !hasOrigin && authenticated -> populates owners and defaultRepoName
  const openSnap = await inspectFactoryForProject(deps, project);
  assert.deepEqual(openSnap.ghAuth, {
    installed: true,
    authenticated: true,
    user: "builder",
    owners: ["builder", "acme-org", "builder-org"],
    defaultRepoName: basename(project.root),
  });

  // 2. !hasOrigin && unauthenticated -> omits owners and defaultRepoName
  authed = false;
  clearGhAuthCache();
  const unauthSnap = await inspectFactoryForProject(deps, project);
  assert.deepEqual(unauthSnap.ghAuth, {
    installed: true,
    authenticated: false,
    user: null,
  });
  assert.equal("owners" in unauthSnap.ghAuth, false);
  assert.equal("defaultRepoName" in unauthSnap.ghAuth, false);

  // 3. hasOrigin && authenticated -> omits owners and defaultRepoName
  authed = true;
  clearGhAuthCache();
  execFileSync("git", ["remote", "add", "origin", "https://github.com/builder/my-app.git"], { cwd: project.root });
  const originSnap = await inspectFactoryForProject(deps, project);
  assert.equal(originSnap.hasOrigin, true);
  assert.deepEqual(originSnap.ghAuth, {
    installed: true,
    authenticated: true,
    user: "builder",
  });
  assert.equal("owners" in originSnap.ghAuth, false);
  assert.equal("defaultRepoName" in originSnap.ghAuth, false);
});

test("ADR 0093: executeFactorySetup preflights publish_github_private and connect_github_origin upfront without persisting invalid proposals", async (t) => {
  clearGhAuthCache();
  t.after(() => clearGhAuthCache());

  const rootDir = makeTempDir("runner-gh-preflight-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  // Unborn git repo (0 commits)
  const unbornRoot = makeTempDir("runner-unborn-");
  disposeDir(t, unbornRoot);
  execFileSync("git", ["init"], { cwd: unbornRoot, stdio: "pipe" });
  const unbornRes = resolveProject(unbornRoot);
  assert.ok(unbornRes.ok);
  const unborn = { root: unbornRes.root, slug: unbornRes.slug };
  ensureProjectRegistered(stateDir, unborn.root);

  const project = makeRepo(t, "preflight-app");
  ensureProjectRegistered(stateDir, project.root);

  let ghAuthed = false;
  let repoViewMode: "not-found" | "private" | "public" | "server-error" = "not-found";
  const runner = async (call: VaultRunnerCall) => {
    if (call.command === "gh" && call.args[0] === "auth") {
      if (!ghAuthed) throw new Error("not logged in");
      return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ login: "octo", active: true, state: "success" }] } }));
    }
    if (call.command === "gh" && call.args[0] === "api" && call.args[1] === "user") {
      return Buffer.from("octo\n");
    }
    if (call.command === "gh" && call.args[0] === "api" && call.args[1] === "user/orgs") {
      return Buffer.from("acme-org\n");
    }
    if (call.command === "gh" && call.args[0] === "repo" && call.args[1] === "view") {
      if (repoViewMode === "not-found") throw new Error("HTTP 404: Could not resolve to a Repository");
      if (repoViewMode === "server-error") throw new Error("HTTP 502: Bad Gateway");
      return Buffer.from(JSON.stringify({ visibility: repoViewMode.toUpperCase() }));
    }
    return builtinVaultRunner(call);
  };

  const deps: FactorySetupRunnerDeps = {
    stateDir,
    home,
    userHome,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    vaultRunner: runner,
  };

  // 1. gh-auth-required
  const unauth = await executeFactorySetup(deps, project, {
    actions: [{ kind: "publish_github_private", owner: "octo", name: "preflight-app" }],
    reason: "Publish private repo",
  });
  assert.equal(unauth.ok, false);
  if (!unauth.ok) assert.equal(unauth.code, "gh-auth-required");
  assert.equal(readSetupProposal(stateDir, project.slug), undefined);

  ghAuthed = true;
  clearGhAuthCache();

  // 2. invalid-github-owner when owner is not in ghAuth.owners
  const badOwner = await executeFactorySetup(deps, project, {
    actions: [{ kind: "publish_github_private", owner: "stranger-org", name: "preflight-app" }],
    reason: "Publish to external owner",
  });
  assert.equal(badOwner.ok, false);
  if (!badOwner.ok) assert.equal(badOwner.code, "invalid-github-owner");
  assert.equal(readSetupProposal(stateDir, project.slug), undefined);

  // 3. no-commits on unborn repo
  const unbornErr = await executeFactorySetup(deps, unborn, {
    actions: [{ kind: "publish_github_private", owner: "octo", name: "unborn-app" }],
    reason: "Publish unborn repo",
  });
  assert.equal(unbornErr.ok, false);
  if (!unbornErr.ok) assert.equal(unbornErr.code, "no-commits");
  assert.equal(readSetupProposal(stateDir, unborn.slug), undefined);

  // 4. github-repo-already-exists for publish_github_private
  repoViewMode = "private";
  const alreadyExists = await executeFactorySetup(deps, project, {
    actions: [{ kind: "publish_github_private", owner: "acme-org", name: "preflight-app" }],
    reason: "Publish existing repo",
  });
  assert.equal(alreadyExists.ok, false);
  if (!alreadyExists.ok) assert.equal(alreadyExists.code, "github-repo-already-exists");
  assert.equal(readSetupProposal(stateDir, project.slug), undefined);

  // 5. github-repo-not-found for connect_github_origin
  repoViewMode = "not-found";
  const missingConnect = await executeFactorySetup(deps, project, {
    actions: [{ kind: "connect_github_origin", owner: "octo", name: "preflight-app" }],
    reason: "Connect missing repo",
  });
  assert.equal(missingConnect.ok, false);
  if (!missingConnect.ok) assert.equal(missingConnect.code, "github-repo-not-found");
  assert.equal(readSetupProposal(stateDir, project.slug), undefined);

  // 6. github-repo-not-private for connect_github_origin
  repoViewMode = "public";
  const publicConnect = await executeFactorySetup(deps, project, {
    actions: [{ kind: "connect_github_origin", owner: "octo", name: "preflight-app" }],
    reason: "Connect public repo",
  });
  assert.equal(publicConnect.ok, false);
  if (!publicConnect.ok) assert.equal(publicConnect.code, "github-repo-not-private");
  assert.equal(readSetupProposal(stateDir, project.slug), undefined);

  // 7. Transient API error fails closed as github-preflight-failed
  repoViewMode = "server-error";
  const apiErr = await executeFactorySetup(deps, project, {
    actions: [{ kind: "connect_github_origin", owner: "octo", name: "preflight-app" }],
    reason: "Connect during outage",
  });
  assert.equal(apiErr.ok, false);
  if (!apiErr.ok) assert.equal(apiErr.code, "github-preflight-failed");

  // 8. origin-already-configured
  repoViewMode = "private";
  execFileSync("git", ["remote", "add", "origin", "https://github.com/octo/existing.git"], { cwd: project.root });
  const hasOriginErr = await executeFactorySetup(deps, project, {
    actions: [{ kind: "connect_github_origin", owner: "octo", name: "preflight-app" }],
    reason: "Connect when origin exists",
  });
  assert.equal(hasOriginErr.ok, false);
  if (!hasOriginErr.ok) assert.equal(hasOriginErr.code, "origin-already-configured");
  assert.equal(readSetupProposal(stateDir, project.slug), undefined);
});

test("ADR 0093: publish_github_private & connect_github_origin apply, sensitive warning, and isRetry-gated idempotency", async (t) => {
  clearGhAuthCache();
  t.after(() => clearGhAuthCache());

  const rootDir = makeTempDir("runner-gh-apply-retry-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(rootDir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const project = makeRepo(t, "apply-app", (dir) => {
    writeFileSync(join(dir, "README.md"), "# Apply App\n");
    writeFileSync(join(dir, ".env"), "API_KEY=secret\n");
  });
  ensureProjectRegistered(stateDir, project.root);

  let repoExists = false;
  let repoVisibility: "PRIVATE" | "PUBLIC" = "PRIVATE";
  let failCreateAfterRemote = false;
  let pushCalls = 0;
  const ghCalls: string[][] = [];
  const gitRemoteAddCalls: string[][] = [];

  const runner = async (call: VaultRunnerCall) => {
    if (call.command === "gh") {
      ghCalls.push([...call.args]);
      if (call.args[0] === "auth") {
        return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ login: "octo", active: true, state: "success" }] } }));
      }
      if (call.args[0] === "api" && call.args[1] === "user") {
        return Buffer.from("octo\n");
      }
      if (call.args[0] === "api" && call.args[1] === "user/orgs") {
        return Buffer.from("acme-org\n");
      }
      if (call.args[0] === "repo" && call.args[1] === "view") {
        if (!repoExists) throw new Error("HTTP 404: Could not resolve to a Repository");
        return Buffer.from(JSON.stringify({ visibility: repoVisibility }));
      }
      if (call.args[0] === "repo" && call.args[1] === "create") {
        repoExists = true;
        execFileSync("git", ["remote", "add", "origin", "https://github.com/acme-org/apply-app.git"], { cwd: project.root });
        if (failCreateAfterRemote) {
          throw new Error("remote: network timeout during push");
        }
        return Buffer.from("https://github.com/acme-org/apply-app\n");
      }
    }
    if (call.command === "git" && call.args[0] === "push") {
      pushCalls += 1;
      return Buffer.from("");
    }
    if (call.command === "git" && call.args[0] === "remote" && call.args[1] === "add") {
      gitRemoteAddCalls.push([...call.args]);
    }
    return builtinVaultRunner(call);
  };

  const deps: FactorySetupRunnerDeps = {
    stateDir,
    home,
    userHome,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    vaultRunner: runner,
  };

  // 1. Propose publish_github_private + set_release_mode (with tracked .env -> non-blocking warning)
  const created = await executeFactorySetup(deps, project, {
    actions: [
      { kind: "set_release_mode", mode: "on-request" },
      { kind: "publish_github_private", owner: "acme-org", name: "apply-app", description: "My private app" },
    ],
    reason: "Publish private repo and enable release mode",
  });
  assert.equal(created.ok, true, created.ok ? undefined : created.error);
  if (!created.ok || created.applied) return;
  assert.equal(created.warnings.length, 1);
  assert.match(created.warnings[0]!, /Tracked sensitive file\(s\).*\.env/);

  const persisted = readSetupProposal(stateDir, project.slug)!;
  assert.equal(persisted.actions[0]?.kind, "publish_github_private");
  assert.equal(persisted.actions[1]?.kind, "set_release_mode");

  // 2. Simulate partial failure inside gh repo create (origin added & repo created, push failed)
  failCreateAfterRemote = true;
  const firstApply = await applySetupProposalSteps(deps, project, persisted);
  assert.equal(firstApply.ok, false);
  if (firstApply.ok) return;
  assert.equal(firstApply.failedIndex, 0);
  assert.equal(firstApply.steps[0]?.status, "failed");
  assert.equal(firstApply.steps[1]?.status, "skipped");

  // 3. Initial pending apply must still fail closed with origin-already-configured even when origin matches!
  const pendingWithMatchingOrigin = await applySetupProposalSteps(deps, project, persisted);
  assert.equal(pendingWithMatchingOrigin.ok, false);
  if (!pendingWithMatchingOrigin.ok) {
    assert.equal(pendingWithMatchingOrigin.code, "origin-already-configured");
  }

  // 4. Retry (step.status === "failed"): matching origin + PRIVATE -> pushes HEAD and completes step 0 + step 1
  failCreateAfterRemote = false;
  const retryApply = await applySetupProposalSteps(deps, project, { steps: firstApply.steps });
  assert.equal(retryApply.ok, true, retryApply.ok ? undefined : retryApply.error);
  assert.equal(pushCalls, 1);
  assert.equal(retryApply.steps[0]?.status, "done");
  assert.equal(retryApply.steps[1]?.status, "done");

  // 5. Retry fails closed if origin points elsewhere
  const wrongOriginProj = makeRepo(t, "wrong-origin");
  execFileSync("git", ["remote", "add", "origin", "https://github.com/octo/other.git"], { cwd: wrongOriginProj.root });
  const wrongRetry = await applySetupProposalSteps(deps, wrongOriginProj, { steps: firstApply.steps });
  assert.equal(wrongRetry.ok, false);
  if (!wrongRetry.ok) assert.equal(wrongRetry.code, "origin-already-configured");

  // 6. connect_github_origin never pushes on initial apply or retry
  const connectProj = makeRepo(t, "connect-app");
  ensureProjectRegistered(stateDir, connectProj.root);
  repoExists = true;
  repoVisibility = "PRIVATE";
  const pushBeforeConnect = pushCalls;
  const connectProp = await executeFactorySetup(deps, connectProj, {
    actions: [{ kind: "connect_github_origin", owner: "acme-org", name: "apply-app" }],
    reason: "Connect existing private repo",
  });
  assert.equal(connectProp.ok, true, connectProp.ok ? undefined : connectProp.error);
  if (!connectProp.ok || connectProp.applied) return;

  const connectRecord = readSetupProposal(stateDir, connectProj.slug)!;
  const connectApply = await applySetupProposalSteps(deps, connectProj, connectRecord);
  assert.equal(connectApply.ok, true, connectApply.ok ? undefined : connectApply.error);
  assert.equal(pushCalls, pushBeforeConnect, "connect_github_origin must never push");
  assert.deepEqual(gitRemoteAddCalls, [["remote", "add", "origin", "https://github.com/acme-org/apply-app.git"]]);

  // Retry on connect_github_origin with matching origin + PRIVATE succeeds without pushing
  const connectRetry = await applySetupProposalSteps(deps, connectProj, {
    steps: [{ ...connectRecord.steps[0]!, status: "failed", error: "transient error" }],
  });
  assert.equal(connectRetry.ok, true);
  assert.equal(pushCalls, pushBeforeConnect, "connect_github_origin retry must never push");

  // Retry on connect_github_origin fails closed if repo became PUBLIC
  repoVisibility = "PUBLIC";
  const connectPublicRetry = await applySetupProposalSteps(deps, connectProj, {
    steps: [{ ...connectRecord.steps[0]!, status: "failed", error: "transient error" }],
  });
  assert.equal(connectPublicRetry.ok, false);
  if (!connectPublicRetry.ok) assert.equal(connectPublicRetry.code, "github-repo-not-private");
});

test("ADR 0093: applySetupProposalSteps bypasses 15s gh cache and probeGhOwners never caches transient failures", async (t) => {
  const rootDir = makeTempDir("gh-cache-bypass-");
  disposeDir(t, rootDir);
  const home = join(rootDir, "home");
  const stateDir = join(rootDir, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const proj = makeRepo(t, "cache-bypass-app");
  ensureProjectRegistered(stateDir, proj.root);

  let authOk = true;
  let orgsAvailable = true;
  let transientFail = true;
  const transientRunner = async (call: VaultRunnerCall): Promise<Buffer> => {
    if (call.command === "gh" && call.args[0] === "api" && call.args[1] === "user") {
      if (transientFail) throw new Error("network timeout");
      return Buffer.from("octo\n");
    }
    if (call.command === "gh" && call.args[0] === "api" && call.args[1] === "user/orgs") {
      if (transientFail) throw new Error("network timeout");
      return Buffer.from("acme-org\n");
    }
    throw new Error(`unexpected ${call.command} ${call.args.join(" ")}`);
  };

  // 1. probeGhOwners does not cache transient failures (immediate retry succeeds without clearGhAuthCache)
  const failedOwners = await probeGhOwners(transientRunner, null);
  assert.deepEqual(failedOwners, []);
  transientFail = false;
  const recoveredOwners = await probeGhOwners(transientRunner, null);
  assert.deepEqual(recoveredOwners, ["octo", "acme-org"]);

  // 2. applySetupProposalSteps bypasses 15s ghAuth/ghOwners caches on Approve & Apply
  const applyRunner = async (call: VaultRunnerCall): Promise<Buffer> => {
    if (call.command === "git") {
      return execFileSync("git", call.args, { cwd: call.cwd ?? proj.root });
    }
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      if (!authOk) throw new Error("not logged in to any GitHub hosts");
      return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ state: "success", active: true, login: "octo" }] } }));
    }
    if (call.command === "gh" && call.args[0] === "api" && call.args[1] === "user") {
      return Buffer.from("octo\n");
    }
    if (call.command === "gh" && call.args[0] === "api" && call.args[1] === "user/orgs") {
      return Buffer.from(orgsAvailable ? "acme-org\n" : "");
    }
    if (call.command === "gh" && call.args[0] === "repo" && call.args[1] === "view") {
      return Buffer.from(JSON.stringify({ visibility: "PRIVATE" }));
    }
    throw new Error(`unexpected ${call.command} ${call.args.join(" ")}`);
  };
  clearGhAuthCache();

  const deps: FactorySetupRunnerDeps = {
    home,
    stateDir,
    vaultRunner: applyRunner,
  };

  const created = await executeFactorySetup(deps, proj, {
    actions: [{ kind: "connect_github_origin", owner: "acme-org", name: "cache-bypass-app" }],
    reason: "Connect existing private org repo",
  });
  assert.equal(created.ok, true, created.ok ? undefined : created.error);
  if (!created.ok || created.applied) return;
  const record = readSetupProposal(stateDir, proj.slug)!;

  // Immediately revoke org membership without waiting 15s -> Approve & Apply must re-verify live
  orgsAvailable = false;
  const revokedOrgApply = await applySetupProposalSteps(deps, proj, record);
  assert.equal(revokedOrgApply.ok, false);
  if (!revokedOrgApply.ok) assert.equal(revokedOrgApply.code, "invalid-github-owner");

  // Immediately log out gh without waiting 15s -> Approve & Apply must re-verify live
  authOk = false;
  const loggedOutApply = await applySetupProposalSteps(deps, proj, record);
  assert.equal(loggedOutApply.ok, false);
  if (!loggedOutApply.ok) assert.equal(loggedOutApply.code, "gh-auth-required");
});

test("inspectFactoryForProject surfaces executionTarget/remoteDispatchRepo and set_store_execution_target enforces mobile guard, !hasOrigin warning, and atomic write", async (t) => {
  const { readReleaseLabProjectSettings, writeReleaseLabProjectExecutionTarget, releaseLabSettingsPath } =
    await import("../src/release-lab-settings.ts");
  const dir = makeTempDir("setup-exec-target-");
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const mobileRoot = join(dir, "mobile-app");
  const webRoot = join(dir, "web-app");
  mkdirSync(join(mobileRoot, "ios", "App.xcodeproj"), { recursive: true });
  mkdirSync(webRoot, { recursive: true });
  const mobileProj = { slug: "mobile-app-111111", root: mobileRoot };
  const webProj = { slug: "web-app-222222", root: webRoot };

  mkdirSync(join(home, "release-lab"), { recursive: true });
  writeFileSync(
    releaseLabSettingsPath(home),
    JSON.stringify({
      version: 1,
      remoteDispatchRepo: "daymanondev/release-lab-hub",
      projects: { [mobileProj.slug]: { executionTarget: "github-actions" } },
    }),
    "utf8",
  );

  const deps: FactorySetupRunnerDeps = {
    home,
    stateDir,
    listPlugins: async () => ({ ok: true, plugins: [] }),
  };

  // Tier 0 inspection reports executionTarget + remoteDispatchRepo
  const inspected = await inspectFactoryForProject(deps, mobileProj);
  assert.equal(inspected.storeRelease.executionTarget, "github-actions");
  assert.equal(inspected.storeRelease.remoteDispatchRepo, "daymanondev/release-lab-hub");

  // Non-mobile project rejected
  const refusedNonMobile = await executeFactorySetup(deps, webProj, {
    actions: [{ kind: "set_store_execution_target", target: "local" }],
    reason: "Switch non-mobile target",
  });
  assert.equal(refusedNonMobile.ok, false);
  if (!refusedNonMobile.ok) assert.equal(refusedNonMobile.code, "store-release-not-mobile");

  // Mobile without origin warns when targeting github-actions
  writeReleaseLabProjectExecutionTarget(home, mobileProj.slug, "local");
  const ghaProposal = await executeFactorySetup(deps, mobileProj, {
    actions: [{ kind: "set_store_execution_target", target: "github-actions" }],
    reason: "Offload heavy mobile builds to GitHub Actions",
  });
  assert.equal(ghaProposal.ok, true);
  if (!ghaProposal.ok || ghaProposal.applied) return;
  assert.ok(ghaProposal.warnings.some((w: string) => /origin/i.test(w)));

  // Approve & apply writes release-lab/settings.json atomically
  const record = readSetupProposal(stateDir, mobileProj.slug)!;
  const applied = await applySetupProposalSteps(deps, mobileProj, record);
  assert.equal(applied.ok, true);
  assert.equal(readReleaseLabProjectSettings(home, mobileProj.slug).executionTarget, "github-actions");
});
