import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { disposeDir, factoryErrorCode, gitCommitAll, makeTempDir } from "./helpers.ts";
import {
  deleteSkillPack,
  listSkillPacks,
  mergeSkillPackStores,
  readSkillPackStore,
  saveSkillPack,
} from "../src/skill-packs.ts";
import {
  buildRoleSkillMatrix,
  discoverHostEcosystems,
  ensureCompanionPluginSkills,
  importHostSkillOrPack,
  inspectSkillHub,
  resolveRoleSkillsForProject,
} from "../src/skill-hub.ts";
import { SLP_ROLE_SKILLS } from "../src/skill-hub.ts";
import { provisionPiAgentHome } from "../src/pi-home.ts";
import { ensureProjectRegistered } from "../src/project.ts";

function installSyntheticReleaseLabSkill(pluginDir: string, content: string): string {
  const skillDir = join(pluginDir, "skill", "mobile-store-release");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), content);
  return skillDir;
}

test("Skill hub discovers mobile-store-release from installed factory-release-lab plugin and host roots without phantom entries", (t) => {
  const dir = makeTempDir("skill-hub-store-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const paseoHome = join(dir, "paseo-home");
  mkdirSync(userHome, { recursive: true });
  mkdirSync(paseoHome, { recursive: true });

  // 1. Absent factory-release-lab adds no extra host ecosystem
  const emptyCatalog = discoverHostEcosystems(userHome, paseoHome);
  assert.equal(emptyCatalog.some((e) => e.id === "paseo:factory-release-lab"), false);
  assert.equal(emptyCatalog.length, 1);

  // 2. Versioned install picks newest version dir and surfaces mobile-store-release
  const oldVer = join(paseoHome, "plugins", "factory-release-lab", "v1");
  const newVer = join(paseoHome, "plugins", "factory-release-lab", "v2");
  installSyntheticReleaseLabSkill(oldVer, "---\nname: mobile-store-release\n---\n# Old\n");
  installSyntheticReleaseLabSkill(newVer, "---\nname: mobile-store-release\n---\n# New v2\n");
  const tOld = new Date("2026-01-01T00:00:00Z");
  const tNew = new Date("2026-06-01T00:00:00Z");
  utimesSync(oldVer, tOld, tOld);
  utimesSync(newVer, tNew, tNew);

  const catalog = discoverHostEcosystems(userHome, paseoHome);
  const labEntry = catalog.find((e) => e.id === "paseo:factory-release-lab");
  assert.ok(labEntry, "factory-release-lab appears in Skill Hub host catalog");
  assert.deepEqual(labEntry.skills, ["mobile-store-release"]);
  assert.equal(labEntry.status, "available");
  assert.equal(labEntry.ecosystem, "paseo");

  // 3. Importing via Skill Hub installs mobile-store-release into ~/.agents/skills and links providers
  const imported = importHostSkillOrPack({ id: "paseo:factory-release-lab", userHome, paseoHome });
  assert.equal(imported.ok, true);
  assert.equal(
    readFileSync(join(userHome, ".agents", "skills", "mobile-store-release", "SKILL.md"), "utf8"),
    "---\nname: mobile-store-release\n---\n# New v2\n",
  );
  assert.equal(
    existsSync(join(userHome, ".pi", "agent", "skills", "mobile-store-release", "SKILL.md")),
    true,
  );

  const hubAfter = inspectSkillHub({ userHome, paseoHome });
  assert.equal(hubAfter.hostCatalog.find((e) => e.id === "paseo:factory-release-lab")?.status, "linked");
  assert.equal(hubAfter.installedSkills.some((s) => s.name === "mobile-store-release"), true);
});

test("Skill hub discovers factory-release-lab skill directory via config.json subpath install and host skill roots", (t) => {
  const dir = makeTempDir("skill-hub-config-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const paseoHome = join(dir, "paseo-home");
  const localCheckout = join(dir, "local-lab");
  mkdirSync(join(localCheckout, "plugin"), { recursive: true });
  installSyntheticReleaseLabSkill(localCheckout, "---\nname: mobile-store-release\n---\n# Local\n");
  mkdirSync(paseoHome, { recursive: true });
  writeFileSync(
    join(paseoHome, "config.json"),
    JSON.stringify({ plugins: { "factory-release-lab": { path: join(localCheckout, "plugin"), enabled: true } } }),
  );
  mkdirSync(join(userHome, ".claude", "skills", "mobile-store-release"), { recursive: true });
  writeFileSync(join(userHome, ".claude", "skills", "mobile-store-release", "SKILL.md"), "# Host\n");

  const catalog = discoverHostEcosystems(userHome, paseoHome);
  assert.ok(catalog.some((e) => e.id === "paseo:factory-release-lab" && e.skills.includes("mobile-store-release")));
  assert.ok(catalog.some((e) => e.id === "claude:mobile-store-release" && e.skills.includes("mobile-store-release")));
});

test("mobile-store-release is provisioned to Peers on Native Android, Native iOS, Expo, and manifest projects (never Lead or non-mobile)", (t) => {
  const dir = makeTempDir("skill-hub-peer-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");

  const labVer = join(paseoHome, "plugins", "factory-release-lab", "v1");
  installSyntheticReleaseLabSkill(labVer, "---\nname: mobile-store-release\n---\n# Store Skill\n");

  // Companion skill sync provisions mobile-store-release safely without vendoring in repo
  const warnings: string[] = [];
  const synced = ensureCompanionPluginSkills({ userHome, paseoHome }, (msg) => warnings.push(msg));
  assert.equal(warnings.length, 0);
  assert.ok(synced.includes("mobile-store-release"));
  assert.equal(existsSync(join(userHome, ".agents", "skills", "mobile-store-release", "SKILL.md")), true);

  const nonMobileRoot = join(dir, "plain");
  mkdirSync(nonMobileRoot, { recursive: true });
  writeFileSync(join(nonMobileRoot, "README.md"), "# Plain\n");
  assert.equal(
    resolveRoleSkillsForProject({ role: "peer", projectRoot: nonMobileRoot, userHome, stateDir, paseoHome }).includes("mobile-store-release"),
    false,
  );

  const androidRoot = join(dir, "native-android");
  mkdirSync(join(androidRoot, "android", "app"), { recursive: true });
  writeFileSync(join(androidRoot, "android", "app", "build.gradle"), "android {}\n");
  gitCommitAll(androidRoot);

  const iosRoot = join(dir, "native-ios");
  mkdirSync(join(iosRoot, "ios", "Demo.xcodeproj"), { recursive: true });

  const manifestRoot = join(dir, "manifest-only");
  mkdirSync(join(manifestRoot, ".store-release"), { recursive: true });
  writeFileSync(join(manifestRoot, ".store-release", "manifest.json"), JSON.stringify({ appKey: "synth-app" }));

  for (const mobileRoot of [androidRoot, iosRoot, manifestRoot]) {
    const peerSkills = resolveRoleSkillsForProject({ role: "peer", projectRoot: mobileRoot, userHome, stateDir, paseoHome });
    assert.ok(peerSkills.includes("mobile-store-release"), `${mobileRoot} peer skills include mobile-store-release`);

    const matrix = buildRoleSkillMatrix({ projectRoot: mobileRoot, userHome, stateDir, paseoHome });
    assert.ok(matrix.find((r) => r.role === "peer")?.skills.includes("mobile-store-release"));
    assert.equal(matrix.find((r) => r.role === "lead")?.skills.includes("mobile-store-release"), false);
  }

  // Pi harness provisioning includes +~/.agents/skills/mobile-store-release for mobile Peer
  const sourcePi = join(userHome, ".pi", "agent");
  mkdirSync(sourcePi, { recursive: true });
  const proj = ensureProjectRegistered(stateDir, androidRoot);
  assert.ok(proj.ok);
  const peerHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    project: { root: androidRoot, slug: proj.slug },
    task: "T-01",
    sourceAgentDir: sourcePi,
    helperMcpSources: { userHome },
  });
  const piSettings = JSON.parse(readFileSync(join(peerHome, "settings.json"), "utf8")) as { skills: string[] };
  assert.ok(piSettings.skills.includes("+~/.agents/skills/mobile-store-release"));
});


test("Wave 2: Skill Hub surfaces repo-only skills with origin: repo, repo-wins precedence for Peer, zero symlinkDriftCount, and Lead pinned", (t) => {
  const dir = makeTempDir("skill-hub-repo-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repo = join(dir, "repo");
  const outside = join(dir, "outside");

  // Global ~/.agents/skills has "tdd" and colliding "shared-skill"
  mkdirSync(join(userHome, ".agents", "skills", "tdd"), { recursive: true });
  writeFileSync(join(userHome, ".agents", "skills", "tdd", "SKILL.md"), "# Global TDD\n");
  mkdirSync(join(userHome, ".agents", "skills", "shared-skill"), { recursive: true });
  writeFileSync(join(userHome, ".agents", "skills", "shared-skill", "SKILL.md"), "# Global Shared\n");
  // Link provider harness dirs for global skills so global drift is 0
  for (const harnessDir of [
    join(userHome, ".pi", "agent", "skills"),
    join(userHome, ".claude", "skills"),
    join(userHome, ".gemini", "config", "skills"),
    join(userHome, ".codex", "skills"),
  ]) {
    mkdirSync(harnessDir, { recursive: true });
    symlinkSync(join(userHome, ".agents", "skills", "tdd"), join(harnessDir, "tdd"));
    symlinkSync(join(userHome, ".agents", "skills", "shared-skill"), join(harnessDir, "shared-skill"));
  }

  // Repo has repo-only skill, colliding "shared-skill", and an escaping symlink (which must be rejected)
  mkdirSync(join(repo, ".claude", "skills", "repo-only-skill"), { recursive: true });
  writeFileSync(join(repo, ".claude", "skills", "repo-only-skill", "SKILL.md"), "# Repo Only\n");
  mkdirSync(join(repo, ".agents", "skills", "shared-skill"), { recursive: true });
  writeFileSync(join(repo, ".agents", "skills", "shared-skill", "SKILL.md"), "# Repo Shared\n");
  mkdirSync(join(outside, "escaped"), { recursive: true });
  writeFileSync(join(outside, "escaped", "SKILL.md"), "# Escaped\n");
  symlinkSync(join(outside, "escaped"), join(repo, ".claude", "skills", "escaped-skill"));
  gitCommitAll(repo, "init repo");

  // Peer gets repo-only-skill and shared-skill (deduped); Lead stays pinned
  const peerSkills = resolveRoleSkillsForProject({ role: "peer", projectRoot: repo, userHome, stateDir, paseoHome });
  assert.equal(peerSkills.includes("repo-only-skill"), true);
  assert.equal(peerSkills.includes("shared-skill"), true);
  assert.equal(peerSkills.includes("escaped-skill"), false);
  assert.equal(peerSkills.filter((s) => s === "shared-skill").length, 1);

  const leadSkills = resolveRoleSkillsForProject({ role: "lead", projectRoot: repo, userHome, stateDir, paseoHome });
  assert.deepEqual(leadSkills, [...SLP_ROLE_SKILLS.lead]);

  const matrix = buildRoleSkillMatrix({ projectRoot: repo, userHome, stateDir, paseoHome });
  const peerMatrix = matrix.find((r) => r.role === "peer")?.skills ?? [];
  const leadMatrix = matrix.find((r) => r.role === "lead")?.skills ?? [];
  assert.equal(peerMatrix.includes("repo-only-skill"), true);
  assert.equal(peerMatrix.includes("shared-skill"), true);
  assert.equal(peerMatrix.includes("escaped-skill"), false);
  assert.deepEqual(leadMatrix, [...SLP_ROLE_SKILLS.lead]);

  const hub = inspectSkillHub({ projectRoot: repo, userHome, stateDir, paseoHome });
  assert.equal(hub.symlinkDriftCount, 0, "repo skills must not trigger false symlinkDriftCount");
  assert.equal(hub.installedSkills.filter((s) => s.name === "shared-skill").length, 1, "deduplicated by name");

  const repoOnlyEntry = hub.installedSkills.find((s) => s.name === "repo-only-skill") as Record<string, unknown> | undefined;
  assert.ok(repoOnlyEntry);
  assert.equal(repoOnlyEntry.origin, "repo");
  assert.equal(repoOnlyEntry.repoSource, "claude");
  assert.equal(repoOnlyEntry.repoRelativePath, ".claude/skills/repo-only-skill");
  assert.equal(repoOnlyEntry.overridesGlobal, undefined);

  const sharedEntry = hub.installedSkills.find((s) => s.name === "shared-skill") as Record<string, unknown> | undefined;
  assert.ok(sharedEntry);
  assert.equal(sharedEntry.origin, "repo");
  assert.equal(sharedEntry.overridesGlobal, true);
  assert.equal(sharedEntry.repoRelativePath, ".agents/skills/shared-skill");

  const tddEntry = hub.installedSkills.find((s) => s.name === "tdd") as Record<string, unknown> | undefined;
  assert.ok(tddEntry);
  assert.equal(tddEntry.origin, "global");
  assert.equal((hub as Record<string, unknown>).repoSkills !== undefined, true);
});

test("M7 Gap 1: skill-packs store handles Object.prototype key names safely without corruption", (t) => {
  const dir = makeTempDir("skill-packs-proto-");
  disposeDir(t, dir);
  const state1 = join(dir, "s1");
  const state2 = join(dir, "s2");
  mkdirSync(state1, { recursive: true });
  mkdirSync(state2, { recursive: true });

  // deleteSkillPack on empty store with prototype keys must throw skill-pack-not-found, never corrupt disk
  for (const protoId of ["constructor", "toString", "valueOf", "__proto__"]) {
    assert.throws(() => deleteSkillPack(state2, protoId), factoryErrorCode("skill-pack-not-found"));
    assert.deepEqual(listSkillPacks(state2), []);
  }

  // First save of "Constructor" gets id: "constructor", second gets "constructor-2"
  const p1 = saveSkillPack(state1, { name: "Constructor", skills: ["tdd"] });
  assert.equal(p1.id, "constructor");
  const p2 = saveSkillPack(state1, { name: "Constructor", skills: ["tdd"] });
  assert.equal(p2.id, "constructor-2");

  const pToString = saveSkillPack(state1, { id: "toString", name: "ToString", skills: ["tdd"] });
  assert.equal(pToString.id, "toString");
  const pValueOf = saveSkillPack(state1, { id: "valueOf", name: "ValueOf", skills: ["tdd"] });
  assert.equal(pValueOf.id, "valueOf");

  assert.deepEqual(
    listSkillPacks(state1).map((p) => p.id).sort(),
    ["constructor", "constructor-2", "toString", "valueOf"],
  );

  // deleteSkillPack marks prototype-key pack deleted cleanly without corrupting store
  deleteSkillPack(state1, "constructor");
  deleteSkillPack(state1, "toString");
  assert.deepEqual(
    listSkillPacks(state1).map((p) => p.id).sort(),
    ["constructor-2", "valueOf"],
  );

  // mergeSkillPackStores preserves constructor/toString/valueOf keys on empty or older local store
  const merged = mergeSkillPackStores(
    { packs: {} },
    {
      packs: {
        constructor: { id: "constructor", name: "Constructor", skills: ["tdd"], updatedAt: "2026-01-01T00:00:00.000Z" },
        toString: { id: "toString", name: "ToString", skills: ["tdd"], updatedAt: "2026-01-01T00:00:00.000Z" },
        valueOf: { id: "valueOf", name: "ValueOf", skills: ["tdd"], updatedAt: "2026-01-01T00:00:00.000Z" },
      },
    },
    true,
  );
  assert.deepEqual(Object.keys(merged.packs).sort(), ["constructor", "toString", "valueOf"]);

  // Malicious __proto__ key in raw skill-packs.json is rejected by readSkillPackStore
  const badState = join(dir, "bad");
  mkdirSync(badState, { recursive: true });
  writeFileSync(
    join(badState, "skill-packs.json"),
    '{"packs":{"__proto__":{"id":"__proto__","name":"evil","skills":["tdd"],"updatedAt":"2026-01-01T00:00:00.000Z"}}}',
  );
  assert.throws(() => readSkillPackStore(badState), factoryErrorCode("skill-packs-invalid"));
});
