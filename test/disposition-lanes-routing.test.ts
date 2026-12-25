import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PEER_DISPOSITIONS } from "../src/events.ts";
import {
  DISPOSITION_LANE_KEYS,
  applyLaneProfile,
  loadLanes,
  projectLanesPath,
  resolveEffectivePeerThinking,
  saveDispositionLanes,
  saveLaneProfile,
  saveLanes,
} from "../src/lanes.ts";
import {
  DISPOSITION_LANE_KEYS as BIN_DISPOSITION_LANE_KEYS,
  loadLanes as binLoadLanes,
  saveDispositionLanes as binSaveDispositionLanes,
} from "../plugin/bin/lanes-config.mjs";
import { createFactory } from "../plugin/server/core/factory.ts";
import { CorrelationRegistry } from "../plugin/server/core/correlations.ts";
import {
  cooldownKeyForStep,
  readQuotaRuntimeState,
  recordQuotaCooldown,
  saveProjectQuotaFallback,
} from "../plugin/server/core/quota-routing.ts";
import type { ProjectQuotaFallbackConfig } from "../plugin/server/core/quota-routing.ts";
import { createQuotaTurnMonitor } from "../plugin/server/quota-turn-hook.ts";
import { resolvePeerDispatchTarget } from "../plugin/server/spool.ts";
import type { HandoffRequest } from "../plugin/shared/handoff.ts";
import { createSurfaceHandlers } from "../plugin/server/surface-rpc.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

const FACTORY_BIN = join(process.cwd(), "plugin", "bin", "factory.mjs");

test("DISPOSITION_LANE_KEYS matches PEER_DISPOSITIONS and plugin/bin mirror", () => {
  assert.deepEqual([...DISPOSITION_LANE_KEYS], [...PEER_DISPOSITIONS]);
  assert.deepEqual([...BIN_DISPOSITION_LANE_KEYS], [...DISPOSITION_LANE_KEYS]);
});

test("resolveEffectivePeerThinking defaults scout to low and caps high/xhigh/max to medium", () => {
  assert.deepEqual(resolveEffectivePeerThinking("scout", undefined), { thinking: "low", reason: "scout-default-low" });
  assert.deepEqual(resolveEffectivePeerThinking("scout", "low"), { thinking: "low" });
  assert.deepEqual(resolveEffectivePeerThinking("scout", "medium"), { thinking: "medium" });
  assert.deepEqual(resolveEffectivePeerThinking("scout", "high"), {
    thinking: "medium",
    adjustedFrom: "high",
    reason: "scout-cap-medium",
  });
  assert.deepEqual(resolveEffectivePeerThinking("scout", "xhigh"), {
    thinking: "medium",
    adjustedFrom: "xhigh",
    reason: "scout-cap-medium",
  });
  assert.deepEqual(resolveEffectivePeerThinking("scout", "max"), {
    thinking: "medium",
    adjustedFrom: "max",
    reason: "scout-cap-medium",
  });

  for (const disp of ["engineer", "designer", "architect", "reviewer", undefined] as const) {
    assert.deepEqual(resolveEffectivePeerThinking(disp, undefined), { thinking: undefined });
    assert.deepEqual(resolveEffectivePeerThinking(disp, "high"), { thinking: "high" });
    assert.deepEqual(resolveEffectivePeerThinking(disp, "max"), { thinking: "max" });
  }
});

test("dispositionLanes layer machine -> project, support null clear, and survive saveLanes writes", (t) => {
  const stateDir = makeTempDir("disp-lanes-");
  disposeDir(t, stateDir);
  const slug = "demo-proj";
    const m = saveDispositionLanes(stateDir, {
      lanes: { scout: "antigravity/gemini-helium:low", designer: "antigravity/gemini-4-hydrogen:high" },
      fallbackToWorker: false,
    });
    assert.equal(m.ok, true);
    if (!m.ok) return;
    assert.deepEqual(m.dispositionLanes, {
      scout: "antigravity/gemini-helium:low",
      designer: "antigravity/gemini-4-hydrogen:high",
    });
    assert.equal(m.dispositionFallbackToWorker, false);

    // saveLanes preserves dispositionLanes and dispositionFallbackToWorker
    const afterWorkerSave = saveLanes(stateDir, { worker: "codex/gpt-6.2-sol:high" });
    assert.equal(afterWorkerSave.ok, true);
    if (!afterWorkerSave.ok) return;
    assert.deepEqual(afterWorkerSave.dispositionLanes, {
      scout: "antigravity/gemini-helium:low",
      designer: "antigravity/gemini-4-hydrogen:high",
    });
    assert.equal(afterWorkerSave.dispositionFallbackToWorker, false);

    // Project overrides scout, clears designer to inherit worker, flips fallbackToWorker back to true
    const p = saveDispositionLanes(
      stateDir,
      {
        lanes: { scout: "pi/zcode/glm-5.3:low", designer: null },
        fallbackToWorker: true,
      },
      slug,
    );
    assert.equal(p.ok, true);
    if (!p.ok) return;
    assert.deepEqual(p.dispositionLanes, { scout: "pi/zcode/glm-5.3:low" });
    assert.equal(p.dispositionFallbackToWorker, true);

    const rawProject = JSON.parse(readFileSync(projectLanesPath(stateDir, slug), "utf8"));
    assert.equal(rawProject.dispositionLanes.designer, null);
    assert.equal(rawProject.dispositionFallbackToWorker, true);

    // Invalid entry refused without mutating disk
    const bad = saveDispositionLanes(stateDir, { lanes: { reviewer: "baremodel" } }, slug);
    assert.equal(bad.ok, false);
    const binRead = binLoadLanes(stateDir, slug);
    assert.equal(binRead.ok, true);
    if (binRead.ok) {
      assert.deepEqual(binRead.dispositionLanes, { scout: "pi/zcode/glm-5.3:low" });
      assert.equal(binRead.dispositionFallbackToWorker, true);
    }

    // bin mirror clear
    const binCleared = binSaveDispositionLanes(stateDir, { lanes: { scout: null } }, slug);
    assert.equal(binCleared.ok, true);
    if (binCleared.ok) assert.deepEqual(binCleared.dispositionLanes, {});
});

test("LaneProfile save/apply copies and clears dispositionLanes & dispositionFallbackToWorker", (t) => {
  const stateDir = makeTempDir("disp-profile-");
  disposeDir(t, stateDir);
  const base = {
      supervisor: "antigravity/gemini-4-hydrogen:high",
      lead: "antigravity/gemini-4-hydrogen:high",
      worker: "codex/gpt-6.2-sol:high",
      watch: "pi/zcode/glm-5.3-flash",
      freshEyes: "pi/zcode/glm-5.3-flash",
    };
    saveLaneProfile(stateDir, {
      id: "split",
      name: "Split Quota",
      lanes: base,
      dispositionLanes: { scout: "antigravity/gemini-helium:low" },
      dispositionFallbackToWorker: false,
    });
    saveLaneProfile(stateDir, {
      id: "plain",
      name: "Plain",
      lanes: base,
    });

    applyLaneProfile(stateDir, "split", "app-a");
    const afterSplit = loadLanes(stateDir, "app-a");
    assert.equal(afterSplit.ok, true);
    if (!afterSplit.ok) return;
    assert.deepEqual(afterSplit.dispositionLanes, { scout: "antigravity/gemini-helium:low" });
    assert.equal(afterSplit.dispositionFallbackToWorker, false);

    applyLaneProfile(stateDir, "plain", "app-a");
    const afterPlain = loadLanes(stateDir, "app-a");
    assert.equal(afterPlain.ok, true);
    if (!afterPlain.ok) return;
    assert.deepEqual(afterPlain.dispositionLanes, {});
    assert.equal(afterPlain.dispositionFallbackToWorker, true);
});

test("CLI factory lanes set/get disposition.* works end-to-end", (t) => {
  const home = makeTempDir("disp-cli-");
  disposeDir(t, home);
  const run = (args: string[]) =>
      execFileSync("node", [FACTORY_BIN, "--home", home, ...args], { encoding: "utf8" });
    run(["lanes", "set", "disposition.scout", "antigravity/gemini-helium:low"]);
    run(["lanes", "set", "disposition.fallbackToWorker", "false"]);
    assert.equal(run(["lanes", "get", "disposition.scout"]).trim(), "disposition.scout=antigravity/gemini-helium:low");
    assert.equal(run(["lanes", "get", "disposition.fallbackToWorker"]).trim(), "disposition.fallbackToWorker=false");
    const all = run(["lanes", "get"]);
    assert.match(all, /disposition\.scout=antigravity\/gemini-helium:low/);
    assert.match(all, /disposition\.fallbackToWorker=false/);
    run(["lanes", "set", "disposition.scout", "inherit"]);
    assert.equal(run(["lanes", "get", "disposition.scout"]).trim(), "disposition.scout=inherit");
});

test("resolvePeerDispatchTarget applies precedence, scout thinking guardrail, and cooldown Cách A vs Cách B", async (t) => {
  const stateDir = makeTempDir("disp-target-");
  disposeDir(t, stateDir);
  const slug = "pos-tax-test";
    const factory = createFactory({ stateDir, projectSlug: slug });
    saveLanes(stateDir, { worker: "codex/gpt-6.2-sol:high" }, slug);
    saveDispositionLanes(stateDir, { lanes: { scout: "antigravity/gemini-helium:medium" }, fallbackToWorker: true }, slug);

    const mockDaemon = {
      providers: {
        listModels: async (provider: string) => ({
          models:
            provider === "antigravity"
              ? [{ id: "gemini-helium", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }] }]
              : [{ id: "gpt-6.2-sol", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }] }],
        }),
      },
    } as any;

    // 1. Scout with no thinking requested -> uses disposition lane + default low
    const scoutDefault = await resolvePeerDispatchTarget({
      factory,
      daemon: mockDaemon,
      requestedProvider: "worker",
      projectSlug: slug,
      disposition: "scout",
    });
    assert.equal(scoutDefault.lane, "antigravity/gemini-helium:low");
    assert.equal(scoutDefault.effectiveThinking, "low");
    assert.equal(scoutDefault.usedDispositionLane, true);

    // 2. Scout with high requested -> capped to medium on disposition lane
    const scoutCapped = await resolvePeerDispatchTarget({
      factory,
      daemon: mockDaemon,
      requestedProvider: "worker",
      projectSlug: slug,
      disposition: "scout",
      thinking: "high",
    });
    assert.equal(scoutCapped.lane, "antigravity/gemini-helium:medium");
    assert.equal(scoutCapped.effectiveThinking, "medium");
    assert.equal(scoutCapped.usedDispositionLane, true);

    // 3. Engineer (no override) -> stays on worker lane with full high effort
    const eng = await resolvePeerDispatchTarget({
      factory,
      daemon: mockDaemon,
      requestedProvider: "worker",
      projectSlug: slug,
      disposition: "engineer",
      thinking: "high",
    });
    assert.equal(eng.lane, "codex/gpt-6.2-sol:high");
    assert.equal(eng.usedDispositionLane, undefined);

    // 4. Explicit manual override wins over dispositionLanes and does not force scout default-low
    const explicit = await resolvePeerDispatchTarget({
      factory,
      daemon: mockDaemon,
      requestedProvider: "codex/gpt-6.3-astra:high",
      projectSlug: slug,
      disposition: "scout",
    });
    assert.equal(explicit.lane, "codex/gpt-6.3-astra:high");
    assert.equal(explicit.usedDispositionLane, undefined);

    // 5. Cooldown Cách A (fallbackToWorker=true): scout borrows worker lane (still capped <= medium)
    const coolKey = cooldownKeyForStep({ id: "disposition", lane: "antigravity/gemini-helium:medium" });
    recordQuotaCooldown(stateDir, slug, coolKey, { durationMs: 60_000, reason: "429" });
    const wayA = await resolvePeerDispatchTarget({
      factory,
      daemon: mockDaemon,
      requestedProvider: "worker",
      projectSlug: slug,
      disposition: "scout",
      thinking: "high",
    });
    assert.equal(wayA.lane, "codex/gpt-6.2-sol:medium");
    assert.equal(wayA.usedDispositionLane, undefined);

    // 6. Cooldown Cách B (fallbackToWorker=false): strict isolation keeps scout on its override lane
    saveDispositionLanes(stateDir, { fallbackToWorker: false }, slug);
    const wayB = await resolvePeerDispatchTarget({
      factory,
      daemon: mockDaemon,
      requestedProvider: "worker",
      projectSlug: slug,
      disposition: "scout",
      thinking: "high",
    });
    assert.equal(wayB.lane, "antigravity/gemini-helium:medium");
    assert.equal(wayB.usedDispositionLane, true);
});

test("quota-turn-hook skips priorityReturn for disposition-pinned scout and obeys Cách A vs Cách B on 429", async (t) => {
  const stateDir = makeTempDir("disp-hook-");
  disposeDir(t, stateDir);
  const slug = "pos-tax-hook";
    saveLanes(stateDir, { worker: "codex/gpt-6.2-sol:high" }, slug);
    saveDispositionLanes(stateDir, { lanes: { scout: "antigravity/gemini-helium:low" }, fallbackToWorker: true }, slug);
    const cfg: ProjectQuotaFallbackConfig = {
      version: 1,
      mode: "priority",
      returnMinPct: 25,
      policy: { applyOnSpawnAndHandoff: true, proactiveHandoff: true, reactiveFallbackOn429: true },
      roles: {
        worker: {
          chain: [
            { id: "codex-main", lane: "codex/gpt-6.2-sol:high", guard: { fiveHourMinPct: 10, weeklyMinPct: 10 } },
            { id: "agy-helium", lane: "antigravity/gemini-helium:high", guard: { bucketMinPct: 20 } },
          ],
        },
        lead: { chain: [] },
        supervisor: { chain: [] },
      },
    };
    saveProjectQuotaFallback(stateDir, slug, cfg);

    const corrs = new CorrelationRegistry(stateDir);
    const issued = corrs.issue({ role: "agent", projectSlug: slug, projectRoot: "/tmp/demo", task: "S-01" });
    corrs.associate(issued.correlationId, "scout-agent-1");

    const handoffs: HandoffRequest[] = [];
    const monitor = createQuotaTurnMonitor({
      stateDir,
      quotaReader: {
        evaluateProjectRole: async () => ({
          selected: cfg.roles.worker.chain[0]!,
          activeStepId: "codex-main",
          allExhausted: false,
          earliestResetAt: null,
          stepStatuses: [
            { stepId: "codex-main", status: "ok", fiveHourRemainingPct: 95, weeklyRemainingPct: 90 },
            { stepId: "agy-helium", status: "ok", bucketRemainingPct: 80 },
          ],
          selection: { selected: cfg.roles.worker.chain[0]!, activeStepId: "codex-main", allExhausted: false, earliestResetAt: null, reason: null },
        }),
      } as any,
      handoff: async (req) => {
        handoffs.push(req);
        return { ok: true, state: "handing-over" } as any;
      },
    });

    // Completed turn: priorityReturn must NOT hijack scout back to codex-main
    await monitor.handleTurnAfter({
      agentId: "scout-agent-1",
      outcome: { kind: "completed" },
      agent: {
        provider: "antigravity",
        model: "gemini-helium",
        labels: { seat: "agent", project: slug, task: "S-01", factoryDisposition: "scout" },
      },
    });
    assert.equal(handoffs.length, 0);

    // 429 under Cách B (strict isolation): records cooldown, does NOT hand off
    saveDispositionLanes(stateDir, { fallbackToWorker: false }, slug);
    const resB = await monitor.handleTurnAfter({
      agentId: "scout-agent-1",
      outcome: { kind: "failed", error: { message: "429 rate limit exceeded", code: "rate_limit" } },
      agent: {
        provider: "antigravity",
        model: "gemini-helium",
        labels: { seat: "agent", project: slug, task: "S-01", factoryDisposition: "scout" },
      },
    });
    assert.equal(resB.handled, false);
    assert.equal(handoffs.length, 0);
    const runtime = readQuotaRuntimeState(stateDir, slug);
    assert.ok(runtime.cooldowns["antigravity:default:gemini"] !== undefined);

    // 429 under Cách A (fallbackToWorker=true): triggers replaceNow handoff to codex-main
    saveDispositionLanes(stateDir, { fallbackToWorker: true }, slug);
    const resA = await monitor.handleTurnAfter({
      agentId: "scout-agent-1",
      outcome: { kind: "failed", error: { message: "429 rate limit exceeded", code: "rate_limit" } },
      agent: {
        provider: "antigravity",
        model: "gemini-helium",
        labels: { seat: "agent", project: slug, task: "S-01", factoryDisposition: "scout" },
      },
    });
    assert.equal(resA.handled, true);
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0]?.action, "replaceNow");
    assert.equal(handoffs[0]?.toLane, "codex/gpt-6.2-sol:high");
});

test("surface-rpc lanesSetDisposition, profilesSave/Apply, and snapshot project dispositionLanes & fallback toggle", async (t) => {
  const stateDir = makeTempDir("disp-rpc-");
  const home = makeTempDir("disp-rpc-home-");
  disposeDir(t, stateDir);
  disposeDir(t, home);
  const factory = createFactory({ stateDir });
  const daemon = {
    agents: { list: async () => ({ entries: [] }) },
    providers: {
      list: async () => [
        { id: "antigravity", enabled: true },
        { id: "codex", enabled: true },
      ],
      listModels: async (provider: string) => ({
        models:
          provider === "antigravity"
            ? [{ id: "gemini-helium", label: "Gemini Helium", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }] }]
            : [{ id: "gpt-6.2-sol", label: "GPT 6.2 Sol", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }] }],
      }),
    },
  } as any;
  const handlers = createSurfaceHandlers({ factory, stateDir, home, daemon });

  const setScout = await handlers.lanesSetDisposition({ disposition: "scout", value: "antigravity/gemini-helium:low" });
  assert.equal(setScout.ok, true);
  if (!setScout.ok) return;
  assert.deepEqual(setScout.dispositionLanes, { scout: "antigravity/gemini-helium:low" });
  assert.equal(setScout.dispositionFallbackToWorker, true);

  const setStrict = await handlers.lanesSetDisposition({ fallbackToWorker: false });
  assert.equal(setStrict.ok, true);
  if (!setStrict.ok) return;
  assert.equal(setStrict.dispositionFallbackToWorker, false);

  const saved = await handlers.profilesSave({ name: "Scout Split" });
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  assert.deepEqual(saved.profile.dispositionLanes, { scout: "antigravity/gemini-helium:low" });
  assert.equal(saved.profile.dispositionFallbackToWorker, false);

  const cleared = await handlers.lanesSetDisposition({ disposition: "scout", value: null, fallbackToWorker: true });
  assert.equal(cleared.ok, true);
  if (!cleared.ok) return;
  assert.deepEqual(cleared.dispositionLanes, {});
  assert.equal(cleared.dispositionFallbackToWorker, true);

  const applied = await handlers.profilesApply({ profileId: saved.profile.id });
  assert.equal(applied.ok, true);
  const snap = await handlers.snapshot({});
  assert.equal(snap.ok, true);
  if (!snap.ok) return;
  assert.deepEqual(snap.view.dispositionLanes, { scout: "antigravity/gemini-helium:low" });
  assert.equal(snap.view.dispositionFallbackToWorker, false);
  assert.deepEqual(snap.view.machineDispositionLanes, { scout: "antigravity/gemini-helium:low" });
  assert.equal(snap.view.machineDispositionFallbackToWorker, false);
});
