import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import type { MeterWritten } from "../plugin/server/core/events.ts";
import { resolveProject, writeProjectRegistration } from "../plugin/server/core/project.ts";
import type { NormalizedUsage } from "../plugin/server/core/usage-extractor.ts";
import {
  applyReviveBaselineDelta,
  captureUsageBaseline,
  foldProjectUsageSummary,
  readProjectUsage,
  usageFilePath,
  type ProjectUsageFile,
  type SessionUsageBaseline,
} from "../src/usage-status.ts";
import { createUsageRuntime, type UsageAgentSnapshotLike, type UsageDaemonApi } from "../plugin/server/usage-rollup.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

function piAssistant(
  input: number,
  cacheRead: number,
  cacheWrite: number,
  output: number,
  reasoning = 0,
  cost = 0,
): unknown {
  return {
    type: "message",
    message: {
      role: "assistant",
      provider: "zai",
      model: "glm-5.3",
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite,
        reasoning,
        ...(cost > 0 ? { cost: { total: cost } } : {}),
      },
    },
  };
}

function writeJsonl(path: string, lines: unknown[]): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
}

function appendJsonl(path: string, line: unknown): void {
  writeFileSync(path, `${JSON.stringify(line)}\n`, { flag: "a" });
}

test("captureUsageBaseline and applyReviveBaselineDelta math, cost rounding, and negative clamping", () => {
  const rawAtRevive: NormalizedUsage = {
    harness: "pi",
    provider: "zai",
    model: "glm-5.3",
    turns: 4,
    inputUncachedTokens: 1_200,
    cacheReadTokens: 8_000,
    cacheWriteTokens: 500,
    outputTokens: 600,
    reasoningTokens: 150,
    totalTokens: 999_999, // intentionally mismatched to verify recomputation
    totalCostUsd: 0.123456,
    latestContextWindowTokens: 3_000,
    nativeSessionRef: "/tmp/s.jsonl",
  };

  const baseline = captureUsageBaseline(rawAtRevive, "2026-12-16T08:00:00.000Z");
  assert.deepEqual(baseline, {
    inputUncachedTokens: 1_200,
    cacheReadTokens: 8_000,
    cacheWriteTokens: 500,
    outputTokens: 600,
    reasoningTokens: 150,
    totalTokens: 10_300,
    turns: 4,
    totalCostUsd: 0.123456,
    capturedAt: "2026-12-16T08:00:00.000Z",
  });

  // Post-revive growth with floating-point cost precision (0.3000001 - 0.123456 = 0.1765441 -> 0.176544)
  const postRaw: NormalizedUsage = {
    ...rawAtRevive,
    turns: 7,
    inputUncachedTokens: 1_550,
    cacheReadTokens: 12_500,
    cacheWriteTokens: 700,
    outputTokens: 920,
    reasoningTokens: 210,
    totalTokens: 15_670,
    totalCostUsd: 0.3000004,
  };
  const delta = applyReviveBaselineDelta(postRaw, baseline);
  assert.equal(delta.turns, 3);
  assert.equal(delta.inputUncachedTokens, 350);
  assert.equal(delta.cacheReadTokens, 4_500);
  assert.equal(delta.cacheWriteTokens, 200);
  assert.equal(delta.outputTokens, 320);
  assert.equal(delta.reasoningTokens, 60);
  assert.equal(delta.totalTokens, 350 + 4_500 + 200 + 320);
  assert.equal(delta.totalCostUsd, 0.176544);

  // Negative deltas clamp cleanly to 0 (e.g., if a store was truncated or smaller than baseline)
  const smallerRaw: NormalizedUsage = {
    ...rawAtRevive,
    turns: 2,
    inputUncachedTokens: 100,
    cacheReadTokens: 200,
    cacheWriteTokens: 10,
    outputTokens: 50,
    reasoningTokens: 10,
    totalTokens: 360,
    totalCostUsd: 0.05,
  };
  const clamped = applyReviveBaselineDelta(smallerRaw, baseline);
  assert.equal(clamped.turns, 0);
  assert.equal(clamped.inputUncachedTokens, 0);
  assert.equal(clamped.cacheReadTokens, 0);
  assert.equal(clamped.cacheWriteTokens, 0);
  assert.equal(clamped.outputTokens, 0);
  assert.equal(clamped.reasoningTokens, 0);
  assert.equal(clamped.totalTokens, 0);
  assert.equal(clamped.totalCostUsd, 0);

  // Undefined / null cost preservation
  const noCostBase: SessionUsageBaseline = captureUsageBaseline(
    { ...rawAtRevive, totalCostUsd: undefined },
    "2026-12-16T08:00:00.000Z",
  );
  assert.equal(noCostBase.totalCostUsd, null);
  const deltaWithNewCost = applyReviveBaselineDelta({ ...postRaw, totalCostUsd: 0.42 }, noCostBase);
  assert.equal(deltaWithNewCost.totalCostUsd, 0.42);
  const deltaWithoutCost = applyReviveBaselineDelta({ ...postRaw, totalCostUsd: undefined }, baseline);
  assert.equal("totalCostUsd" in deltaWithoutCost, false);
});

test("single-hop (a1 -> a2) and multi-hop (a1 -> a2 -> a3) revives on one sessionId record strictly post-revive deltas with zero double-counting", async (t) => {
  const dir = makeTempDir("revived-lineage-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const stateDir = join(dir, "state");
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "init\n");
  gitCommitAll(root);
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);
  const slug = resolved.slug;

  const factory = createFactory({ stateDir });
  writeProjectRegistration(stateDir, slug, { root });
  factory.setContract({ task: "T-01", workspace: root, gate: "true", artifact: "README.md" });
  factory.requestSpawn({ task: "T-01", provider: "pi/zai/glm-5.3", arity: 1, worktree: root });

  const sessionId = "shared-pi-session-123";
  const sessionPath = join(userHome, ".pi", "agent", "sessions", "-repo-", `2026-12-16_${sessionId}.jsonl`);
  // a1 runs 2 turns: total input=1500, cacheRead=4000, cacheWrite=300, output=400, reasoning=80, cost=0.15
  writeJsonl(sessionPath, [
    piAssistant(1_000, 2_000, 200, 250, 50, 0.1),
    piAssistant(500, 2_000, 100, 150, 30, 0.05),
  ]);

  const agents: UsageAgentSnapshotLike[] = [
    {
      id: "a1",
      provider: "pi/zai/glm-5.3",
      model: "glm-5.3",
      cwd: root,
      labels: { seat: "agent", project: slug, task: "T-01" },
      persistence: { provider: "pi", sessionId },
      lastUsage: null,
    },
  ];
  const daemon: UsageDaemonApi = {
    agents: {
      list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
    },
  };
  const usage = createUsageRuntime({ factory, stateDir, userHome, daemon: () => daemon });
  t.after(() => usage.stop());

  // Outside archive boundary for a1: flush + meter
  await usage.meterTaskBoundary({ task: "T-01", agentId: "a1", slug });
  let file = readProjectUsage(stateDir, slug)!;
  assert.equal(file.sessions["a1"]?.totalTokens, 6_200);
  assert.equal(file.sessions["a1"]?.turns, 2);
  assert.equal(Math.round((file.sessions["a1"]?.totalCostUsd ?? 0) * 1e6) / 1e6, 0.15);

  // Hop 1: a1 -> a2 sharing sessionId
  const hop1 = await usage.registerRevivedSession({
    slug,
    seat: "agent",
    task: "T-01",
    priorAgentId: "a1",
    revivedAgentId: "a2",
    sessionId,
    cwd: root,
    provider: "pi/zai/glm-5.3",
    model: "glm-5.3",
    agentSnapshot: {
      id: "a2",
      provider: "pi/zai/glm-5.3",
      model: "glm-5.3",
      cwd: root,
      labels: { seat: "agent", project: slug, task: "T-01" },
      persistence: { provider: "pi", sessionId },
      lastUsage: null,
    },
  });
  assert.ok(hop1);
  assert.equal(hop1!.rawBaseline.totalTokens, 6_200);

  file = readProjectUsage(stateDir, slug)!;
  assert.equal(file.sessions["a2"]?.totalTokens, 0, "revived session starts at 0 post-revive tokens");
  assert.equal(file.sessions["a2"]?.revivedFromAgentId, "a1");
  assert.deepEqual(file.sessions["a2"]?.lineagePriorAgentIds, ["a1"]);

  // Add a2 to daemon census and run 1 turn via recordTurnEnd (flushed via stop())
  const a2Snapshot: UsageAgentSnapshotLike = {
    id: "a2",
    provider: "pi/zai/glm-5.3",
    model: "glm-5.3",
    cwd: root,
    labels: { seat: "agent", project: slug, task: "T-01" },
    persistence: { provider: "pi", sessionId },
    lastUsage: null,
  };
  agents.push(a2Snapshot);
  appendJsonl(sessionPath, piAssistant(400, 1_000, 50, 120, 20, 0.08));
  await usage.recordTurnEnd("a2");
  usage.stop(); // flushes pending debounced write immediately

  file = readProjectUsage(stateDir, slug)!;
  assert.equal(file.sessions["a2"]?.turns, 1);
  assert.equal(file.sessions["a2"]?.inputUncachedTokens, 400);
  assert.equal(file.sessions["a2"]?.cacheReadTokens, 1_000);
  assert.equal(file.sessions["a2"]?.cacheWriteTokens, 50);
  assert.equal(file.sessions["a2"]?.outputTokens, 120);
  assert.equal(file.sessions["a2"]?.reasoningTokens, 20);
  assert.equal(file.sessions["a2"]?.totalTokens, 1_570);
  assert.equal(file.sessions["a2"]?.totalCostUsd, 0.08);

  // Meter boundary on a2 emits ONLY a2's delta
  await usage.meterTaskBoundary({ task: "T-01", agentId: "a2", slug });

  // Hop 2: a2 -> a3 sharing the same sessionId
  const hop2 = await usage.registerRevivedSession({
    slug,
    seat: "agent",
    task: "T-01",
    priorAgentId: "a2",
    revivedAgentId: "a3",
    sessionId,
    cwd: root,
    provider: "pi/zai/glm-5.3",
    model: "glm-5.3",
    agentSnapshot: {
      id: "a3",
      provider: "pi/zai/glm-5.3",
      model: "glm-5.3",
      cwd: root,
      labels: { seat: "agent", project: slug, task: "T-01" },
      persistence: { provider: "pi", sessionId },
      lastUsage: null,
    },
  });
  assert.ok(hop2);
  assert.equal(hop2!.rawBaseline.totalTokens, 6_200 + 1_570, "rawBaseline captures cumulative a1+a2");

  const a3Snapshot: UsageAgentSnapshotLike = {
    id: "a3",
    provider: "pi/zai/glm-5.3",
    model: "glm-5.3",
    cwd: root,
    labels: { seat: "agent", project: slug, task: "T-01" },
    persistence: { provider: "pi", sessionId },
    lastUsage: null,
  };
  agents.push(a3Snapshot);

  // a3 runs 1 turn
  appendJsonl(sessionPath, piAssistant(250, 500, 25, 75, 10, 0.04));
  await usage.flushAgent(a3Snapshot, { slug, task: "T-01" });
  await usage.meterTaskBoundary({ task: "T-01", agentId: "a3", slug });

  file = readProjectUsage(stateDir, slug)!;
  assert.equal(file.reviveLineage?.length, 2);
  assert.equal(file.sessions["a3"]?.revivedFromAgentId, "a2");
  assert.deepEqual(file.sessions["a3"]?.lineagePriorAgentIds, ["a1", "a2"]);
  assert.equal(file.sessions["a3"]?.turns, 1);
  assert.equal(file.sessions["a3"]?.inputUncachedTokens, 250);
  assert.equal(file.sessions["a3"]?.cacheReadTokens, 500);
  assert.equal(file.sessions["a3"]?.cacheWriteTokens, 25);
  assert.equal(file.sessions["a3"]?.outputTokens, 75);
  assert.equal(file.sessions["a3"]?.reasoningTokens, 10);
  assert.equal(file.sessions["a3"]?.totalTokens, 850);
  assert.equal(file.sessions["a3"]?.totalCostUsd, 0.04);

  // Project summary sum across a1 + a2 + a3 equals exact raw session total with zero double-counting
  const summary = foldProjectUsageSummary(file)!;
  assert.equal(summary.totals.turns, 4);
  assert.equal(summary.totals.inputUncachedTokens, 1_500 + 400 + 250);
  assert.equal(summary.totals.cacheReadTokens, 4_000 + 1_000 + 500);
  assert.equal(summary.totals.cacheWriteTokens, 300 + 50 + 25);
  assert.equal(summary.totals.outputTokens, 400 + 120 + 75);
  assert.equal(summary.totals.reasoningTokens, 80 + 20 + 10);
  assert.equal(summary.totals.totalTokens, 6_200 + 1_570 + 850);
  assert.equal(summary.totals.totalCostUsd, 0.27);

  // Tier-1 meter_written lines match each hop's exact delta
  const meters = factory.ledger.eventsFor("T-01").filter((e): e is MeterWritten => e.event === "meter_written");
  assert.deepEqual(
    meters.map((m) => ({ agent: m.agent, usage: m.usage })),
    [
      { agent: "a1", usage: { inputTokens: 1_500, cachedInputTokens: 4_300, outputTokens: 400, totalCostUsd: 0.15 } },
      { agent: "a2", usage: { inputTokens: 400, cachedInputTokens: 1_050, outputTokens: 120, totalCostUsd: 0.08 } },
      { agent: "a3", usage: { inputTokens: 250, cachedInputTokens: 525, outputTokens: 75, totalCostUsd: 0.04 } },
    ],
  );
});

test("same-id revive (a1 -> a1) preserves cumulative cursor without self-subtraction", async (t) => {
  const dir = makeTempDir("revived-same-id-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const stateDir = join(dir, "state");
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "init\n");
  gitCommitAll(root);
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);
  const slug = resolved.slug;
  const factory = createFactory({ stateDir });
  writeProjectRegistration(stateDir, slug, { root, lead: "lead-1" });

  const sessionId = "same-id-sess";
  const sessionPath = join(userHome, ".pi", "agent", "sessions", "-repo-", `2026-12-16_${sessionId}.jsonl`);
  writeJsonl(sessionPath, [piAssistant(1_000, 2_000, 0, 300, 0, 0.1)]);

  const leadSnapshot: UsageAgentSnapshotLike = {
    id: "lead-1",
    provider: "pi/zai/glm-5.3",
    model: "glm-5.3",
    cwd: root,
    labels: { seat: "lead", project: slug },
    persistence: { provider: "pi", sessionId },
    lastUsage: null,
  };
  const usage = createUsageRuntime({ factory, stateDir, userHome, daemon: () => undefined });
  t.after(() => usage.stop());

  await usage.flushAgent(leadSnapshot, { slug });
  let file = readProjectUsage(stateDir, slug)!;
  assert.equal(file.sessions["lead-1"]?.totalTokens, 3_300);

  const rec = await usage.registerRevivedSession({
    slug,
    seat: "lead",
    priorAgentId: "lead-1",
    revivedAgentId: "lead-1",
    sessionId,
    cwd: root,
    provider: "pi/zai/glm-5.3",
    model: "glm-5.3",
    agentSnapshot: leadSnapshot,
  });
  assert.ok(rec);
  assert.equal(rec!.priorAgentId, "lead-1");
  assert.equal(rec!.revivedAgentId, "lead-1");

  // Subsequent turn accumulates cleanly on lead-1 without subtracting its own pre-revive baseline
  appendJsonl(sessionPath, piAssistant(500, 1_000, 0, 200, 0, 0.05));
  await usage.flushAgent(leadSnapshot, { slug });

  file = readProjectUsage(stateDir, slug)!;
  assert.equal(file.reviveLineage?.length, 1);
  assert.equal(file.sessions["lead-1"]?.rawBaseline, undefined);
  assert.equal(file.sessions["lead-1"]?.turns, 2);
  assert.equal(file.sessions["lead-1"]?.totalTokens, 5_000);
  assert.equal(Math.round((file.sessions["lead-1"]?.totalCostUsd ?? 0) * 1e6) / 1e6, 0.15);
});

test("backfillProject preserves reviveLineage & rawBaseline without double-counting, and pruneForReset cleans up task peers while keeping standing-seat lineage", async (t) => {
  const dir = makeTempDir("revived-backfill-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(dir, "state");
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "init\n");
  gitCommitAll(root);
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);
  const slug = resolved.slug;
  const factory = createFactory({ stateDir });
  writeProjectRegistration(stateDir, slug, { root, lead: "lead-2", supervisor: "sup-1" });
  factory.setContract({ task: "T-09", workspace: root, gate: "true", artifact: "README.md" });

  const leadSessionId = "lead-shared-sess";
  const leadSessionPath = join(userHome, ".pi", "agent", "sessions", "-repo-", `2026-12-16_${leadSessionId}.jsonl`);
  writeJsonl(leadSessionPath, [
    piAssistant(1_000, 0, 0, 200, 0, 0.1), // lead-1
    piAssistant(300, 0, 0, 100, 0, 0.05), // lead-2 post-revive
  ]);

  const peerSessionId = "peer-shared-sess";
  const peerSessionPath = join(userHome, ".pi", "agent", "sessions", "-repo-", `2026-12-16_${peerSessionId}.jsonl`);
  writeJsonl(peerSessionPath, [
    piAssistant(800, 0, 0, 100, 0, 0.08), // peer-1
    piAssistant(200, 0, 0, 50, 0, 0.02),  // peer-2 post-revive
  ]);

  // Pre-seed usage.json BEFORE backfill (no backfilledAt yet), containing lineage for lead-1 -> lead-2 and peer-1 -> peer-2
  const now = "2026-12-16T08:05:00.000Z";
  const initialFile: ProjectUsageFile = {
    version: 1,
    projectSlug: slug,
    updatedAt: now,
    sessions: {
      "lead-1": {
        agentId: "lead-1",
        projectSlug: slug,
        seat: "lead",
        harness: "pi",
        provider: "zai",
        model: "glm-5.3",
        turns: 1,
        inputUncachedTokens: 1_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 200,
        reasoningTokens: 0,
        totalTokens: 1_200,
        totalCostUsd: 0.1,
        sessionId: leadSessionId,
        updatedAt: now,
      },
    },
    reviveLineage: [
      {
        priorAgentId: "lead-1",
        revivedAgentId: "lead-2",
        sessionId: leadSessionId,
        recordedAt: now,
        rawBaseline: {
          inputUncachedTokens: 1_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 200,
          reasoningTokens: 0,
          totalTokens: 1_200,
          turns: 1,
          totalCostUsd: 0.1,
          capturedAt: now,
        },
      },
      {
        priorAgentId: "peer-1",
        revivedAgentId: "peer-2",
        sessionId: peerSessionId,
        recordedAt: now,
        rawBaseline: {
          inputUncachedTokens: 800,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 100,
          reasoningTokens: 0,
          totalTokens: 900,
          turns: 1,
          totalCostUsd: 0.08,
          capturedAt: now,
        },
      },
    ],
  };
  mkdirSync(join(usageFilePath(stateDir, slug), ".."), { recursive: true });
  writeFileSync(usageFilePath(stateDir, slug), JSON.stringify(initialFile, null, 2));

  // Persist agent snapshots in <paseoHome>/agents/
  const agentsDir = join(paseoHome, "agents", "-repo-");
  mkdirSync(agentsDir, { recursive: true });
  const persistAgent = (id: string, agent: Record<string, unknown>) => {
    writeFileSync(join(agentsDir, `${id}.json`), JSON.stringify({ id, ...agent }, null, 2));
  };
  persistAgent("lead-1", { provider: "pi/zai/glm-5.3", labels: { seat: "lead", project: slug }, cwd: root, persistence: { sessionId: leadSessionId } });
  persistAgent("lead-2", { provider: "pi/zai/glm-5.3", labels: { seat: "lead", project: slug }, cwd: root, persistence: { sessionId: leadSessionId } });
  persistAgent("peer-1", { provider: "pi/zai/glm-5.3", labels: { seat: "agent", project: slug, task: "T-09" }, cwd: root, persistence: { sessionId: peerSessionId } });
  persistAgent("peer-2", { provider: "pi/zai/glm-5.3", labels: { seat: "agent", project: slug, task: "T-09" }, cwd: root, persistence: { sessionId: peerSessionId } });

  const usage = createUsageRuntime({ factory, stateDir, userHome, paseoHome, daemon: () => undefined });
  t.after(() => usage.stop());

  const backfilled = await usage.loadOrBackfillProjectUsage(slug);
  assert.ok(backfilled);
  assert.ok(backfilled!.backfilledAt);
  assert.equal(backfilled!.reviveLineage?.length, 2, "reviveLineage preserved across backfillProject");

  // Outgoing ancestors (lead-1, peer-1) are capped at their outgoing hop baseline, while revived
  // descendants (lead-2, peer-2) strictly hold post-revive deltas — zero double-counting!
  const lead1 = backfilled!.sessions["lead-1"]!;
  assert.ok(lead1);
  assert.equal(lead1.turns, 1);
  assert.equal(lead1.totalTokens, 1_200, "lead-1 capped at outgoing baseline 1200");
  assert.equal(lead1.totalCostUsd, 0.1);

  const lead2 = backfilled!.sessions["lead-2"]!;
  assert.ok(lead2);
  assert.equal(lead2.revivedFromAgentId, "lead-1");
  assert.deepEqual(lead2.lineagePriorAgentIds, ["lead-1"]);
  assert.equal(lead2.rawBaseline?.totalTokens, 1_200);
  assert.equal(lead2.turns, 1);
  assert.equal(lead2.totalTokens, 400, "lead-2 gets strictly post-revive 300+100 delta");
  assert.equal(lead2.totalCostUsd, 0.05);

  const peer1 = backfilled!.sessions["peer-1"]!;
  assert.ok(peer1);
  assert.equal(peer1.turns, 1);
  assert.equal(peer1.totalTokens, 900, "peer-1 capped at outgoing baseline 900");
  assert.equal(peer1.totalCostUsd, 0.08);

  const peer2 = backfilled!.sessions["peer-2"]!;
  assert.ok(peer2);
  assert.equal(peer2.revivedFromAgentId, "peer-1");
  assert.deepEqual(peer2.lineagePriorAgentIds, ["peer-1"]);
  assert.equal(peer2.rawBaseline?.totalTokens, 900);
  assert.equal(peer2.turns, 1);
  assert.equal(peer2.totalTokens, 250, "peer-2 gets strictly post-revive 200+50 delta");
  assert.equal(peer2.totalCostUsd, 0.02);

  const summary = foldProjectUsageSummary(backfilled)!;
  assert.equal(summary.totals.turns, 4);
  assert.equal(summary.totals.totalTokens, 1_200 + 400 + 900 + 250, "fold totals match exact native totals (2,750) with zero double-counting");
  assert.equal(summary.totals.totalCostUsd, 0.25);

  // pruneForReset keeping only standing seat lead-2 drops peer sessions and peer lineage, keeping lead-2 & its lineage
  usage.pruneForReset(slug, ["lead-2", "sup-1"]);
  const pruned = readProjectUsage(stateDir, slug)!;
  assert.deepEqual(Object.keys(pruned.sessions), ["lead-2"]);
  assert.equal(pruned.reviveLineage?.length, 1);
  assert.equal(pruned.reviveLineage?.[0]?.revivedAgentId, "lead-2");
});

test("3-hop (a1 -> a2 -> a3) loadOrBackfillProjectUsage caps intermediate hops and sums strictly to cumulative native store total", async (t) => {
  const dir = makeTempDir("revived-backfill-3hop-");
  disposeDir(t, dir);
  const userHome = join(dir, "user-home");
  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(dir, "state");
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "init\n");
  gitCommitAll(root);
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);
  const slug = resolved.slug;
  const factory = createFactory({ stateDir });
  writeProjectRegistration(stateDir, slug, { root, lead: "a3" });

  const sessionId = "three-hop-shared-sess";
  const sessionPath = join(userHome, ".pi", "agent", "sessions", "-repo-", `2026-12-16_${sessionId}.jsonl`);
  // a1 = 1200 (1000+200), a2 = 500 (400+100), a3 = 300 (250+50) => cumulative native store = 2000
  writeJsonl(sessionPath, [
    piAssistant(1_000, 0, 0, 200, 0, 0.12),
    piAssistant(400, 0, 0, 100, 0, 0.05),
    piAssistant(250, 0, 0, 50, 0, 0.03),
  ]);

  const t1 = "2026-12-16T08:01:00.000Z";
  const t2 = "2026-12-16T08:02:00.000Z";
  const initialFile: ProjectUsageFile = {
    version: 1,
    projectSlug: slug,
    updatedAt: t2,
    sessions: {},
    reviveLineage: [
      {
        priorAgentId: "a1",
        revivedAgentId: "a2",
        sessionId,
        recordedAt: t1,
        rawBaseline: {
          inputUncachedTokens: 1_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 200,
          reasoningTokens: 0,
          totalTokens: 1_200,
          turns: 1,
          totalCostUsd: 0.12,
          capturedAt: t1,
        },
      },
      {
        priorAgentId: "a2",
        revivedAgentId: "a3",
        sessionId,
        recordedAt: t2,
        rawBaseline: {
          inputUncachedTokens: 1_400,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 300,
          reasoningTokens: 0,
          totalTokens: 1_700,
          turns: 2,
          totalCostUsd: 0.17,
          capturedAt: t2,
        },
      },
    ],
  };
  mkdirSync(join(usageFilePath(stateDir, slug), ".."), { recursive: true });
  writeFileSync(usageFilePath(stateDir, slug), JSON.stringify(initialFile, null, 2));

  const agentsDir = join(paseoHome, "agents", "-repo-");
  mkdirSync(agentsDir, { recursive: true });
  for (const id of ["a1", "a2", "a3"]) {
    writeFileSync(
      join(agentsDir, `${id}.json`),
      JSON.stringify({ id, provider: "pi/zai/glm-5.3", labels: { seat: "lead", project: slug }, cwd: root, persistence: { sessionId } }, null, 2),
    );
  }

  const usage = createUsageRuntime({ factory, stateDir, userHome, paseoHome, daemon: () => undefined });
  t.after(() => usage.stop());

  const backfilled = await usage.loadOrBackfillProjectUsage(slug);
  assert.ok(backfilled);
  assert.equal(backfilled!.sessions["a1"]?.totalTokens, 1_200);
  assert.equal(backfilled!.sessions["a2"]?.totalTokens, 500);
  assert.equal(backfilled!.sessions["a3"]?.totalTokens, 300);
  assert.deepEqual(backfilled!.sessions["a3"]?.lineagePriorAgentIds, ["a1", "a2"]);
  const summary = foldProjectUsageSummary(backfilled)!;
  assert.equal(summary.totals.totalTokens, 2_000);
  assert.equal(summary.totals.turns, 3);
  assert.equal(summary.totals.totalCostUsd, 0.2);
});
