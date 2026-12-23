import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importCurrentCodexAccount } from "../plugin/server/core/account-pool.ts";
import { applyLaneProfile, saveLaneProfile } from "../plugin/server/core/lane-profiles.ts";
import {
  defaultQuotaFallbackConfig,
  evaluateStepHealth,
  isQuotaOrRateLimitError,
  readProjectQuotaFallback,
  recordQuotaCooldown,
  saveProjectQuotaFallback,
  selectQuotaFallbackStep,
} from "../plugin/server/core/quota-routing.ts";
import type { ProjectQuotaFallbackConfig, QuotaStepSnapshot } from "../plugin/server/core/quota-routing.ts";
import { createQuotaReader } from "../plugin/server/quota-reader.ts";
import { createQuotaTurnMonitor } from "../plugin/server/quota-turn-hook.ts";
import { CorrelationRegistry } from "../plugin/server/core/correlations.ts";
import type { HandoffRequest } from "../plugin/shared/handoff.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

const NOW = Date.parse("2026-12-23T16:00:00.000Z");

function twoAccountConfig(mode: "sticky" | "priority" = "sticky"): ProjectQuotaFallbackConfig {
  return {
    version: 1,
    mode,
    returnMinPct: 25,
    policy: {
      applyOnSpawnAndHandoff: true,
      proactiveHandoff: true,
      reactiveFallbackOn429: true,
    },
    roles: {
      worker: {
        chain: [
          { id: "codex-anh", lane: "codex/gpt-5.3-codex", account: "anh", guard: { fiveHourMinPct: 10, weeklyMinPct: 10 } },
          { id: "codex-tuan1", lane: "codex/gpt-5.3-codex", account: "tuan1", guard: { fiveHourMinPct: 10, weeklyMinPct: 10 } },
        ],
      },
      lead: { chain: [] },
      supervisor: { chain: [] },
    },
  };
}

test("real-world 2-account Codex scenario: anh (5h=8%, wk=84%) rotates to tuan1 (5h=100%, wk=37%), then returns when anh resets", () => {
  const cfgPriority = twoAccountConfig("priority");
  const snapLow: Record<string, QuotaStepSnapshot> = {
    "codex-anh": { stepId: "codex-anh", status: "low", fiveHourRemainingPct: 8, weeklyRemainingPct: 84, fiveHourResetsAt: "2026-12-23T17:13:00.000Z", reason: "5h 8% < 10%" },
    "codex-tuan1": { stepId: "codex-tuan1", status: "ok", fiveHourRemainingPct: 100, weeklyRemainingPct: 37, fiveHourResetsAt: "2026-12-23T20:59:00.000Z" },
  };
  const first = selectQuotaFallbackStep({ config: cfgPriority, role: "worker", activeStepId: "codex-anh", snapshotsByStepId: snapLow, nowMs: NOW });
  assert.equal(first.selected?.id, "codex-tuan1");
  assert.equal(first.allExhausted, false);

  // Hysteresis: anh barely recovers to 18% (< returnMinPct 25%) → stays on tuan1
  const snapBarely: Record<string, QuotaStepSnapshot> = {
    "codex-anh": { stepId: "codex-anh", status: "ok", fiveHourRemainingPct: 18, weeklyRemainingPct: 84 },
    "codex-tuan1": { stepId: "codex-tuan1", status: "ok", fiveHourRemainingPct: 90, weeklyRemainingPct: 35 },
  };
  const hold = selectQuotaFallbackStep({ config: cfgPriority, role: "worker", activeStepId: "codex-tuan1", snapshotsByStepId: snapBarely, nowMs: NOW });
  assert.equal(hold.selected?.id, "codex-tuan1");

  // After 1h 13m anh resets to 5h=100% (>= returnMinPct 25%) → priority pulls back to anh
  const snapReset: Record<string, QuotaStepSnapshot> = {
    "codex-anh": { stepId: "codex-anh", status: "ok", fiveHourRemainingPct: 100, weeklyRemainingPct: 84 },
    "codex-tuan1": { stepId: "codex-tuan1", status: "ok", fiveHourRemainingPct: 70, weeklyRemainingPct: 28 },
  };
  const back = selectQuotaFallbackStep({ config: cfgPriority, role: "worker", activeStepId: "codex-tuan1", snapshotsByStepId: snapReset, nowMs: NOW });
  assert.equal(back.selected?.id, "codex-anh");
});

test("cross-provider sticky rotation: Codex < 10% -> Antigravity < 20% -> back to Codex", () => {
  const cfg: ProjectQuotaFallbackConfig = {
    version: 1,
    mode: "sticky",
    returnMinPct: 25,
    policy: { applyOnSpawnAndHandoff: true, proactiveHandoff: true, reactiveFallbackOn429: true },
    roles: {
      worker: {
        chain: [
          { id: "codex-main", lane: "codex/gpt-5.3-codex", guard: { fiveHourMinPct: 10, weeklyMinPct: 10 } },
          { id: "agy-claude", lane: "antigravity/claude-opus-5-5", guard: { bucketMinPct: 20 } },
        ],
      },
      lead: { chain: [] },
      supervisor: { chain: [] },
    },
  };

  // Codex drops to 7% -> move to Antigravity
  const step1 = selectQuotaFallbackStep({
    config: cfg,
    role: "worker",
    activeStepId: "codex-main",
    snapshotsByStepId: {
      "codex-main": { stepId: "codex-main", status: "low", fiveHourRemainingPct: 7, weeklyRemainingPct: 70 },
      "agy-claude": { stepId: "agy-claude", status: "ok", bucketRemainingPct: 90 },
    },
    nowMs: NOW,
  });
  assert.equal(step1.selected?.id, "agy-claude");

  // Sticky holds on Antigravity even after Codex recovers, while AGY is still >= 20%
  const step2 = selectQuotaFallbackStep({
    config: cfg,
    role: "worker",
    activeStepId: "agy-claude",
    snapshotsByStepId: {
      "codex-main": { stepId: "codex-main", status: "ok", fiveHourRemainingPct: 100, weeklyRemainingPct: 70 },
      "agy-claude": { stepId: "agy-claude", status: "ok", bucketRemainingPct: 45 },
    },
    nowMs: NOW,
  });
  assert.equal(step2.selected?.id, "agy-claude");

  // Antigravity drops to 15% (< 20%) -> wraps back to Codex
  const step3 = selectQuotaFallbackStep({
    config: cfg,
    role: "worker",
    activeStepId: "agy-claude",
    snapshotsByStepId: {
      "codex-main": { stepId: "codex-main", status: "ok", fiveHourRemainingPct: 100, weeklyRemainingPct: 70 },
      "agy-claude": { stepId: "agy-claude", status: "low", bucketRemainingPct: 15 },
    },
    nowMs: NOW,
  });
  assert.equal(step3.selected?.id, "codex-main");
});

test("all exhausted returns allExhausted=true and earliestResetAt", () => {
  const cfg = twoAccountConfig("sticky");
  const res = selectQuotaFallbackStep({
    config: cfg,
    role: "worker",
    activeStepId: "codex-anh",
    snapshotsByStepId: {
      "codex-anh": { stepId: "codex-anh", status: "low", fiveHourRemainingPct: 3, fiveHourResetsAt: "2026-12-23T17:13:00.000Z" },
      "codex-tuan1": { stepId: "codex-tuan1", status: "cooldown", cooldownUntil: "2026-12-23T16:20:00.000Z" },
    },
    nowMs: NOW,
  });
  assert.equal(res.allExhausted, true);
  assert.equal(res.earliestResetAt, "2026-12-23T16:20:00.000Z");
});

test("evaluateStepHealth handles cooldowns, unknown quota as eligible, and always-available fallback", () => {
  const step = { id: "codex-anh", lane: "codex/gpt-5.3-codex", account: "anh", guard: { fiveHourMinPct: 10 } };
  const cooldowns = { "codex:anh:all": { until: new Date(NOW + 60_000).toISOString(), reason: "429", recordedAt: new Date(NOW).toISOString() } };
  assert.equal(evaluateStepHealth(step, { status: "available", fiveHourRemainingPct: 90 }, cooldowns, NOW).snapshot.status, "cooldown");
  assert.equal(evaluateStepHealth(step, { status: "not_fetched" }, {}, NOW).eligible, true);
  assert.equal(evaluateStepHealth({ id: "glm", lane: "pi/zcode/glm-5.3" }, { status: "unsupported" }, {}, NOW).snapshot.status, "always");
});

test("isQuotaOrRateLimitError recognizes rate-limit errors without false positives", () => {
  assert.equal(isQuotaOrRateLimitError("HTTP 429 Too Many Requests"), true);
  assert.equal(isQuotaOrRateLimitError("Usage limit reached, try again in 15m"), true);
  assert.equal(isQuotaOrRateLimitError("unexpected error", "rate_limit_exceeded"), true);
  assert.equal(isQuotaOrRateLimitError("SyntaxError: Unexpected token"), false);
  assert.equal(isQuotaOrRateLimitError("ENOENT: no such file"), false);
});

test("LaneProfile Copy-on-Apply captures and restores Project quotaFallback", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const cfg = twoAccountConfig("sticky");
  saveProjectQuotaFallback(stateDir, "proj-a", cfg);
  assert.deepEqual(readProjectQuotaFallback(stateDir, "proj-a"), cfg);

  const lanes = {
    supervisor: "codex/gpt-5.3-codex",
    lead: "codex/gpt-5.3-codex",
    worker: "codex/gpt-5.3-codex",
    watch: "pi/zcode/glm-5.3",
    freshEyes: "eye.json",
  };
  const saved = saveLaneProfile(stateDir, { name: "Standard Codex", lanes, projectSlug: "proj-a" });
  assert.deepEqual(saved.quotaFallback, cfg);

  assert.deepEqual(readProjectQuotaFallback(stateDir, "proj-b"), defaultQuotaFallbackConfig());
  applyLaneProfile(stateDir, saved.id, "proj-b");
  assert.deepEqual(readProjectQuotaFallback(stateDir, "proj-b"), cfg);
});

test("quota-reader fetches Codex + AGY quotas and turn-monitor triggers reactive 429 and proactive handoffs", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const srcA = join(dir, "src-a");
  const srcB = join(dir, "src-b");
  mkdirSync(srcA, { recursive: true });
  mkdirSync(srcB, { recursive: true });
  writeFileSync(join(srcA, "auth.json"), JSON.stringify({ tokens: { access_token: "tok-a", account_id: "acct-a" } }));
  writeFileSync(join(srcB, "auth.json"), JSON.stringify({ tokens: { access_token: "tok-b", account_id: "acct-b" } }));
  importCurrentCodexAccount(stateDir, { id: "anh", sourceCodexHome: srcA });
  importCurrentCodexAccount(stateDir, { id: "tuan1", sourceCodexHome: srcB });

  const cfg = twoAccountConfig("sticky");
  saveProjectQuotaFallback(stateDir, "proj-x", cfg);

  const reader = createQuotaReader({
    stateDir,
    now: () => NOW,
    fetchImpl: (async (_url, init) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
      const isAnh = auth.includes("tok-a");
      return new Response(
        JSON.stringify({
          plan_type: "team",
          email: isAnh ? "buildreamcz@gmail.com" : "nmtuan8797@gmail.com",
          rate_limit: {
            primary_window: { used_percent: isAnh ? 92 : 1, reset_at: Math.floor((NOW + 3600_000) / 1000), limit_window_seconds: 18000 },
            secondary_window: { used_percent: isAnh ? 16 : 63, reset_at: Math.floor((NOW + 86400_000 * 6) / 1000), limit_window_seconds: 604800 },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch,
    runAgyUsage: async () =>
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              { name: "Claude models", buckets: [{ id: "claude-5h", name: "5h Limit", window: "5h", remaining_fraction: 0.72, reset_time: "2026-12-23T19:00:00.000Z" }] },
            ],
          },
        },
      }),
  });

  const agyMeasure = await reader.readAntigravityModelQuota("claude-opus-5-5", { force: true });
  assert.equal(agyMeasure.status, "available");
  assert.equal(agyMeasure.bucketRemainingPct, 72);

  const ev = await reader.evaluateProjectRole("proj-x", "worker", { commit: true });
  assert.equal(ev.selected?.id, "codex-tuan1");
  assert.equal(ev.stepStatuses[0]?.fiveHourRemainingPct, 8);
  assert.equal(ev.stepStatuses[1]?.fiveHourRemainingPct, 99);

  // Wire correlation for a Peer running on anh and test proactive handoff
  const corrs = new CorrelationRegistry(stateDir);
  const c1 = corrs.issue({ role: "agent", projectSlug: "proj-x", projectRoot: dir, task: "T-01", agentId: "agent-anh-1" });
  corrs.associate(c1.correlationId, "agent-anh-1");

  const calls: HandoffRequest[] = [];
  const monitor = createQuotaTurnMonitor({
    stateDir,
    quotaReader: reader,
    handoff: async (req) => {
      calls.push(req);
      return { ok: true, progress: null };
    },
    lookupAgent: async (id) => ({
      provider: "codex/gpt-5.3-codex",
      labels: { seat: "agent", project: "proj-x", task: id === "agent-anh-1" ? "T-01" : "T-02", factoryAccountSlot: "anh" },
    }),
  });

  // Reset active step back to codex-anh so proactive sees low -> rotate to tuan1
  recordQuotaCooldown(stateDir, "proj-x", "codex:anh:all", { reason: "429", nowMs: NOW });
  const c2 = corrs.issue({ role: "agent", projectSlug: "proj-x", projectRoot: dir, task: "T-02", agentId: "agent-anh-2" });
  corrs.associate(c2.correlationId, "agent-anh-2");

  await monitor.handleTurnAfter({
    agentId: "agent-anh-2",
    outcome: { kind: "failed", error: { message: "HTTP 429 rate limit exceeded", code: "429" } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.reason, "quota-limit");
  assert.equal(calls[0]?.action, "replaceNow");
  assert.equal(calls[0]?.toAccountSlot, "tuan1");
});

test("GitHub Copilot quota guard, unlimited plan, missing token, and rotation", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");

  // 1. evaluateStepHealth checks Premium % against bucketMinPct (default 10)
  const step = { id: "copilot-main", lane: "copilot/claude-sonnet-4.5", guard: { bucketMinPct: 15 } };
  const low = evaluateStepHealth(step, { status: "available", bucketRemainingPct: 12, bucketLabel: "Premium (36/300)", bucketKey: "premium" }, {}, NOW);
  assert.equal(low.snapshot.status, "low");
  assert.equal(low.eligible, false);
  assert.match(low.snapshot.reason ?? "", /Premium \(36\/300\) 12% < 15%/);

  // 2. readCopilotQuota parses finite remaining %, unlimited, and missing token
  const finiteReader = createQuotaReader({
    stateDir,
    now: () => NOW,
    readCopilotToken: async () => "gho_test_token",
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          copilot_plan: "individual_pro",
          quota_reset_date_utc: "2027-01-01T00:00:00Z",
          quota_snapshots: {
            premium_interactions: { entitlement: 300, remaining: 180, percent_remaining: 60, unlimited: false },
          },
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  const m1 = await finiteReader.readCopilotQuota({ force: true });
  assert.equal(m1.status, "available");
  assert.equal(m1.bucketRemainingPct, 60);
  assert.equal(m1.bucketLabel, "Premium (180/300)");
  assert.equal(m1.bucketKey, "premium");

  const unlimitedReader = createQuotaReader({
    stateDir,
    now: () => NOW,
    readCopilotToken: async () => "gho_test_token",
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({ quota_snapshots: { premium_interactions: { unlimited: true } } }),
        { status: 200 },
      )) as typeof fetch,
  });
  const m2 = await unlimitedReader.readCopilotQuota({ force: true });
  assert.equal(m2.status, "available");
  assert.equal(m2.bucketRemainingPct, 100);
  assert.equal(m2.bucketLabel, "Premium (unlimited)");

  const noTokenReader = createQuotaReader({
    stateDir,
    now: () => NOW,
    readCopilotToken: async () => null,
  });
  const m3 = await noTokenReader.readCopilotQuota({ force: true });
  assert.equal(m3.status, "unavailable");

  // 3. Rotation: Codex low -> Copilot ok -> Copilot low -> AGY ok
  const cfg: ProjectQuotaFallbackConfig = {
    version: 1,
    mode: "sticky",
    returnMinPct: 25,
    policy: { applyOnSpawnAndHandoff: true, proactiveHandoff: true, reactiveFallbackOn429: true },
    roles: {
      worker: {
        chain: [
          { id: "codex-main", lane: "codex/gpt-5.3-codex", guard: { fiveHourMinPct: 10, weeklyMinPct: 10 } },
          step,
          { id: "agy-gemini", lane: "antigravity/gemini-helium", guard: { bucketMinPct: 20 } },
        ],
      },
      lead: { chain: [] },
      supervisor: { chain: [] },
    },
  };
  const r1 = selectQuotaFallbackStep({
    config: cfg,
    role: "worker",
    activeStepId: "codex-main",
    snapshotsByStepId: {
      "codex-main": { stepId: "codex-main", status: "low", fiveHourRemainingPct: 5, weeklyRemainingPct: 50 },
      "copilot-main": { stepId: "copilot-main", status: "ok", bucketRemainingPct: 60 },
      "agy-gemini": { stepId: "agy-gemini", status: "ok", bucketRemainingPct: 72 },
    },
    nowMs: NOW,
  });
  assert.equal(r1.selected?.id, "copilot-main");

  const r2 = selectQuotaFallbackStep({
    config: cfg,
    role: "worker",
    activeStepId: "copilot-main",
    snapshotsByStepId: {
      "codex-main": { stepId: "codex-main", status: "low", fiveHourRemainingPct: 5, weeklyRemainingPct: 50 },
      "copilot-main": { stepId: "copilot-main", status: "low", bucketRemainingPct: 10 },
      "agy-gemini": { stepId: "agy-gemini", status: "ok", bucketRemainingPct: 72 },
    },
    nowMs: NOW,
  });
  assert.equal(r2.selected?.id, "agy-gemini");
});
