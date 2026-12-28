import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_STORE_RELEASE_STALE_MS,
  formatStoreReleasePhaseLabel,
  inspectStoreAssetsStatus,
  readLatestStoreReleaseRun,
  reconcileStoreReleaseRunStatus,
} from "../plugin/server/core/store-release-probe.ts";
import { foldPanel, type PanelInput } from "../plugin/server/panel.ts";
import type { TaskView } from "../plugin/shared/view.ts";

function basePanelInput(overrides: Partial<PanelInput> = {}): PanelInput {
  return {
    project: { slug: "goal-partner-f17f4d", root: "/repo/goal-partner", name: "goal-partner" },
    registered: true,
    folder: "/repo/goal-partner",
    git: { gitRepo: true, hasCommits: true },
    tasks: [],
    agents: [],
    supervisor: {
      id: "sup-1",
      title: "Supervisor",
      status: "idle",
      provider: "pi",
      model: "glm-5.3",
      seat: "supervisor",
      task: null,
      requiresAttention: false,
      cwd: "/repo/goal-partner",
    },
    lead: {
      id: "lead-1",
      title: "Lead",
      status: "idle",
      provider: "pi",
      model: "glm-5.3",
      seat: "lead",
      task: null,
      requiresAttention: false,
      cwd: "/repo/goal-partner",
    },
    missingPrerequisites: [],
    openDesign: null,
    rotationState: null,
    handoffRequestedAt: null,
    heldSupervisorMailCount: 0,
    supervisorCandidates: [],
    now: Date.parse("2026-12-01T15:00:00.000Z"),
    ...overrides,
  };
}

test("readLatestStoreReleaseRun parses phases, executionTarget, version metadata, and remoteDispatch", () => {
  const home = mkdtempSync(join(tmpdir(), "sr-probe-"));
  const repoDir = join(home, "goal-partner");
  const runsDir = join(home, "release-lab", "runs");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });

  const runRecord = {
    id: "rel-gh-1",
    playbook: "stage-release",
    projectSlug: "goal-partner-f17f4d",
    projectRoot: repoDir,
    platforms: ["android", "ios"],
    executionTarget: "github-actions",
    status: "running",
    createdAt: "2026-12-01T14:27:05.000Z",
    updatedAt: "2026-12-01T14:27:18.000Z",
    phases: [
      {
        id: "phase-1-discovery",
        state: "green",
        history: [
          { state: "running", at: "2026-12-01T14:27:05.000Z" },
          { state: "green", at: "2026-12-01T14:27:09.000Z" },
        ],
        output: { versionName: "1.2.0" },
      },
      {
        id: "phase-2-day0-and-signing",
        state: "green",
        history: [
          { state: "running", at: "2026-12-01T14:27:09.000Z" },
          { state: "green", at: "2026-12-01T14:27:13.000Z" },
        ],
        output: { nextBuildNumber: 8, nextVersionCode: 6 },
      },
      {
        id: "phase-3-e2e-and-screenshots",
        state: "waiting-async",
        history: [
          { state: "running", at: "2026-12-01T14:27:13.000Z" },
          { state: "waiting-async", at: "2026-12-01T14:27:18.000Z" },
        ],
        remoteDispatch: {
          status: "in_progress",
          ghRunId: "46667557761",
          ghRunUrl: "https://github.com/daymanondev/release-lab-hub/actions/runs/46667557761",
          fromPhase: "phase-3-e2e-and-screenshots",
          toPhase: "phase-6-upload-and-staging",
          dispatchedAt: "2026-12-01T14:27:18.000Z",
          conclusion: null,
        },
      },
      { id: "phase-4-iap-and-metadata-sync", state: "pending" },
      { id: "phase-5-release-build", state: "pending" },
      { id: "phase-6-upload-and-staging", state: "pending" },
      { id: "phase-7-final-release-gate", state: "skipped" },
    ],
  };

  try {
    writeFileSync(join(runsDir, "rel-gh-1.json"), JSON.stringify(runRecord), "utf8");
    const { lastRun, activeHole } = readLatestStoreReleaseRun(home, {
      slug: "goal-partner-f17f4d",
      root: repoDir,
    });
    assert.ok(lastRun);
    assert.equal(activeHole, null);
    assert.equal(lastRun.executionTarget, "github-actions");
    assert.equal(lastRun.versionName, "1.2.0");
    assert.equal(lastRun.buildNumber, 8);
    assert.equal(lastRun.versionCode, 6);
    assert.equal(lastRun.phases?.length, 7);
    assert.equal(lastRun.phases?.[0]?.label, "Discovery");
    assert.equal(lastRun.phases?.[0]?.durationMs, 4000);
    assert.equal(lastRun.phases?.[2]?.label, "E2E");
    assert.equal(
      lastRun.phases?.[2]?.remoteDispatch?.ghRunUrl,
      "https://github.com/daymanondev/release-lab-hub/actions/runs/46667557761",
    );
    assert.equal(formatStoreReleasePhaseLabel("phase-9-custom-step"), "Custom step");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reconcileStoreReleaseRunStatus overrides stuck running files from Ledger, marks >90m stale runs interrupted, and keeps paused-hole durable", () => {
  const baseRun = {
    id: "rel-1",
    playbook: "stage-release",
    status: "running",
    platforms: ["android", "ios"],
    createdAt: "2026-12-01T12:00:00.000Z",
    updatedAt: "2026-12-01T12:05:00.000Z",
    completedAt: null,
    error: null,
    failure: null,
  };

  // 1. Ledger failure overrides stale running file
  const fromLedgerFail = reconcileStoreReleaseRunStatus({
    lastRun: baseRun,
    activeHole: null,
    ledgerEvents: [
      { event: "store_release_started", runId: "store-1", ts: "2026-12-01T12:00:00.000Z" },
      {
        event: "store_release_failed",
        runId: "rel-1",
        ts: "2026-12-01T12:12:00.000Z",
        detail: "runner timed out",
        code: "runner-timed-out",
      },
    ],
    isLiveInProcess: false,
    now: Date.parse("2026-12-01T12:15:00.000Z"),
  });
  assert.equal(fromLedgerFail.lastRun?.status, "failed");
  assert.equal(fromLedgerFail.lastRun?.error, "runner timed out");

  // 2. Untracked run older than 90m becomes interrupted (stale: true)
  const stale = reconcileStoreReleaseRunStatus({
    lastRun: baseRun,
    activeHole: null,
    ledgerEvents: [],
    isLiveInProcess: false,
    now: Date.parse("2026-12-01T12:05:00.000Z") + DEFAULT_STORE_RELEASE_STALE_MS + 1000,
  });
  assert.equal(stale.lastRun?.status, "interrupted");
  assert.equal(stale.lastRun?.stale, true);

  // 3. In-process live run stays running even past 90m
  const livePast90 = reconcileStoreReleaseRunStatus({
    lastRun: baseRun,
    activeHole: null,
    ledgerEvents: [],
    isLiveInProcess: true,
    now: Date.parse("2026-12-01T12:05:00.000Z") + DEFAULT_STORE_RELEASE_STALE_MS + 60_000,
  });
  assert.equal(livePast90.lastRun?.status, "running");

  // 4. paused-hole never expires by clock
  const holeRun = { ...baseRun, status: "paused-hole" };
  const hole = {
    runId: "rel-1",
    kind: "day0-store-init",
    phase: "phase-2-day0-and-signing",
    pausedAt: "2026-12-01T12:05:00.000Z",
  };
  const durableHole = reconcileStoreReleaseRunStatus({
    lastRun: holeRun,
    activeHole: hole,
    ledgerEvents: [],
    isLiveInProcess: false,
    now: Date.parse("2026-12-05T12:05:00.000Z"),
  });
  assert.equal(durableHole.lastRun?.status, "paused-hole");
  assert.equal(durableHole.activeHole?.runId, "rel-1");
});

test("foldPanel projects Project activity across store-release, wave, directive, idle and promotes paused-hole into Needs you", () => {
  // 1. Active GitHub Actions Store release replaces "Lead idle" summary
  const ghPanel = foldPanel(
    basePanelInput({
      storeRelease: {
        activeHole: null,
        lastRun: {
          id: "rel-gh",
          playbook: "stage-release",
          status: "running",
          platforms: ["android", "ios"],
          createdAt: "2026-12-01T14:27:00.000Z",
          updatedAt: "2026-12-01T14:27:18.000Z",
          completedAt: null,
          error: null,
          failure: null,
          executionTarget: "github-actions",
          versionName: "1.2.0",
          phases: [
            { id: "phase-1-discovery", label: "Discovery", state: "green", startedAt: null, finishedAt: null, durationMs: 4000 },
            { id: "phase-2-day0-and-signing", label: "Signing", state: "green", startedAt: null, finishedAt: null, durationMs: 4000 },
            {
              id: "phase-3-e2e-and-screenshots",
              label: "E2E",
              state: "waiting-async",
              startedAt: null,
              finishedAt: null,
              durationMs: null,
              remoteDispatch: {
                status: "in_progress",
                ghRunUrl: "https://github.com/org/hub/actions/runs/1",
                fromPhase: "phase-3-e2e-and-screenshots",
                toPhase: "phase-6-upload-and-staging",
              },
            },
            { id: "phase-4-iap-and-metadata-sync", label: "Metadata", state: "pending", startedAt: null, finishedAt: null, durationMs: null },
            { id: "phase-5-release-build", label: "Build", state: "pending", startedAt: null, finishedAt: null, durationMs: null },
            { id: "phase-6-upload-and-staging", label: "Upload", state: "pending", startedAt: null, finishedAt: null, durationMs: null },
            { id: "phase-7-final-release-gate", label: "Final Gate", state: "skipped", startedAt: null, finishedAt: null, durationMs: null },
          ],
        },
      },
    }),
  );
  assert.equal(ghPanel.activity?.kind, "store-release");
  assert.equal(ghPanel.activity?.badgeLabel, "Releasing · Ph 3–6");
  assert.match(ghPanel.summary, /^Store release running \(Ph 3–6 · GH Actions\) · nothing needs you$/);

  // 2. paused-hole promotes into Needs you
  const holePanel = foldPanel(
    basePanelInput({
      storeRelease: {
        lastRun: {
          id: "rel-hole",
          playbook: "stage-release",
          status: "paused-hole",
          platforms: ["ios"],
          createdAt: "2026-12-01T14:00:00.000Z",
          updatedAt: "2026-12-01T14:05:00.000Z",
          completedAt: null,
          error: null,
          failure: null,
        },
        activeHole: {
          runId: "rel-hole",
          kind: "final-release-approval",
          phase: "phase-7-final-release-gate",
          pausedAt: "2026-12-01T14:05:00.000Z",
        },
      },
    }),
  );
  assert.ok(holePanel.needsYou.some((n) => n.kind === "store-release-hole"));
  assert.match(holePanel.summary, /Store release paused \(final-release-approval\)/);

  // 3. Active Serial Wave extracts Bounded Outcome headline
  const waveTask: TaskView = {
    task: "T-08",
    workspace: "/repo/goal-partner",
    description: "## 1. Bounded Outcome\nFix iOS filter rail E2E selector\n## 2. Contract Boundary",
    status: "running",
    accepted: false,
    acceptedBy: null,
    lane: "pi/glm",
    costState: "none",
    costUsd: null,
    needsHumanReason: null,
    disposition: "engineer",
    choke: { allowed: 0, denied: 0, blocked: 0 },
    attempts: [
      {
        n: 1,
        verdict: null,
        open: true,
        exit: null,
        note: null,
        sha: null,
        respawned: false,
        gateLog: null,
        report: null,
        claimedAt: "2026-12-01T14:40:00.000Z",
        verdictAt: null,
        watch: null,
        eye: null,
      },
    ],
    lastSeq: 10,
  };
  const wavePanel = foldPanel(
    basePanelInput({
      tasks: [waveTask],
      agents: [
        {
          id: "peer-1",
          title: "Peer",
          status: "running",
          provider: "pi",
          model: "glm-5.3",
          seat: "agent",
          task: "T-08",
          requiresAttention: false,
          cwd: "/wt/T-08",
        },
      ],
    }),
  );
  assert.equal(wavePanel.activity?.kind, "wave");
  assert.equal(wavePanel.activity?.headline, "T-08 — Fix iOS filter rail E2E selector");
  assert.equal(wavePanel.summary, "Lead idle · 1 Peer · nothing needs you");

  // 4. Active directive while Lead working
  const dirPanel = foldPanel(
    basePanelInput({
      lead: {
        id: "lead-1",
        title: "Lead",
        status: "running",
        provider: "pi",
        model: "glm-5.3",
        seat: "lead",
        task: null,
        requiresAttention: false,
        cwd: "/repo/goal-partner",
      },
      latestDirective: {
        text: "Ship v1.2.0 release prep and store staging",
        ts: "2026-12-01T14:50:00.000Z",
        resolvedByReport: false,
      },
    }),
  );
  assert.equal(dirPanel.activity?.kind, "directive");
  assert.equal(dirPanel.activity?.headline, "Ship v1.2.0 release prep and store staging");
  assert.equal(dirPanel.activity?.detail, "Lead working");

  // 5. Idle picks latest milestone (e.g. failed Store release)
  const idleFailPanel = foldPanel(
    basePanelInput({
      storeRelease: {
        activeHole: null,
        lastRun: {
          id: "rel-fail",
          playbook: "stage-release",
          status: "failed",
          platforms: ["android"],
          createdAt: "2026-12-01T14:00:00.000Z",
          updatedAt: "2026-12-01T14:30:00.000Z",
          completedAt: "2026-12-01T14:30:00.000Z",
          error: "e2e android failed",
          failure: null,
          phases: [
            { id: "phase-3-e2e-and-screenshots", label: "E2E", state: "red", startedAt: null, finishedAt: null, durationMs: null },
          ],
        },
      },
    }),
  );
  assert.equal(idleFailPanel.activity?.kind, "idle");
  assert.equal(idleFailPanel.activity?.tone, "error");
  assert.match(idleFailPanel.activity?.headline ?? "", /Staging \(Android\) failed at E2E/);
  assert.equal(idleFailPanel.needsYou.length, 0, "failed store release stays out of Needs you");
});

test("readLatestStoreReleaseRun and foldPanel project store-assets-approval metadata and open-asset-studio NeedsYou actions", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-progress-studio-"));
  try {
    const runsDir = join(dir, "release-lab", "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      join(runsDir, "run-asset-1.json"),
      JSON.stringify({
        id: "run-asset-1",
        projectRoot: dir,
        playbook: "stage-release",
        status: "paused-hole",
        executionTarget: "github-actions",
        platforms: ["android", "ios"],
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:05:00.000Z",
        completedAt: null,
        error: null,
        failure: null,
        phases: [
          {
            id: "prepare-day0-kit",
            label: "Prepare Day-0 Kit",
            state: "paused-hole",
            startedAt: "2026-12-14T00:00:00.000Z",
            finishedAt: null,
            durationMs: null,
            hole: {
              kind: "store-assets-approval",
              rawShots: ["01-home.png", "02-detail.png"],
              candidatesFound: 5,
              locales: ["en-US", "ja-JP"],
              studioUrl: "http://127.0.0.1:4199/?run=run-asset-1",
              studioCommandHint: "release-lab studio --run run-asset-1",
              openStudio: true,
            },
          },
        ],
      }),
      "utf8",
    );

    const latest = readLatestStoreReleaseRun(dir, { slug: "demo-mobile", root: dir });
    assert.ok(latest.lastRun);
    assert.ok(latest.activeHole);
    assert.equal(latest.activeHole.kind, "store-assets-approval");
    assert.equal(latest.activeHole.executionTarget, "github-actions");
    assert.deepEqual(latest.activeHole.rawShots, ["01-home.png", "02-detail.png"]);
    assert.equal(latest.activeHole.candidatesFound, 5);
    assert.deepEqual(latest.activeHole.locales, ["en-US", "ja-JP"]);
    assert.equal(latest.activeHole.studioUrl, "http://127.0.0.1:4199/?run=run-asset-1");
    assert.equal(latest.activeHole.studioCommandHint, "release-lab studio --run run-asset-1");
    assert.equal(latest.activeHole.openStudio, true);

    // 1. Live Supervisor seat -> primary opens Supervisor, secondaryAction opens Asset Studio
    const withLiveSup = foldPanel(
      basePanelInput({
        storeRelease: { activeHole: latest.activeHole, lastRun: latest.lastRun },
      }),
    );
    assert.equal(withLiveSup.needsYou.length, 1);
    assert.equal(withLiveSup.needsYou[0]?.action.kind, "open-agent");
    assert.deepEqual(withLiveSup.needsYou[0]?.secondaryAction, {
      kind: "open-asset-studio",
      label: "Open Asset Studio",
      runId: "run-asset-1",
    });

    // 2. No live seat -> primary action is open-asset-studio directly
    const noLiveSeat = foldPanel(
      basePanelInput({
        supervisor: null,
        lead: null,
        storeRelease: { activeHole: latest.activeHole, lastRun: latest.lastRun },
      }),
    );
    assert.equal(noLiveSeat.needsYou.length, 1);
    assert.deepEqual(noLiveSeat.needsYou[0]?.action, {
      kind: "open-asset-studio",
      label: "Open Asset Studio",
      runId: "run-asset-1",
    });
    assert.equal(noLiveSeat.needsYou[0]?.secondaryAction, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectStoreAssetsStatus detects v4 draft states from art-direction.json and *.icon.html candidates", () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-v4-assets-status-"));
  try {
    assert.equal(inspectStoreAssetsStatus(dir), "not-set");

    mkdirSync(join(dir, ".store-release", "brand", "candidates"), { recursive: true });
    writeFileSync(join(dir, ".store-release", "brand", "candidates", "01-tactile.icon.html"), "<div/>", "utf8");
    assert.equal(inspectStoreAssetsStatus(dir), "draft");

    rmSync(join(dir, ".store-release", "brand", "candidates", "01-tactile.icon.html"));
    assert.equal(inspectStoreAssetsStatus(dir), "not-set");

    writeFileSync(join(dir, ".store-release", "art-direction.json"), '{"schemaVersion":1}\n', "utf8");
    assert.equal(inspectStoreAssetsStatus(dir), "draft");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Production observation matches upload receipt and preserves failed run, ignores drift", t => {
  const home = mkdtempSync(join(tmpdir(), "play-observe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = { root: home, slug: "demo" };
  const dir = join(home, "release-lab");
  for (const child of ["runs", "play-status"]) mkdirSync(join(dir, child), { recursive: true });
  const run = {
    id: "rel-3", playbook: "stage-release", projectRoot: home, platforms: ["android"], status: "failed",
    createdAt: 1000000000000, updatedAt: 1000000001000,
    phases: [
      { id: "phase-1-discovery", state: "green", output: { packageName: "com.example", versionName: "1.0" } },
      { id: "phase-2-day0-and-signing", state: "green", output: { nextVersionCode: 12 } },
      { id: "phase-6-upload-and-staging", state: "green", output: { android: { versionCode: 3 } } },
    ],
  };
  writeFileSync(join(dir, "runs", "rel-3.json"), JSON.stringify(run));
  const obs = { action: "reconcile-store", packageName: "com.example", runId: run.id, runUpdatedAt: run.updatedAt,
    state: "PUBLISHED", versionCode: 3, checkedAt: new Date().toISOString() };
  const check = (changes: Partial<typeof obs>) => {
    writeFileSync(join(dir, "play-status", "rel-3.json"), JSON.stringify({ ...obs, ...changes }));
    return readLatestStoreReleaseRun(home, project);
  };
  const storeRelease = check({});
  assert.equal(storeRelease.lastRun?.status, "failed");
  assert.equal(storeRelease.lastRun?.versionCode, 3);
  assert.match(foldPanel(basePanelInput({ storeRelease })).activity?.headline ?? "", /Production · 3 · PUBLISHED/);
  for (const change of [{versionCode: 12}, {packageName: "other"}, {runUpdatedAt: 0}, {runId: "rel-2"}]) {
    assert.equal(check(change).lastRun?.playObservation, undefined);
  }
});

test("release panels show verification, phase ETA, pause, and a failed checkpoint without a false deployment", () => {
  const input = basePanelInput({ release: { branch: "uat", requestedAt: "2026-12-01T14:55:00Z" } });
  assert.match(foldPanel(input).activity!.headline, /Verification/);
  input.ledgerEvents = [
    { seq: 1, event: "gate_started", task: "OLD", cmd: "build", attempt: 1, ts: "2026-12-01T14:35:00Z" },
    { seq: 2, event: "gate_finished", task: "OLD", attempt: 1, ts: "2026-12-01T14:50:00Z", exit: 0, verdict: "green", sha: "a".repeat(40), note: "ok" },
    { seq: 3, event: "gate_started", task: "NEW", cmd: "build", attempt: 1, ts: "2026-12-01T14:56:00Z" },
  ];
  const active = { id: "id", task: "NEW", attempt: 1, status: "running" as const, position: 1, aheadCount: 0,
    aheadLabel: null, paused: false, queuedAt: "2026-12-01T14:55:00Z", startedAt: "2026-12-01T14:56:00Z", stage: "POS tests" };
  input.gateQueue = [active];
  const view = foldPanel(input).activity!;
  assert.equal(view.kind, "release");
  assert.match(view.headline, /Testing · POS tests/);
  assert.match(view.detail!, /11 min left in Gate/);
  input.gateQueue = [{ ...active, status: "queued", paused: true, startedAt: null }];
  assert.match(foldPanel(input).activity!.headline, /paused/i);
  input.gateQueue = [];
  input.ledgerEvents = [...input.ledgerEvents, { seq: 4, event: "gate_finished", task: "NEW", attempt: 1,
    ts: "2026-12-01T14:59:00Z", exit: 1, verdict: "red", note: "private failure" }];
  const error = foldPanel(input).activity!;
  assert.equal(error.tone, "error");
  assert.doesNotMatch(JSON.stringify(error), /private failure|Deploying/);
});

test("deployment evidence matches the published SHA and branch, never an earlier green deploy or a CI build", async () => {
  const { readDeployment } = await import("../plugin/server/release-progress.ts");
  const time = Date.parse("2026-12-01T14:55:00Z");
  const published = { branch: "uat", commit: "a".repeat(40), ts: new Date(time - 60000).toISOString() };
  const ok = { headBranch: "uat", headSha: "b".repeat(40), status: "completed", conclusion: "success", workflowName: "Deploy UAT",
    workflowDatabaseId: 12, databaseId: 19, createdAt: new Date(time - 1200000).toISOString(), updatedAt: new Date(time - 900000).toISOString() };
  const rows = [ok, { ...ok, headSha: published.commit, headBranch: "production" },
    { ...ok, headSha: published.commit, workflowName: "CI", workflowDatabaseId: 13 }];
  const read = () => readDeployment("/repo/app", published, time, async call => {
    assert.equal(call.command, "gh");
    assert.equal(call.args[0], "run");
    return Buffer.from(JSON.stringify(rows));
  });
  assert.equal(await read(), undefined);
  const active = { ...ok, headSha: published.commit, databaseId: 21, status: "in_progress", conclusion: "", createdAt: new Date(time - 60000).toISOString() };
  rows.push(active);
  const running = await read();
  assert.equal(running?.label, "Deploying");
  assert.match(running!.detail, /4 min left/);
  Object.assign(active, { status: "completed", conclusion: "failure" });
  assert.equal((await read())?.tone, "error");
  active.conclusion = "success";
  assert.equal((await read())?.label, "Deployment succeeded");
});

test("automatic checkpoints and short Git pushes notify scoped Desktop views and clear live state", async t => {
  const { onReleaseProgress, releaseProgress, trackRelease } = await import("../plugin/server/release-progress.ts");
  const { setProjectReleaseSettings } = await import("../plugin/server/core/project-settings.ts");
  const state = mkdtempSync(join(tmpdir(), "release-progress-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const slug = "app-123abc";
  setProjectReleaseSettings(state, slug, { mode: "auto", branch: "uat" });
  const phases: string[] = [];
  const current = () => releaseProgress(state, slug, state, [], Date.now());
  const off = onReleaseProgress(state, changed => {
    assert.equal(changed, slug);
    phases.push(current()?.live?.phase ?? "done");
  });
  t.after(off);
  await trackRelease(state, slug, async update => { update("Pushing branch"); });
  assert.deepEqual(phases, ["Verification", "Pushing branch", "done"]);
  assert.equal(current(), undefined);
  const active = releaseProgress(state, slug, state, [
    { seq: 1, ts: new Date().toISOString(), event: "gate_started", task: "release-check-123456789abc", attempt: 1, cmd: "build" },
  ], Date.now());
  assert.equal(active?.branch, "uat");
});
