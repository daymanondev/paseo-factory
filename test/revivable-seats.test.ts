import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  beginInFlightRevive,
  clearLeadAutoReviveGuard,
  clearPluginArchiveMarker,
  clearRevivablePeer,
  clearRevivableSeat,
  consumePluginArchiveMarker,
  endInFlightRevive,
  hasPluginArchiveMarker,
  isReviveInFlight,
  leadReviveGuardPath,
  listRevivablePeerRecords,
  markPluginArchiveMarker,
  pluginArchiveMarkersPath,
  productRevivableSupervisorPath,
  readLeadAutoReviveGuard,
  readPluginArchiveMarkers,
  readRevivablePeer,
  readRevivableSeat,
  revivableLeadPath,
  revivablePeerPath,
  revivableSupervisorPath,
  writeLeadAutoReviveGuard,
  writeRevivablePeer,
  writeRevivableSeat,
  type LeadAutoReviveGuard,
  type RevivableSeatRecord,
  type RevivableSeatTarget,
} from "../src/revivable-seats.ts";
import { projectStateDir } from "../src/project.ts";
import { disposeDir, factoryErrorCode, makeTempDir } from "./helpers.ts";

function makeRecord(overrides: Partial<RevivableSeatRecord> = {}): RevivableSeatRecord {
  return {
    version: 1,
    seatKind: "lead",
    agentId: "agent-1",
    projectSlug: "proj-a",
    provider: "pi/zai/glm-5.3",
    providerFamily: "pi",
    model: "glm-5.3",
    thinkingOptionId: "high",
    lane: "pi/zai/glm-5.3:high",
    cwd: "/tmp/repo",
    workspaceId: "ws-1",
    title: "Lead",
    labels: { seat: "lead", project: "proj-a" },
    persistence: {
      provider: "pi",
      sessionId: "sess-1",
      nativeHandle: "/tmp/sess-1.jsonl",
      metadata: { source: "test" },
    },
    wasRunningAtArchive: false,
    archivedAt: "2026-12-16T08:00:00.000Z",
    reason: "outside-archive",
    handoverPath: "lead-handoff.md",
    ...overrides,
  };
}

test("atomic read/write/clear of revivable seat records (lead, supervisor, product-supervisor, peer)", (t) => {
  const dir = makeTempDir("revivable-seats-");
  disposeDir(t, dir);

  const cases: Array<{
    name: string;
    record: RevivableSeatRecord;
    target: RevivableSeatTarget;
    expectedPath: string;
  }> = [
    {
      name: "lead",
      record: makeRecord({ seatKind: "lead", agentId: "lead-1", projectSlug: "proj-a", handoverPath: "lead-handoff.md" }),
      target: { seatKind: "lead", projectSlug: "proj-a" },
      expectedPath: revivableLeadPath(dir, "proj-a"),
    },
    {
      name: "supervisor",
      record: makeRecord({
        seatKind: "supervisor",
        agentId: "sup-1",
        projectSlug: "proj-a",
        title: "Supervisor (Factory)",
        labels: { seat: "supervisor", project: "proj-a" },
        handoverPath: "supervisor-handoff.md",
      }),
      target: { seatKind: "supervisor", projectSlug: "proj-a" },
      expectedPath: revivableSupervisorPath(dir, "proj-a"),
    },
    {
      name: "product-supervisor",
      record: makeRecord({
        seatKind: "product-supervisor",
        agentId: "psup-1",
        projectSlug: "proj-a",
        productSlug: "prod-x",
        title: "Supervisor (Factory)",
        labels: { seat: "supervisor", product: "prod-x", project: "proj-a" },
        persistence: null,
        wasRunningAtArchive: true,
        handoverPath: "supervisor-handoff.md",
      }),
      target: { seatKind: "product-supervisor", productSlug: "prod-x" },
      expectedPath: productRevivableSupervisorPath(dir, "prod-x"),
    },
    {
      name: "peer",
      record: makeRecord({
        seatKind: "peer",
        agentId: "peer-1",
        projectSlug: "proj-a",
        task: "T-01",
        title: "Peer · T-01",
        labels: { seat: "agent", project: "proj-a", task: "T-01" },
        wasRunningAtArchive: true,
        handoverPath: "peer-handoff-T-01.md",
      }),
      target: { seatKind: "peer", projectSlug: "proj-a", task: "T-01" },
      expectedPath: revivablePeerPath(dir, "proj-a", "T-01"),
    },
  ];

  for (const c of cases) {
    assert.equal(readRevivableSeat(dir, c.target), undefined, `${c.name}: initially absent`);
    assert.equal(clearRevivableSeat(dir, c.target), false, `${c.name}: clear on ENOENT returns false`);

    const written = c.record.seatKind === "peer"
      ? writeRevivablePeer(dir, c.record)
      : writeRevivableSeat(dir, c.record);
    assert.deepEqual(written, c.record);
    assert.equal(existsSync(c.expectedPath), true, `${c.name}: file exists at expected path`);

    const readBack = c.record.seatKind === "peer"
      ? readRevivablePeer(dir, "proj-a", "T-01")
      : readRevivableSeat(dir, c.target);
    assert.deepEqual(readBack, c.record, `${c.name}: round-trip matches`);

    assert.equal(
      c.record.seatKind === "peer"
        ? clearRevivablePeer(dir, "proj-a", "T-01")
        : clearRevivableSeat(dir, c.target),
      true,
      `${c.name}: clear existing returns true`,
    );
    assert.equal(existsSync(c.expectedPath), false, `${c.name}: file removed`);
    assert.equal(readRevivableSeat(dir, c.target), undefined, `${c.name}: read after clear is undefined`);
    assert.equal(clearRevivableSeat(dir, c.target), false, `${c.name}: second clear is idempotent false`);
  }

  // listRevivablePeerRecords sorts by task and skips non-peer / invalid / traversal filenames.
  writeRevivablePeer(dir, makeRecord({ seatKind: "peer", agentId: "p-b", projectSlug: "proj-a", task: "T-02" }));
  writeRevivablePeer(dir, makeRecord({ seatKind: "peer", agentId: "p-a", projectSlug: "proj-a", task: "T-01" }));
  writeFileSync(join(projectStateDir(dir, "proj-a"), "revivable-peer-bad..task.json"), "{}");
  writeFileSync(join(projectStateDir(dir, "proj-a"), "revivable-peer-T-03.json"), "{corrupt");
  const listed = listRevivablePeerRecords(dir, "proj-a");
  assert.deepEqual(listed.map((r) => r.task), ["T-01", "T-02"]);
});

test("atomic read/write/clear of lead-revive-guard.json and plugin-archive-markers.json", (t) => {
  const dir = makeTempDir("revivable-guard-");
  disposeDir(t, dir);

  // Guard lifecycle
  assert.equal(readLeadAutoReviveGuard(dir, "proj-a"), undefined);
  assert.equal(clearLeadAutoReviveGuard(dir, "proj-a"), false);
  const guard: LeadAutoReviveGuard = {
    version: 1,
    countSinceCompletedTurn: 1,
    lastAutoRevivedAt: "2026-12-16T08:01:00.000Z",
    lastRevivedAgentId: "lead-revived-1",
    lastCompletedTurnAt: null,
  };
  assert.deepEqual(writeLeadAutoReviveGuard(dir, "proj-a", guard), guard);
  assert.equal(existsSync(leadReviveGuardPath(dir, "proj-a")), true);
  assert.deepEqual(readLeadAutoReviveGuard(dir, "proj-a"), guard);
  assert.equal(clearLeadAutoReviveGuard(dir, "proj-a"), true);
  assert.equal(readLeadAutoReviveGuard(dir, "proj-a"), undefined);
  assert.equal(clearLeadAutoReviveGuard(dir, "proj-a"), false);

  // Plugin archive markers single-consume & clear semantics
  assert.equal(readPluginArchiveMarkers(dir).size, 0);
  assert.equal(markPluginArchiveMarker(dir, "   "), false);
  assert.equal(markPluginArchiveMarker(dir, "agent-a"), true);
  assert.equal(markPluginArchiveMarker(dir, "agent-b"), true);
  assert.equal(existsSync(pluginArchiveMarkersPath(dir)), true);
  assert.equal(hasPluginArchiveMarker(dir, "agent-a"), true);
  assert.equal(hasPluginArchiveMarker(dir, "agent-b"), true);

  // consumePluginArchiveMarker is single-consume
  assert.equal(consumePluginArchiveMarker(dir, "agent-a"), true);
  assert.equal(consumePluginArchiveMarker(dir, "agent-a"), false);
  assert.equal(hasPluginArchiveMarker(dir, "agent-a"), false);
  assert.equal(hasPluginArchiveMarker(dir, "agent-b"), true);

  // clearPluginArchiveMarker removes without affecting other markers
  assert.equal(clearPluginArchiveMarker(dir, "agent-b"), true);
  assert.equal(clearPluginArchiveMarker(dir, "agent-b"), false);
  assert.equal(consumePluginArchiveMarker(dir, "agent-b"), false);
  assert.equal(consumePluginArchiveMarker(dir, ""), false);
});

test("path traversal rejection on invalid task, project, and product IDs", (t) => {
  const dir = makeTempDir("revivable-traversal-");
  disposeDir(t, dir);

  const badIds = ["..", "../escape", "a/b", "a\\b", ".hidden", "foo..bar", "", "bad space", "a:b"];
  for (const bad of badIds) {
    assert.throws(() => revivableLeadPath(dir, bad), factoryErrorCode("invalid-revivable-id"), `lead bad projectSlug: ${bad}`);
    assert.throws(() => revivableSupervisorPath(dir, bad), factoryErrorCode("invalid-revivable-id"), `supervisor bad projectSlug: ${bad}`);
    assert.throws(() => productRevivableSupervisorPath(dir, bad), factoryErrorCode("invalid-revivable-id"), `product bad productSlug: ${bad}`);
    assert.throws(() => revivablePeerPath(dir, "proj-ok", bad), factoryErrorCode("invalid-revivable-id"), `peer bad task: ${bad}`);
    assert.throws(() => revivablePeerPath(dir, bad, "T-1"), factoryErrorCode("invalid-revivable-id"), `peer bad projectSlug: ${bad}`);
    assert.throws(() => leadReviveGuardPath(dir, bad), factoryErrorCode("invalid-revivable-id"), `guard bad projectSlug: ${bad}`);
    assert.throws(() => readRevivablePeer(dir, "proj-ok", bad), factoryErrorCode("invalid-revivable-id"));
    assert.throws(() => clearRevivablePeer(dir, "proj-ok", bad), factoryErrorCode("invalid-revivable-id"));
    assert.throws(() => listRevivablePeerRecords(dir, bad), factoryErrorCode("invalid-revivable-id"));
  }

  // writeRevivablePeer rejects non-peer seatKind & invalid records throw FactoryError
  assert.throws(
    () => writeRevivablePeer(dir, makeRecord({ seatKind: "lead" })),
    factoryErrorCode("invalid-revivable-record"),
  );
  assert.throws(
    () => writeRevivableSeat(dir, makeRecord({ agentId: "" })),
    factoryErrorCode("invalid-revivable-record"),
  );
  assert.throws(
    () => writeLeadAutoReviveGuard(dir, "proj-ok", { version: 1, countSinceCompletedTurn: -1, lastAutoRevivedAt: null, lastRevivedAgentId: null, lastCompletedTurnAt: null }),
    factoryErrorCode("invalid-revive-guard"),
  );
});

test("corrupt, wrong-version, or mismatched JSON degrades cleanly to undefined without throwing", (t) => {
  const dir = makeTempDir("revivable-corrupt-");
  disposeDir(t, dir);

  const leadPath = revivableLeadPath(dir, "proj-a");
  mkdirSync(dirname(leadPath), { recursive: true });
  for (const payload of [
    "{not valid json",
    "[]",
    JSON.stringify({ ...makeRecord(), version: 2 }),
    JSON.stringify({ ...makeRecord(), seatKind: "supervisor" }),
    JSON.stringify({ ...makeRecord(), projectSlug: "other-project" }),
    JSON.stringify({ ...makeRecord(), reason: "manual" }),
    JSON.stringify({ ...makeRecord(), persistence: { provider: "", sessionId: "s" } }),
  ]) {
    writeFileSync(leadPath, payload);
    assert.equal(readRevivableSeat(dir, { seatKind: "lead", projectSlug: "proj-a" }), undefined);
  }

  const guardPath = leadReviveGuardPath(dir, "proj-a");
  for (const payload of ["{broken", "null", JSON.stringify({ version: 2, countSinceCompletedTurn: 0 }), JSON.stringify({ version: 1, countSinceCompletedTurn: -5 })]) {
    writeFileSync(guardPath, payload);
    assert.equal(readLeadAutoReviveGuard(dir, "proj-a"), undefined);
  }

  const markersPath = pluginArchiveMarkersPath(dir);
  writeFileSync(markersPath, "{broken");
  assert.equal(readPluginArchiveMarkers(dir).size, 0);
  writeFileSync(markersPath, JSON.stringify({ not: "an-array" }));
  assert.equal(readPluginArchiveMarkers(dir).size, 0);
  // Valid marker write still succeeds cleanly after corrupt file.
  assert.equal(markPluginArchiveMarker(dir, "recovered-agent"), true);
  assert.deepEqual([...readPluginArchiveMarkers(dir)], ["recovered-agent"]);
  assert.equal(JSON.parse(readFileSync(markersPath, "utf8"))[0], "recovered-agent");
});

test("in-flight revive lock supports scoped keys, seat normalization, and deterministic release", () => {
  // String key locking
  const keyTok = beginInFlightRevive("custom-revive-key");
  assert.equal(isReviveInFlight("custom-revive-key"), true);
  assert.equal(isReviveInFlight(keyTok), true);
  assert.equal(isReviveInFlight("other-key"), false);
  assert.equal(endInFlightRevive("custom-revive-key"), true);
  assert.equal(isReviveInFlight("custom-revive-key"), false);
  assert.equal(endInFlightRevive("custom-revive-key"), false);

  // Scoped lock for Product Supervisor ("product-supervisor" normalizes to "supervisor")
  const supTok = beginInFlightRevive({
    stateDir: "/tmp/state-1",
    seat: "product-supervisor",
    productSlug: "prod-alpha",
    agentId: "sup-1",
    sessionId: "sess-sup-1",
  });
  assert.equal(isReviveInFlight({ stateDir: "/tmp/state-1", seat: "supervisor", productSlug: "prod-alpha" }), true);
  assert.equal(isReviveInFlight({ stateDir: "/tmp/state-1", seat: "supervisor", sessionId: "sess-sup-1" }), true);
  assert.equal(isReviveInFlight({ stateDir: "/tmp/state-1", seat: "supervisor", agentId: "sup-1" }), true);
  // Different stateDir or seat does not collide
  assert.equal(isReviveInFlight({ stateDir: "/tmp/state-2", seat: "supervisor", productSlug: "prod-alpha" }), false);
  assert.equal(isReviveInFlight({ stateDir: "/tmp/state-1", seat: "lead", productSlug: "prod-alpha" }), false);
  assert.equal(endInFlightRevive(supTok), true);
  assert.equal(isReviveInFlight({ stateDir: "/tmp/state-1", seat: "supervisor", productSlug: "prod-alpha" }), false);

  // Scoped lock for Peer ("agent" normalizes to "peer", isolated per task)
  const peerTok = beginInFlightRevive({
    stateDir: "/tmp/state-1",
    seat: "peer",
    projectSlug: "proj-x",
    task: "T-1",
    agentId: "peer-1",
  });
  assert.equal(isReviveInFlight({ stateDir: "/tmp/state-1", seat: "agent", projectSlug: "proj-x", task: "T-1" }), true);
  assert.equal(isReviveInFlight({ stateDir: "/tmp/state-1", seat: "agent", projectSlug: "proj-x", task: "T-2" }), false);
  assert.equal(endInFlightRevive(peerTok), true);
  assert.equal(isReviveInFlight({ stateDir: "/tmp/state-1", seat: "agent", projectSlug: "proj-x", task: "T-1" }), false);
});
