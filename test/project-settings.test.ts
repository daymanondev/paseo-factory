import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { disposeDir, makeTempDir } from "./helpers.ts";
import {
  clearReleaseRequest,
  clearStoreReleaseRequest,
  HELPER_MCP_NAME_MAX_CHARS,
  isValidHelperMcpName,
  migrateLegacyExecutionState,
  projectSettingsAreValid,
  projectSettingsPath,
  readProjectSettings,
  readReleaseRequest,
  readReleaseSettings,
  readStoreReleaseRequest,
  readStoreReleaseSettings,
  resetProjectHelperMcps,
  resetProjectSkillPacks,
  setProjectHelperMcps,
  setProjectReleaseSettings,
  setProjectSkillPacks,
  setProjectStoreReleaseSettings,
  setReleaseRequest,
  setRepoMcpTrust,
  setStoreReleaseRequest,
  storeReleaseRequestPath,
  type RepoMcpTrustEntry,
} from "../src/project-settings.ts";
import { factoryErrorCode } from "./helpers.ts";

/** Per-Project settings (ADR 0056): defaults, skill-pack writes, and the unreadable-legacy-record safety rule. */

test("a Project with no settings record has the defaults; skill packs are validated and de-duplicated", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);
  assert.deepEqual(readProjectSettings(state, "alpha"), { schemaVersion: 1, revision: 0 });
  setProjectSkillPacks(state, "alpha", ["expo", "expo", "science"]);
  assert.deepEqual(readProjectSettings(state, "alpha").skillPacks, ["expo", "science"]);
  assert.throws(() => setProjectSkillPacks(state, "alpha", ["../escape"]), /Invalid Project skill pack/);
  assert.deepEqual(readProjectSettings(state, "alpha").skillPacks, ["expo", "science"], "a refused write changes nothing");
  setProjectSkillPacks(state, "alpha", [" release-tools ", "release-tools", "source-team-123"]);
  assert.deepEqual(readProjectSettings(state, "alpha").skillPacks, ["release-tools", "source-team-123"]);
  resetProjectSkillPacks(state, "alpha");
  assert.equal(readProjectSettings(state, "alpha").skillPacks, undefined);
});

test("a damaged settings record is refused by name, never read as defaults", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);
  mkdirSync(join(state, "projects/alpha"), { recursive: true });
  writeFileSync(projectSettingsPath(state, "alpha"), "{broken");
  assert.throws(() => readProjectSettings(state, "alpha"), /project-settings-invalid/);
});

test("boot cleanup leaves a legacy execution record it cannot read in place, and still removes Scrum artefacts", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);
  mkdirSync(join(state, "projects/alpha/scrum/runs/r1"), { recursive: true });
  writeFileSync(join(state, "projects/alpha/execution.json"), "{broken");
  const result = migrateLegacyExecutionState(state);
  assert.deepEqual(result.unreadable, ["alpha"]);
  assert.equal(readFileSync(join(state, "projects/alpha/execution.json"), "utf8"), "{broken", "unreadable data is never deleted");
  assert.equal(existsSync(projectSettingsPath(state, "alpha")), false);
  assert.equal(existsSync(join(state, "projects/alpha/scrum")), false);
});

test("release settings default to off, keep legacy settings valid, persist mode/branch/updatedAt, and drop pending requests when leaving on-request", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);

  // Absent settings read as off
  assert.deepEqual(readReleaseSettings(state, "alpha"), { mode: "off" });

  // Legacy project-settings.json without release stays valid
  mkdirSync(join(state, "projects/legacy"), { recursive: true });
  writeFileSync(projectSettingsPath(state, "legacy"), JSON.stringify({ schemaVersion: 1, revision: 2, skillPacks: ["expo"] }));
  assert.deepEqual(readReleaseSettings(state, "legacy"), { mode: "off" });
  assert.deepEqual(readProjectSettings(state, "legacy").skillPacks, ["expo"]);

  // Damaged release block is refused
  writeFileSync(projectSettingsPath(state, "legacy"), JSON.stringify({ schemaVersion: 1, revision: 3, release: { mode: "bogus", updatedAt: "x" } }));
  assert.throws(() => readProjectSettings(state, "legacy"), /project-settings-invalid/);

  // Write on-request + branch
  setProjectReleaseSettings(state, "alpha", { mode: "on-request", branch: "release" }, () => "2026-11-18T12:00:00.000Z");
  assert.deepEqual(readReleaseSettings(state, "alpha"), {
    mode: "on-request",
    branch: "release",
    updatedAt: "2026-11-18T12:00:00.000Z",
  });

  // Pending Release request is stored separately and survives mode-preserving branch updates
  setReleaseRequest(state, "alpha", { version: "0.14.0", requestedAt: "2026-11-18T12:05:00.000Z", requestedBy: "supervisor" });
  assert.deepEqual(readReleaseRequest(state, "alpha"), {
    version: "0.14.0",
    requestedAt: "2026-11-18T12:05:00.000Z",
    requestedBy: "supervisor",
  });

  setProjectReleaseSettings(state, "alpha", { branch: null }, () => "2026-11-18T12:06:00.000Z");
  assert.deepEqual(readReleaseSettings(state, "alpha"), { mode: "on-request", updatedAt: "2026-11-18T12:06:00.000Z" });
  assert.equal(readReleaseRequest(state, "alpha")?.version, "0.14.0");

  // Switching mode away from on-request drops pending request
  setProjectReleaseSettings(state, "alpha", { mode: "auto" }, () => "2026-11-18T12:07:00.000Z");
  assert.equal(readReleaseRequest(state, "alpha"), undefined);
  assert.equal(readReleaseSettings(state, "alpha").mode, "auto");

  // Explicit clear works cleanly
  setReleaseRequest(state, "alpha", { requestedAt: "2026-11-18T12:08:00.000Z" });
  assert.equal(clearReleaseRequest(state, "alpha"), true);
  assert.equal(readReleaseRequest(state, "alpha"), undefined);
});

test("store release settings default to off, keep legacy settings valid, persist mode/updatedAt, and drop pending requests when leaving on-request", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);

  // Absent settings read as off
  assert.deepEqual(readStoreReleaseSettings(state, "alpha"), { mode: "off" });

  // Legacy project-settings.json without storeRelease stays valid
  mkdirSync(join(state, "projects/legacy"), { recursive: true });
  writeFileSync(
    projectSettingsPath(state, "legacy"),
    JSON.stringify({ schemaVersion: 1, revision: 2, skillPacks: ["expo"] }),
  );
  assert.deepEqual(readStoreReleaseSettings(state, "legacy"), { mode: "off" });

  // Damaged storeRelease block is refused
  writeFileSync(
    projectSettingsPath(state, "legacy"),
    JSON.stringify({ schemaVersion: 1, revision: 3, storeRelease: { mode: "auto-production", updatedAt: "x" } }),
  );
  assert.throws(() => readProjectSettings(state, "legacy"), /project-settings-invalid/);

  // Write on-request
  setProjectStoreReleaseSettings(state, "alpha", { mode: "on-request" }, () => "2026-11-20T10:00:00.000Z");
  assert.deepEqual(readStoreReleaseSettings(state, "alpha"), {
    mode: "on-request",
    updatedAt: "2026-11-20T10:00:00.000Z",
  });

  // Pending Store release request is stored separately in store-release-request.json
  setStoreReleaseRequest(state, "alpha", {
    target: "production",
    platforms: ["android", "ios"],
    resumeRunId: "run-123",
    resolution: { approved: true },
    requestedAt: "2026-11-20T10:05:00.000Z",
    requestedBy: "supervisor",
  });
  assert.equal(existsSync(storeReleaseRequestPath(state, "alpha")), true);
  assert.deepEqual(readStoreReleaseRequest(state, "alpha"), {
    target: "production",
    platforms: ["android", "ios"],
    resumeRunId: "run-123",
    resolution: { approved: true },
    requestedAt: "2026-11-20T10:05:00.000Z",
    requestedBy: "supervisor",
  });

  // Keeping mode at on-request preserves pending request
  setProjectStoreReleaseSettings(state, "alpha", { mode: "on-request" }, () => "2026-11-20T10:06:00.000Z");
  assert.equal(readStoreReleaseRequest(state, "alpha")?.target, "production");

  // Switching mode away from on-request drops pending request
  setProjectStoreReleaseSettings(state, "alpha", { mode: "auto-staging" }, () => "2026-11-20T10:07:00.000Z");
  assert.equal(readStoreReleaseRequest(state, "alpha"), undefined);
  assert.equal(existsSync(storeReleaseRequestPath(state, "alpha")), false);
  assert.equal(readStoreReleaseSettings(state, "alpha").mode, "auto-staging");

  // Explicit clear works cleanly
  setStoreReleaseRequest(state, "alpha", { target: "staging", requestedAt: "2026-11-20T10:08:00.000Z" });
  assert.equal(clearStoreReleaseRequest(state, "alpha"), true);
  assert.equal(clearStoreReleaseRequest(state, "alpha"), false);
  assert.equal(readStoreReleaseRequest(state, "alpha"), undefined);
});


const VALID_SHA256 = "a".repeat(64);
const OTHER_SHA256 = "0123456789abcdef".repeat(4);

test("Wave 1: absent and legacy project-settings.json stay backward compatible with helperMcps and repoMcpTrust undefined", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);

  const absent = readProjectSettings(state, "alpha");
  assert.equal(absent.helperMcps, undefined);
  assert.equal(absent.repoMcpTrust, undefined);

  mkdirSync(join(state, "projects/legacy"), { recursive: true });
  writeFileSync(
    projectSettingsPath(state, "legacy"),
    JSON.stringify({ schemaVersion: 1, revision: 2, skillPacks: ["expo"] }),
  );
  const legacy = readProjectSettings(state, "legacy");
  assert.deepEqual(legacy.skillPacks, ["expo"]);
  assert.equal(legacy.helperMcps, undefined);
  assert.equal(legacy.repoMcpTrust, undefined);
  assert.equal(projectSettingsAreValid([]), false);
});

test("Wave 1: helperMcps schema validation accepts arbitrary names and empty array, and refuses invalid or prototype-pollution entries", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);
  mkdirSync(join(state, "projects/alpha"), { recursive: true });

  assert.equal(HELPER_MCP_NAME_MAX_CHARS, 128);
  assert.equal(projectSettingsAreValid({ schemaVersion: 1, revision: 0, helperMcps: [] }), true);
  assert.equal(
    projectSettingsAreValid({ schemaVersion: 1, revision: 0, helperMcps: ["exa", "custom-mcp", "@org/server", "github:mcp"] }),
    true,
  );
  assert.equal(
    projectSettingsAreValid({ schemaVersion: 1, revision: 0, helperMcps: ["x".repeat(128)] }),
    true,
  );

  const invalidHelperMcpsPayloads: unknown[] = [
    "exa",
    {},
    null,
    [123],
    [null],
    [""],
    ["   "],
    ["exa\x00"],
    ["exa\n"],
    ["x".repeat(129)],
    ["__proto__"],
    ["constructor"],
    ["prototype"],
  ];

  for (const helperMcps of invalidHelperMcpsPayloads) {
    assert.equal(
      projectSettingsAreValid({ schemaVersion: 1, revision: 0, helperMcps }),
      false,
      `expected helperMcps=${JSON.stringify(helperMcps)} to be invalid`,
    );
    writeFileSync(projectSettingsPath(state, "alpha"), JSON.stringify({ schemaVersion: 1, revision: 1, helperMcps }));
    assert.throws(() => readProjectSettings(state, "alpha"), factoryErrorCode("project-settings-invalid"));
  }
});

test("Wave 1: setProjectHelperMcps and resetProjectHelperMcps normalize, persist explicit [], increment revision, and preserve sibling fields", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);

  setProjectSkillPacks(state, "alpha", ["expo"]);
  setProjectReleaseSettings(state, "alpha", { mode: "on-request", branch: "release" }, () => "2026-12-02T00:00:00.000Z");
  setProjectStoreReleaseSettings(state, "alpha", { mode: "auto-staging" }, () => "2026-12-02T00:00:00.000Z");
  setRepoMcpTrust(
    state,
    "alpha",
    "repo-db",
    { sha256: VALID_SHA256, approvedAt: "2026-12-02T00:00:00.000Z", sourceFile: ".mcp.json" },
  );
  const seeded = readProjectSettings(state, "alpha");
  const seededWithLink: typeof seeded = {
    ...seeded,
    openDesignLink: {
      projectId: "od-1",
      projectName: "Design",
      sourceUpdatedAt: 100,
      syncedAt: "2026-12-02T00:00:00.000Z",
      digest: "d1",
      screenCount: 1,
      files: ["home.json"],
    },
  };
  writeFileSync(projectSettingsPath(state, "alpha"), JSON.stringify(seededWithLink));
  const revBefore = readProjectSettings(state, "alpha").revision;

  const updated = setProjectHelperMcps(state, "alpha", [" exa ", "exa", "@org/custom", "github:mcp"]);
  assert.deepEqual(updated.helperMcps, ["exa", "@org/custom", "github:mcp"]);
  assert.equal(updated.revision, revBefore + 1);
  assert.deepEqual(updated.skillPacks, ["expo"]);
  assert.equal(updated.openDesignLink?.projectId, "od-1");
  assert.equal(updated.release?.mode, "on-request");
  assert.equal(updated.storeRelease?.mode, "auto-staging");
  assert.equal(updated.repoMcpTrust?.["repo-db"]?.sha256, VALID_SHA256);

  // Refused writes do not mutate disk
  for (const bad of [["  "], ["__proto__"], ["constructor"], ["prototype"], ["bad\x07"], ["x".repeat(129)], "not-array" as unknown as string[]]) {
    assert.throws(() => setProjectHelperMcps(state, "alpha", bad), factoryErrorCode("invalid-helper-mcp"));
  }
  assert.deepEqual(readProjectSettings(state, "alpha").helperMcps, ["exa", "@org/custom", "github:mcp"]);
  assert.equal(readProjectSettings(state, "alpha").revision, revBefore + 1);

  // Explicit empty array [] must persist as [] (distinct from undefined)
  const emptied = setProjectHelperMcps(state, "alpha", []);
  assert.deepEqual(emptied.helperMcps, []);
  assert.deepEqual(readProjectSettings(state, "alpha").helperMcps, []);
  assert.equal(emptied.revision, revBefore + 2);

  // Reset clears helperMcps to undefined while preserving all sibling fields
  const reset = resetProjectHelperMcps(state, "alpha");
  assert.equal(reset.helperMcps, undefined);
  assert.equal("helperMcps" in readProjectSettings(state, "alpha"), false);
  assert.equal(reset.revision, revBefore + 3);
  assert.deepEqual(reset.skillPacks, ["expo"]);
  assert.equal(reset.openDesignLink?.projectId, "od-1");
  assert.equal(reset.release?.mode, "on-request");
  assert.equal(reset.storeRelease?.mode, "auto-staging");
  assert.equal(reset.repoMcpTrust?.["repo-db"]?.sha256, VALID_SHA256);
});

test("Wave 1: repoMcpTrust schema validation refuses malformed entries, unsafe sourceFile paths, and prototype-pollution keys", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);
  mkdirSync(join(state, "projects/alpha"), { recursive: true });

  const validEntry: RepoMcpTrustEntry = {
    sha256: VALID_SHA256,
    approvedAt: "2026-12-02T10:00:00.000Z",
    sourceFile: ".pi/mcp.json",
  };
  assert.equal(projectSettingsAreValid({ schemaVersion: 1, revision: 0, repoMcpTrust: {} }), true);
  assert.equal(projectSettingsAreValid({ schemaVersion: 1, revision: 0, repoMcpTrust: { "repo-srv": validEntry } }), true);

  // Raw JSON prototype-pollution keys
  for (const unsafeKey of ["__proto__", "constructor", "prototype"]) {
    const rawJson = `{"schemaVersion":1,"revision":1,"repoMcpTrust":{${JSON.stringify(unsafeKey)}:${JSON.stringify(validEntry)}}}`;
    const parsed = JSON.parse(rawJson);
    assert.equal(projectSettingsAreValid(parsed), false, `expected ${unsafeKey} key to fail projectSettingsAreValid`);
    writeFileSync(projectSettingsPath(state, "alpha"), rawJson);
    assert.throws(() => readProjectSettings(state, "alpha"), factoryErrorCode("project-settings-invalid"));
  }

  const invalidTrustValues: unknown[] = [
    null,
    [],
    "bad",
    { "srv": null },
    { "srv": [] },
    { " srv ": validEntry },
    { "srv": { ...validEntry, sha256: "not-hex" } },
    { "srv": { ...validEntry, sha256: "a".repeat(63) } },
    { "srv": { ...validEntry, sha256: "A".repeat(64) } },
    { "srv": { ...validEntry, sha256: 123 } },
    { "srv": { ...validEntry, approvedAt: "" } },
    { "srv": { ...validEntry, approvedAt: "not-a-date" } },
    { "srv": { ...validEntry, approvedAt: 123 } },
    { "srv": { ...validEntry, sourceFile: "" } },
    { "srv": { ...validEntry, sourceFile: "  .mcp.json  " } },
    { "srv": { ...validEntry, sourceFile: "/abs/.mcp.json" } },
    { "srv": { ...validEntry, sourceFile: "\\abs\\.mcp.json" } },
    { "srv": { ...validEntry, sourceFile: "C:\\repo\\.mcp.json" } },
    { "srv": { ...validEntry, sourceFile: "../.mcp.json" } },
    { "srv": { ...validEntry, sourceFile: "./.mcp.json" } },
    { "srv": { ...validEntry, sourceFile: "a/../.mcp.json" } },
    { "srv": { ...validEntry, sourceFile: ".mcp\x00.json" } },
  ];

  for (const repoMcpTrust of invalidTrustValues) {
    assert.equal(
      projectSettingsAreValid({ schemaVersion: 1, revision: 0, repoMcpTrust }),
      false,
      `expected repoMcpTrust=${JSON.stringify(repoMcpTrust)} to be invalid`,
    );
    writeFileSync(projectSettingsPath(state, "alpha"), JSON.stringify({ schemaVersion: 1, revision: 1, repoMcpTrust }));
    assert.throws(() => readProjectSettings(state, "alpha"), factoryErrorCode("project-settings-invalid"));
  }
});

test("Wave 1: setRepoMcpTrust adds, normalizes sha256, uses now(), removes via null, and preserves siblings", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);

  setProjectSkillPacks(state, "alpha", ["firebase"]);
  setProjectHelperMcps(state, "alpha", ["exa"]);

  const added = setRepoMcpTrust(
    state,
    "alpha",
    " custom-repo ",
    { sha256: OTHER_SHA256.toUpperCase(), sourceFile: ".mcp.json" },
    () => "2026-12-02T12:34:56.000Z",
  );
  assert.deepEqual(added.repoMcpTrust, {
    "custom-repo": {
      sha256: OTHER_SHA256.toLowerCase(),
      approvedAt: "2026-12-02T12:34:56.000Z",
      sourceFile: ".mcp.json",
    },
  });
  assert.deepEqual(added.skillPacks, ["firebase"]);
  assert.deepEqual(added.helperMcps, ["exa"]);

  const addedSecond = setRepoMcpTrust(state, "alpha", "pi-tool", {
    sha256: VALID_SHA256,
    approvedAt: "2026-12-02T13:00:00.000Z",
    sourceFile: ".pi/mcp.json",
  });
  assert.equal(Object.keys(addedSecond.repoMcpTrust ?? {}).length, 2);
  assert.equal(addedSecond.repoMcpTrust?.["custom-repo"]?.sha256, OTHER_SHA256);
  assert.equal(addedSecond.repoMcpTrust?.["pi-tool"]?.sourceFile, ".pi/mcp.json");

  // Refused trust updates do not mutate disk
  assert.throws(
    () => setRepoMcpTrust(state, "alpha", "__proto__", { sha256: VALID_SHA256, sourceFile: ".mcp.json" }),
    factoryErrorCode("invalid-repo-mcp-trust"),
  );
  assert.throws(
    () => setRepoMcpTrust(state, "alpha", "bad", { sha256: "short", sourceFile: ".mcp.json" }),
    factoryErrorCode("invalid-repo-mcp-trust"),
  );
  assert.throws(
    () => setRepoMcpTrust(state, "alpha", "bad", { sha256: VALID_SHA256, sourceFile: "../.mcp.json" }),
    factoryErrorCode("invalid-repo-mcp-trust"),
  );
  assert.throws(
    () => setRepoMcpTrust(state, "alpha", "bad", { sha256: VALID_SHA256, sourceFile: ".mcp.json", approvedAt: "invalid" }),
    factoryErrorCode("invalid-repo-mcp-trust"),
  );
  assert.equal(readProjectSettings(state, "alpha").revision, addedSecond.revision);

  // Removing missing server safely increments revision and preserves existing entries
  const afterMissingRemove = setRepoMcpTrust(state, "alpha", "nonexistent", null);
  assert.equal(afterMissingRemove.revision, addedSecond.revision + 1);
  assert.equal(Object.keys(afterMissingRemove.repoMcpTrust ?? {}).length, 2);

  // Removing one entry preserves the other
  const afterOneRemove = setRepoMcpTrust(state, "alpha", "custom-repo", null);
  assert.deepEqual(Object.keys(afterOneRemove.repoMcpTrust ?? {}), ["pi-tool"]);

  // Removing last entry omits repoMcpTrust cleanly
  const afterLastRemove = setRepoMcpTrust(state, "alpha", "pi-tool", null);
  assert.equal(afterLastRemove.repoMcpTrust, undefined);
  assert.equal("repoMcpTrust" in readProjectSettings(state, "alpha"), false);
  assert.deepEqual(afterLastRemove.skillPacks, ["firebase"]);
  assert.deepEqual(afterLastRemove.helperMcps, ["exa"]);
});

test("Wave 1 / M5: MCP name validation aligns across helperMcps, setRepoMcpTrust, and projectSettingsAreValid", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);
  const validEntry: RepoMcpTrustEntry = {
    sha256: VALID_SHA256,
    approvedAt: "2026-12-02T10:00:00.000Z",
    sourceFile: ".mcp.json",
  };

  for (const validName of ["@acme/mcp", "my:mcp", "@org/server", "github:mcp", "my.repo_mcp-v2"]) {
    assert.equal(isValidHelperMcpName(validName), true, `expected ${validName} valid`);
    assert.equal(projectSettingsAreValid({ schemaVersion: 1, revision: 0, helperMcps: [validName], repoMcpTrust: { [validName]: validEntry } }), true);
    const updatedHelpers = setProjectHelperMcps(state, "alpha", [validName]);
    assert.deepEqual(updatedHelpers.helperMcps, [validName]);
    const updatedTrust = setRepoMcpTrust(state, "alpha", validName, { sha256: VALID_SHA256, sourceFile: ".mcp.json" });
    assert.equal(updatedTrust.repoMcpTrust?.[validName]?.sha256, VALID_SHA256);
  }

  const badNames = [
    "../evil",
    "..",
    ".",
    "./evil",
    "/abs",
    "evil/",
    "a//b",
    "a/../b",
    "\\",
    "..\\evil",
    "bad name",
    "paseo_factory",
    "paseo-factory",
    "__proto__",
    "constructor",
    "prototype",
    " exa ",
    "exa\n",
    "x".repeat(129),
  ];
  for (const badName of badNames) {
    assert.equal(isValidHelperMcpName(badName), badName === " exa ", `expected isValidHelperMcpName(${JSON.stringify(badName)})`);
    assert.equal(projectSettingsAreValid({ schemaVersion: 1, revision: 0, helperMcps: [badName] }), false);
    if (badName !== " exa ") {
      assert.throws(() => setProjectHelperMcps(state, "alpha", [badName]), factoryErrorCode("invalid-helper-mcp"));
      assert.throws(() => setRepoMcpTrust(state, "alpha", badName, { sha256: VALID_SHA256, sourceFile: ".mcp.json" }), factoryErrorCode("invalid-repo-mcp-trust"));
    }
  }
  // Persisted untrimmed helperMcps in project-settings.json must be refused on read
  writeFileSync(projectSettingsPath(state, "alpha"), JSON.stringify({ schemaVersion: 1, revision: 1, helperMcps: [" exa "] }));
  assert.throws(() => readProjectSettings(state, "alpha"), factoryErrorCode("project-settings-invalid"));
});

test("release & store-release settings preserve pending requests on branch-only edits and clear on mode transitions", (t) => {
  const state = makeTempDir();
  disposeDir(t, state);

  // Branch-only edit in auto preserves pending release-request.json
  setProjectReleaseSettings(state, "alpha", { mode: "auto", branch: "main" });
  setReleaseRequest(state, "alpha", { version: "1.2.0", requestedAt: "2026-12-03T10:00:00.000Z" });
  setProjectReleaseSettings(state, "alpha", { branch: "release" });
  assert.equal(readReleaseRequest(state, "alpha")?.version, "1.2.0");

  // Same-mode write in auto with branch change also preserves pending release-request.json
  setProjectReleaseSettings(state, "alpha", { mode: "auto", branch: "trunk" });
  assert.equal(readReleaseRequest(state, "alpha")?.version, "1.2.0");

  // Transitioning auto -> on-request drops pending release-request.json
  setProjectReleaseSettings(state, "alpha", { mode: "on-request" });
  assert.equal(readReleaseRequest(state, "alpha"), undefined);

  // Transitioning on-request -> off drops pending release-request.json
  setReleaseRequest(state, "alpha", { version: "1.2.1", requestedAt: "2026-12-03T10:01:00.000Z" });
  setProjectReleaseSettings(state, "alpha", { mode: "off" });
  assert.equal(readReleaseRequest(state, "alpha"), undefined);

  // Store release: same-mode write preserves pending request, mode transition or off drops it
  setProjectStoreReleaseSettings(state, "alpha", { mode: "auto-staging" });
  setStoreReleaseRequest(state, "alpha", { target: "staging", platforms: ["android"], requestedAt: "2026-12-03T10:02:00.000Z" });
  setProjectStoreReleaseSettings(state, "alpha", { mode: "auto-staging" });
  assert.equal(readStoreReleaseRequest(state, "alpha")?.target, "staging");

  setProjectStoreReleaseSettings(state, "alpha", { mode: "on-request" });
  assert.equal(readStoreReleaseRequest(state, "alpha"), undefined);

  setStoreReleaseRequest(state, "alpha", { target: "staging", requestedAt: "2026-12-03T10:03:00.000Z" });
  setProjectStoreReleaseSettings(state, "alpha", { mode: "off" });
  assert.equal(readStoreReleaseRequest(state, "alpha"), undefined);
});
