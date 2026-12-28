import { builtinVaultRunner, type VaultRunner } from "./core/vault-transport.ts";
import type { PanelGateQueueEntry, ProjectActivityView } from "../shared/view.ts";
import type { LedgerEvent } from "./core/events.ts";
import { pendingLandings } from "./core/task-state.ts";
import { readReleaseRequest, readReleaseSettings } from "./core/project-settings.ts";

type Phase = "Verification" | "Merging" | "Tagging" | "Pushing branch" | "Pushing tag" | "Publishing GitHub release";
type Live = { phase: Phase; since: string };
export type ReleaseProgress = {
  branch: string;
  requestedAt?: string;
  live?: Live;
  deployment?: { label: string; detail: string; tone: ProjectActivityView["tone"]; since: string };
};
const running = new Map<string, Live>();
const key = (state: string, slug: string) => state + "\0" + slug;

const listeners = new Map<string, Set<(slug: string) => void>>();
export function onReleaseProgress(state: string, listener: (slug: string) => void) {
  const group = listeners.get(state) ?? new Set<(slug: string) => void>();
  listeners.set(state, group);
  group.add(listener);
  return () => {
    group.delete(listener);
    if (group.size === 0) listeners.delete(state);
  };
}

function changed(state: string, slug: string) {
  for (const listener of listeners.get(state) ?? []) {
    try {
      listener(slug);
    } catch {
      /* View refresh must never interrupt publishing. */
    }
  }
}

// Short-lived operations belong to the single writer. Never persist a
// "pushing" flag that could outlive the daemon after a crash.
export async function trackRelease<T>(state: string, slug: string, body: (phase: (p: Phase) => void) => Promise<T>) {
  const id = key(state, slug);
  const update = (phase: Phase) => {
    running.set(id, { phase, since: new Date().toISOString() });
    changed(state, slug);
  };
  update("Verification");
  try {
    return await body(update);
  } finally {
    running.delete(id);
    changed(state, slug);
  }
}

export function releaseProgress(
  state: string,
  slug: string,
  root: string,
  events: readonly LedgerEvent[],
  now: number,
  runner = builtinVaultRunner,
): ReleaseProgress | undefined {
  try {
    const live = running.get(key(state, slug));
    let requestedAt = readReleaseRequest(state, slug)?.requestedAt;
    if (!requestedAt && !live) {
      const check = events.findLast(
        (e) =>
          "task" in e &&
          typeof e.task === "string" &&
          e.task.startsWith("release-check-") &&
          ["gate_started", "gate_queued", "gate_finished", "task_closed"].includes(e.event),
      );
      if (check?.event === "gate_started" || check?.event === "gate_queued") requestedAt = check.ts;
      else return recentDeployment(state, slug, root, events, now, runner);
    }
    if (!requestedAt && live?.phase === "Merging" && readReleaseSettings(state, slug).mode !== "auto") return;
    const settings = readReleaseSettings(state, slug);
    if (settings.mode === "off") return;
    return { requestedAt, live, branch: settings.branch || "GitHub" };
  } catch {
    return;
  }
}

function estimate(events: readonly LedgerEvent[], entry: PanelGateQueueEntry, now: number) {
  const start = events.findLast(
    (e) => e.event === "gate_started" && e.task === entry.task && e.attempt === entry.attempt,
  );
  if (start?.event !== "gate_started" || !entry.startedAt) return "Timing unavailable";
  const samples: number[] = [];
  const checkpoints: number[] = [];
  const tiers = new Set<string>();
  const checkpointStarts = new Map<string, number>();
  const starts = new Map<string, number>();
  for (const e of events) {
    if (e.event === "contract_set") {
      if (e.gateTier === "checkpoint") tiers.add(e.task);
      else tiers.delete(e.task);
    } else if (e.event === "gate_started") {
      const id = e.task + "/" + e.attempt;
      if (tiers.has(e.task)) checkpointStarts.set(id, Date.parse(e.ts));
      else checkpointStarts.delete(id);
      if (e.cmd === start.cmd) starts.set(id, Date.parse(e.ts));
      else starts.delete(id);
    } else if (e.event === "gate_finished" && e.verdict === "green" && !e.note.startsWith("Reused checkpoint")) {
      const checkpoint = checkpointStarts.get(e.task + "/" + e.attempt);
      if (checkpoint !== undefined && Date.parse(e.ts) > checkpoint) checkpoints.push(Date.parse(e.ts) - checkpoint);
      const began = starts.get(e.task + "/" + e.attempt);
      if (began !== undefined && Date.parse(e.ts) > began) samples.push(Date.parse(e.ts) - began);
    }
  }
  const fallback = !samples.length && tiers.has(entry.task) && checkpoints.length > 0;
  if (!samples.length && !fallback) return "No matching Gate history";
  const recent = (fallback ? checkpoints : samples).slice(-5).sort((a, b) => a - b);
  const remaining = recent[Math.floor(recent.length / 2)]! - (now - Date.parse(entry.startedAt));
  return remaining <= 0
    ? "Past the typical Gate duration"
    : "about " + Math.ceil(remaining / 60000) + " min left in Gate" + (fallback ? " (prior checkpoints)" : "");
}

export function foldReleaseProgress(
  progress: ReleaseProgress,
  events: readonly LedgerEvent[],
  queue: readonly PanelGateQueueEntry[],
  now: number,
): ProjectActivityView {
  const { requestedAt, live, deployment } = progress;
  const row = (
    headline: string,
    detail: string,
    tone: ProjectActivityView["tone"] = "normal",
    since = requestedAt,
  ): ProjectActivityView => ({
    kind: "release",
    headline,
    detail,
    tone,
    sinceAt: since ?? null,
    updatedAt: since ?? null,
    badgeLabel: "Release · " + progress.branch,
  });
  if (live) return row(live.phase, "GitHub release in progress", "normal", live.since);
  if (deployment) return row(deployment.label, deployment.detail, deployment.tone, deployment.since);
  const gate = queue.find((q) => q.status === "running") ?? queue[0];
  if (gate) {
    if (gate.status === "queued")
      return row(
        gate.paused ? "Gate paused" : "Gate queued",
        gate.task + " · position " + gate.position,
        "waiting",
        gate.queuedAt,
      );
    const stage = gate.stage ?? "Gate";
    const phase = /tests/i.test(stage) ? "Testing" : "Verification";
    return row(
      phase + " · " + stage,
      gate.task + " · " + estimate(events, gate, now),
      "normal",
      gate.startedAt ?? gate.queuedAt,
    );
  }
  if (pendingLandings(events).length)
    return row("Merge blocked", "Resolve pending approvals before release", "waiting");
  const latest = events.findLast(
    (e) =>
      Date.parse(e.ts) >= Date.parse(requestedAt ?? "") &&
      ["contract_set", "gate_finished", "attempt_accepted", "release_failed", "task_closed"].includes(e.event),
  );
  if (latest?.event === "release_failed")
    return row("Release failed", latest.step + " · " + latest.code, "error", latest.ts);
  if (latest?.event === "gate_finished") {
    if (latest.verdict === "red") return row("Gate failed", latest.task + " · review the report", "error", latest.ts);
    return row(
      "Awaiting review",
      latest.task + (latest.note.startsWith("Reused checkpoint") ? " · reused checkpoint" : " · Gate green"),
      "waiting",
      latest.ts,
    );
  }
  if (latest?.event === "attempt_accepted")
    return row("Verification", latest.task + " accepted · awaiting release", "waiting", latest.ts);
  return row("Verification", "Release requested · awaiting checkpoint", "waiting");
}

type Published = { branch: string; commit: string; ts: string };
type Deployment = NonNullable<ReleaseProgress["deployment"]>;
const deployments = new Map<string, { sha: string; checked: number; pending: boolean; value?: Deployment }>();

// Background-only, one probe per Project at a time. Never poll from a render
// or trust arbitrary display titles, URLs or stderr as UI content.
function recentDeployment(
  state: string,
  slug: string,
  root: string,
  events: readonly LedgerEvent[],
  now: number,
  runner: VaultRunner,
) {
  const id = key(state, slug);
  const event = events.findLast((e) => e.event === "release_published" || e.event === "release_failed");
  if (
    event?.event !== "release_published" ||
    !Number.isFinite(Date.parse(event.ts)) ||
    now - Date.parse(event.ts) > 3600000
  ) {
    deployments.delete(id);
    return;
  }
  const prev = deployments.get(id);
  const last = prev?.sha === event.commit + "/" + event.branch ? prev : undefined;
  if (!last || (!last.pending && now - last.checked >= 30000)) {
    const record = { sha: event.commit + "/" + event.branch, checked: now, pending: true, value: last?.value };
    deployments.set(id, record);
    void readDeployment(root, event, now, runner)
      .then((value) => {
        record.value = value;
      })
      .catch(() => {
        record.value = undefined;
      })
      .finally(() => {
        record.pending = false;
        if (deployments.get(id) === record && JSON.stringify(record.value) !== JSON.stringify(last?.value)) {
          changed(state, slug);
        }
      });
  }
  const deployment = last?.value;
  if (!deployment) return;
  return { branch: event.branch, deployment };
}

export async function readDeployment(
  root: string,
  release: Published,
  now: number,
  runner: VaultRunner,
): Promise<Deployment | undefined> {
  const json = await runner({
    command: "gh",
    cwd: root,
    args: [
      "run",
      "list",
      "--event",
      "push",
      "--branch",
      release.branch,
      "--limit",
      "30",
      "--json",
      "headBranch,headSha,workflowName,workflowDatabaseId,databaseId,createdAt,updatedAt,status,conclusion",
    ],
  });
  const rows: unknown = JSON.parse(json.toString("utf8"));
  if (!Array.isArray(rows)) return;
  const deploys = rows.filter(
    (r) =>
      r?.headBranch === release.branch &&
      Number.isSafeInteger(r.databaseId) &&
      Number.isSafeInteger(r.workflowDatabaseId) &&
      typeof r.workflowName === "string" &&
      /\bdeploy(?:ment)?\b/i.test(r.workflowName) &&
      Number.isFinite(Date.parse(r.createdAt)),
  );
  const matches = deploys.filter((r) => r.headSha === release.commit);
  if (!matches.length) return;
  // Multiple deploy workflows must all succeed. Select the newest run per workflow.
  const latest = matches.filter(
    (row, i) => matches.findIndex((r) => r.workflowDatabaseId === row.workflowDatabaseId) === i,
  );
  const run =
    latest.find((r) => r.status === "completed" && r.conclusion !== "success") ??
    latest.find((r) => r.status !== "completed") ??
    latest[0]!;
  const since = new Date(Date.parse(run.createdAt)).toISOString();
  const info = "GitHub Actions #" + run.databaseId + " · " + release.commit.slice(0, 8);
  if (run.status === "completed") {
    if (run.conclusion === "success") return { label: "Deployment succeeded", tone: "normal", detail: info, since };
    if (run.conclusion === "skipped") return { label: "Deployment skipped", tone: "waiting", detail: info, since };
    return { label: "Deployment did not complete", tone: "error", detail: info, since };
  }
  if (run.status !== "in_progress") return { label: "Deployment waiting", tone: "waiting", detail: info, since };
  const durations = deploys
    .filter(
      (r) =>
        r.workflowDatabaseId === run.workflowDatabaseId &&
        r.headSha !== release.commit &&
        r.status === "completed" &&
        r.conclusion === "success",
    )
    .map((r) => Date.parse(r.updatedAt) - Date.parse(r.createdAt))
    .filter((n) => n > 0)
    .slice(0, 5)
    .sort((a, b) => a - b);
  const median = durations[Math.floor(durations.length / 2)];
  const minutes = median && Math.ceil((median - (now - Date.parse(since))) / 60000);
  const eta =
    minutes === undefined ? "" : minutes > 0 ? " · about " + minutes + " min left" : " · past typical duration";
  return { label: "Deploying", tone: "normal", detail: info + eta, since };
}
