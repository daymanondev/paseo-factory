/** Shared acceptance execution. Entrances supply trusted caller authority
 * separately from the attribution carried by their transport codec.
 */
import { integrationTarget } from "./core/integration.ts";
import { blockingWatchSignals, createFactory, type AcceptInput, type Factory } from "./core/factory.ts";
import { readCorrelations } from "./core/correlations.ts";
import { isReadOnlyPeerDisposition, type LedgerEvent, type SpawnDispatched, type WatchWritten } from "./core/events.ts";
import { readLedgerEvents } from "./core/ledger-read.ts";
import { projectTask, type AcceptanceRole } from "./core/task-state.ts";
import type { SurfaceDaemonApi } from "./surface-rpc.ts";
import { cleanupDaemonWorkspacesAndProjectsViaWs } from "./daemon-cli.ts";
import { projectStateDir, readProjectRegistration, resolveProject, writeProjectRegistration } from "./core/project.ts";
import { clearPluginArchiveMarker, clearRevivablePeer, markPluginArchiveMarker } from "./core/revivable-seats.ts";
import { changedFiles, commitSeatMemoryOnRoot, deleteTaskWorktreeBranch, removeTaskWorktree, type LandingResult } from "./core/workspace.ts";
import { autoCommitStoreReleaseOutputsOnRoot } from "./store-release.ts";
import { inferRoleFromProviderId } from "./roles.ts";
import { boundTaskPeers, peerIsRunning } from "./task-peers.ts";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export async function executeAcceptance(
  factory: Factory,
  input: Omit<AcceptInput, "authority">,
  deps: {
    authority: AcceptanceRole;
    daemon?: SurfaceDaemonApi;
    home?: string;
    cleanup?: typeof cleanupDaemonWorkspacesAndProjectsViaWs;
    markPluginArchive?: (agentId: string) => void;
    clearPluginArchive?: (agentId: string) => void;
  },
) {
  return factory.history.runOperation(async () => {
    factory.validateAccept({ ...input, authority: deps.authority });
    const contract = factory.contractFor(input.task);
    const owner = contract && resolveProject(contract.workspace);
    const isolated = owner?.ok && integrationTarget({stateDir:factory.stateDir,slug:owner.slug,root:owner.root});
    if (!isolated && contract !== undefined && !isReadOnlyPeerDisposition(contract.disposition)) {
      let excludePaths: Set<string> | undefined;
      const attempt = projectTask(factory.ledger.events, input.task).attempts.find((a) => a.attempt === input.attempt);
      const claimedSha = attempt?.events.findLast((e) => e.event === "claim_reported")?.sha;
      if (contract.base !== undefined && claimedSha !== undefined) {
        const diff = await changedFiles(contract.workspace, contract.base, claimedSha);
        if (diff.ok) excludePaths = new Set(diff.files);
      }
      commitSeatMemoryOnRoot(contract.workspace, excludePaths);
      autoCommitStoreReleaseOutputsOnRoot(contract.workspace, {
        ...(deps.home !== undefined ? { paseoHome: deps.home } : {}),
        ...(excludePaths !== undefined ? { excludePaths } : {}),
      });
    }
    const event = await factory.accept({ ...input, authority: deps.authority });
    if (contract !== undefined) {
      const project = resolveProject(contract.workspace);
      if (project.ok) {
        try {
          clearRevivablePeer(factory.stateDir, project.slug, input.task);
        } catch {
          // ignore invalid task ids
        }
      }
    }
    if (event.landing !== "pending-conflict") {
      await archiveAcceptedTaskWorkspace(factory, deps.daemon, input.task, deps.home, deps.cleanup, {
        ...(deps.markPluginArchive !== undefined ? { markPluginArchive: deps.markPluginArchive } : {}),
        ...(deps.clearPluginArchive !== undefined ? { clearPluginArchive: deps.clearPluginArchive } : {}),
      });
    }
    return event;
  }, { newWork: true });
}

/**
 * The one acceptance sentence both reply surfaces print — the spool's accept
 * reply (the CLI's `factory accept`) and the surface's `factory.accept` RPC
 * (the UI's Accept). One wording, both doors; `landing` absent is the legacy
 * shared-checkout path (no landing ran).
 */
export function acceptanceSummary(input: { task: string; attempt: number; by: string; target?: string; landing?: LandingResult["landing"]; landingNote?: string }): string {
  return (
    `task ${input.task} accepted at attempt ${input.attempt} by ${input.by}` +
    (input.landing === "landed"
      ? " · landed into " + (input.target ?? "<project-root>")
      : input.landing === "pending-conflict"
        ? ` · landing pending-conflict: ${input.landingNote ?? "(no reason recorded)"} — branch factory/${input.task} is preserved`
        : "")
  );
}

/**
 * Automatic archive of an Accepted Task's Paseo workspace (v0.0.23, ADR 0015 §6):
 * looks up `taskWorkspaces[task]` in `<projectStateDir>/project.json`, calls
 * `daemon.workspaces?.archive(workspaceId)` best-effort, and removes the entry
 * from `taskWorkspaces`. Since v0.0.27 (ADR 0017 §4) it also sweeps the
 * daemon's own records over the WebSocket (`archive_workspace_request` /
 * `project.remove.request` via `cleanupDaemonWorkspacesAndProjectsViaWs`) for
 * workspaces and projects rooted under `<projectStateDir>/worktrees/` or
 * missing on disk, so the accepted Task's worktree leaves no broken project
 * entry in Paseo Desktop. The daemon `home` targets the sweep (the caller's
 * `deps.home`; the spool's legacy 3-arg call falls back to `PASEO_HOME`).
 */
export async function archiveAcceptedTaskWorkspace(
  factory: Factory,
  daemon: SurfaceDaemonApi | undefined,
  task: string,
  home?: string,
  cleanup: typeof cleanupDaemonWorkspacesAndProjectsViaWs = cleanupDaemonWorkspacesAndProjectsViaWs,
  archiveMarkers?: {
    markPluginArchive?: (agentId: string) => void;
    clearPluginArchive?: (agentId: string) => void;
  },
): Promise<void> {
  const contract = factory.contractFor(task);
  if (contract === undefined) return;
  const project = resolveProject(contract.workspace);
  if (!project.ok) return;
  try {
    clearRevivablePeer(factory.stateDir, project.slug, task);
  } catch {
    // ignore invalid task ids
  }
  if (daemon?.agents?.ref !== undefined && typeof daemon.agents.list === "function") {
    try {
      const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
      const live = page.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
      const peers = boundTaskPeers({
        stateDir: factory.stateDir,
        slug: project.slug,
        task,
        events: factory.ledger.events,
        live,
      });
      for (const peer of peers) {
        archiveMarkers?.markPluginArchive?.(peer.id);
        markPluginArchiveMarker(factory.stateDir, peer.id);
        try {
          await daemon.agents.ref(peer.id).archive();
        } catch {
          archiveMarkers?.clearPluginArchive?.(peer.id);
          clearPluginArchiveMarker(factory.stateDir, peer.id);
          // best-effort archive
        }
      }
    } catch {
      // best-effort peer archive
    }
  }
  const worktreesDir = join(projectStateDir(factory.stateDir, project.slug), "worktrees");
  const targetWorktreePath = join(worktreesDir, task);
  const reg = readProjectRegistration(factory.stateDir, project.slug);
  const workspaceId = reg?.taskWorkspaces?.[task];
  if (workspaceId !== undefined) {
    if (daemon?.workspaces?.archive !== undefined) {
      try {
        await daemon.workspaces.archive(workspaceId);
      } catch {
        // best-effort archive
      }
    }
    writeProjectRegistration(factory.stateDir, project.slug, {
      root: project.root,
      taskWorkspaces: { [task]: null },
    });
    // The daemon-record sweep (v0.0.27; v0.0.31's safe rules, ADR 0017 §4):
    // best-effort, never blocks the accept. The accepted task's worktree is the
    // ONE explicitly retired target — sibling worktree workspaces whose
    // directories still exist on disk (parallel Tasks with live Peers) are
    // never archived.
    try {
      await cleanup(home ?? process.env.PASEO_HOME, { worktreesDir, targetWorktreePath });
    } catch {
      // best-effort sweep
    }
  }
  try {
    if (existsSync(targetWorktreePath) && !existsSync(join(targetWorktreePath, ".git"))) {
      rmSync(targetWorktreePath, { recursive: true, force: true });
    }
  } catch {
    // best-effort empty stub cleanup
  }
}

/** Removes a read-only Task's worktree and empty `factory/<task>` branch post-reply (ADR 0081). */
export async function cleanupReadOnlyTaskWorktree(factory: Factory, task: string, explicitWorktree?: string): Promise<void> {
  const contract = factory.contractFor(task);
  if (contract === undefined || !isReadOnlyPeerDisposition(contract.disposition)) return;
  const worktree =
    explicitWorktree ??
    factory.worktreeFor(task) ??
    factory.ledger
      .eventsFor(task)
      .findLast(
        (e): e is SpawnDispatched =>
          e.event === "spawn_dispatched" && typeof e.worktree === "string" && e.worktree !== "",
      )?.worktree;
  if (worktree === undefined) return;
  await removeTaskWorktree(contract.workspace, worktree);
  await deleteTaskWorktreeBranch(contract.workspace, task);
}

interface SweepTarget {
  kind: "closed" | "accepted" | "read-only-ready";
  isReadOnly: boolean;
  attempt?: number;
}

function sweepTargetsForProject(events: readonly LedgerEvent[]): Map<string, SweepTarget> {
  const resetIdx = events.findLastIndex((e) => (e as { event: string }).event === "project_reset");
  const active = resetIdx === -1 ? events : events.slice(resetIdx + 1);
  const byTask = new Map<string, LedgerEvent[]>();
  for (const evt of active) {
    if (!("task" in evt) || typeof evt.task !== "string" || evt.task === "") continue;
    let list = byTask.get(evt.task);
    if (list === undefined) {
      list = [];
      byTask.set(evt.task, list);
    }
    list.push(evt);
  }
  const targets = new Map<string, SweepTarget>();
  for (const [task, history] of byTask) {
    const projected = projectTask(history, task);
    const isReadOnly = projected.contract !== undefined && isReadOnlyPeerDisposition(projected.contract.disposition);
    if (projected.status === "closed") {
      targets.set(task, { kind: "closed", isReadOnly });
    } else if (projected.status === "accepted" && !projected.pendingLanding) {
      targets.set(task, { kind: "accepted", isReadOnly });
    } else if (
      projected.status === "ready-to-accept" &&
      isReadOnly &&
      !projected.needsHuman &&
      projected.currentAttempt !== undefined
    ) {
      const watch = projected.currentAttempt.events.findLast(
        (e): e is WatchWritten => e.event === "watch_written" && e.attempt === projected.currentAttempt!.attempt,
      );
      if (blockingWatchSignals(watch).length === 0) {
        targets.set(task, { kind: "read-only-ready", isReadOnly: true, attempt: projected.currentAttempt.attempt });
      }
    }
  }
  return targets;
}

/**
 * Returns every Task in `events` that is definitively settled (`closed`, or
 * `accepted` with `landing !== "pending-conflict"`). Open, running, and
 * `pending-conflict` Tasks are excluded.
 */
export function settledTasksForSweep(events: readonly LedgerEvent[]): Map<string, "closed" | "accepted"> {
  const settled = new Map<string, "closed" | "accepted">();
  for (const [task, target] of sweepTargetsForProject(events)) {
    if (target.kind === "closed" || target.kind === "accepted") {
      settled.set(task, target.kind);
    }
  }
  return settled;
}

/**
 * Idempotent self-heal sweep for settled Tasks (`closed`, `accepted` without
 * `pending-conflict`, and historical unblocked `ready-to-accept` read-only Tasks
 * per ADR 0081): auto-settles eligible read-only Tasks (`accepted_by: "system"`),
 * archives unarchived non-running Peers, prunes stale `taskWorkspaces` keys from
 * `project.json`, removes leftover worktrees under `<projectStateDir>/worktrees/<task>`
 * (plus empty `factory/<task>` branches on closed/read-only Tasks), and sweeps
 * orphaned daemon workspace records. Never touches running/initializing Peers,
 * Supervisors, Leads, Watch soft-blocked Tasks, or unsettled/`pending-conflict`
 * engineer Tasks.
 */
export async function sweepSettledTaskArtifacts(input: {
  stateDir: string;
  slug: string;
  root: string;
  factory?: Factory;
  daemon?: SurfaceDaemonApi;
  home?: string;
  cleanup?: typeof cleanupDaemonWorkspacesAndProjectsViaWs;
  markPluginArchive?: (agentId: string) => void;
  clearPluginArchive?: (agentId: string) => void;
  log?: (msg: string) => void;
}): Promise<{ archivedPeerIds: string[]; prunedTasks: string[]; removedWorktrees: string[]; autoSettledTasks: string[] }> {
  const empty = { archivedPeerIds: [], prunedTasks: [], removedWorktrees: [], autoSettledTasks: [] };
  const ledgerPath = join(projectStateDir(input.stateDir, input.slug), "ledger.jsonl");
  const read = input.factory !== undefined ? { events: input.factory.ledger.events } : readLedgerEvents(ledgerPath);
  if (!("events" in read) || read.events === undefined || read.events.length === 0) return empty;
  const events = read.events;
  const targets = sweepTargetsForProject(events);
  if (targets.size === 0) return empty;

  const reg = readProjectRegistration(input.stateDir, input.slug);
  const worktreesDir = join(projectStateDir(input.stateDir, input.slug), "worktrees");

  const candidateTasks = new Set<string>();
  for (const [task, target] of targets) {
    if (target.kind === "read-only-ready") candidateTasks.add(task);
  }
  for (const task of Object.keys(reg?.taskWorkspaces ?? {})) {
    if (targets.has(task)) candidateTasks.add(task);
  }
  if (existsSync(worktreesDir)) {
    try {
      for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
        if (entry.isDirectory() && targets.has(entry.name)) {
          candidateTasks.add(entry.name);
        }
      }
    } catch {
      // best-effort worktree scan
    }
  }

  let liveAgents: Awaited<ReturnType<NonNullable<SurfaceDaemonApi["agents"]>["list"]>>["entries"][number]["agent"][] = [];
  if (input.daemon?.agents?.ref !== undefined && typeof input.daemon.agents.list === "function") {
    try {
      const page = await input.daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
      liveAgents = page.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
    } catch {
      liveAgents = [];
    }
  }

  if (liveAgents.length > 0) {
    const liveNonSeatIds = new Set<string>();
    const prefix = `${worktreesDir}/`;
    for (const agent of liveAgents) {
      const role = agent.labels?.seat ?? inferRoleFromProviderId(agent.provider);
      if (role === "supervisor" || role === "lead") continue;
      if (agent.labels?.project !== undefined && agent.labels.project !== input.slug) continue;
      liveNonSeatIds.add(agent.id);
      const labelTask = agent.labels?.task;
      if (typeof labelTask === "string" && targets.has(labelTask)) {
        candidateTasks.add(labelTask);
      }
      if (typeof agent.cwd === "string" && agent.cwd.startsWith(prefix)) {
        const rest = agent.cwd.slice(prefix.length);
        const taskSeg = rest.split("/")[0];
        if (taskSeg && targets.has(taskSeg)) candidateTasks.add(taskSeg);
      }
    }
    if (liveNonSeatIds.size > 0) {
      for (const rec of readCorrelations(input.stateDir)) {
        if (
          rec.role === "agent" &&
          rec.projectSlug === input.slug &&
          rec.task !== undefined &&
          rec.agentId !== undefined &&
          targets.has(rec.task) &&
          liveNonSeatIds.has(rec.agentId)
        ) {
          candidateTasks.add(rec.task);
        }
      }
    }
  }

  if (candidateTasks.size === 0) return empty;

  const archivedPeerIds: string[] = [];
  const prunedTasks: string[] = [];
  const removedWorktrees: string[] = [];
  const autoSettledTasks: string[] = [];
  const taskWorkspacesPatch: Record<string, null> = {};
  const rootExists = existsSync(input.root);
  let ownedFactory: Factory | undefined;
  const resolveSweepFactory = (): Factory => {
    if (input.factory !== undefined) return input.factory;
    ownedFactory ??= createFactory({ stateDir: input.stateDir, projectSlug: input.slug });
    return ownedFactory;
  };

  try {
    for (const task of candidateTasks) {
      const target = targets.get(task);
      if (target === undefined) continue;

      const peers =
        liveAgents.length > 0
          ? boundTaskPeers({
              stateDir: input.stateDir,
              slug: input.slug,
              task,
              events,
              live: liveAgents,
            })
          : [];
      if (peers.some((peer) => peerIsRunning(peer))) {
        continue;
      }

      if (target.kind === "read-only-ready") {
        if (target.attempt === undefined) continue;
        try {
          await resolveSweepFactory().accept({
            task,
            attempt: target.attempt,
            accepted_by: "system",
            authority: "lead",
            skipWorktreeCleanup: true,
          });
          autoSettledTasks.push(task);
        } catch {
          continue;
        }
      }

      try {
        clearRevivablePeer(input.stateDir, input.slug, task);
      } catch {
        // ignore invalid task ids
      }

      for (const peer of peers) {
        if (input.daemon?.agents?.ref === undefined) continue;
        input.markPluginArchive?.(peer.id);
        markPluginArchiveMarker(input.stateDir, peer.id);
        try {
          await input.daemon.agents.ref(peer.id).archive();
          archivedPeerIds.push(peer.id);
        } catch {
          input.clearPluginArchive?.(peer.id);
          clearPluginArchiveMarker(input.stateDir, peer.id);
          // best-effort archive
        }
      }

      const wsId = reg?.taskWorkspaces?.[task];
      if (wsId !== undefined) {
        if (input.daemon?.workspaces?.archive !== undefined) {
          try {
            await input.daemon.workspaces.archive(wsId);
          } catch {
            // best-effort archive
          }
        }
        taskWorkspacesPatch[task] = null;
        prunedTasks.push(task);
      }

      const worktreePath = join(worktreesDir, task);
      if (existsSync(worktreePath)) {
        try {
          if (rootExists) {
            await removeTaskWorktree(input.root, worktreePath);
            if (target.kind === "closed" || target.isReadOnly) {
              await deleteTaskWorktreeBranch(input.root, task);
            }
          } else {
            rmSync(worktreePath, { recursive: true, force: true });
          }
          removedWorktrees.push(task);
        } catch {
          // best-effort worktree removal
        }
      } else if (rootExists && (target.kind === "closed" || target.isReadOnly)) {
        try {
          await deleteTaskWorktreeBranch(input.root, task);
        } catch {
          // best-effort branch cleanup
        }
      }
    }
  } finally {
    if (ownedFactory !== undefined) {
      await ownedFactory.history.stop();
    }
  }

  if (prunedTasks.length > 0) {
    try {
      writeProjectRegistration(input.stateDir, input.slug, {
        root: reg?.root ?? input.root,
        taskWorkspaces: taskWorkspacesPatch,
      });
    } catch {
      // best-effort registration prune
    }
  }

  if (prunedTasks.length > 0 || removedWorktrees.length > 0) {
    try {
      await (input.cleanup ?? cleanupDaemonWorkspacesAndProjectsViaWs)(input.home ?? process.env.PASEO_HOME, {
        worktreesDir,
      });
    } catch {
      // best-effort daemon workspace sweep
    }
  }

  if (autoSettledTasks.length > 0 || archivedPeerIds.length > 0 || prunedTasks.length > 0 || removedWorktrees.length > 0) {
    input.log?.(
      `${input.slug}: settled-task sweep auto-settled ${autoSettledTasks.length} read-only task(s), archived ${archivedPeerIds.length} peer(s), pruned ${prunedTasks.length} taskWorkspace(s), removed ${removedWorktrees.length} worktree(s)`,
    );
  }
  return { archivedPeerIds, prunedTasks, removedWorktrees, autoSettledTasks };
}

