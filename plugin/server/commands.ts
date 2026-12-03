/** Shared acceptance execution. Entrances supply trusted caller authority
 * separately from the attribution carried by their transport codec.
 */
import type { AcceptInput, Factory } from "./core/factory.ts";
import { readCorrelations } from "./core/correlations.ts";
import type { LedgerEvent } from "./core/events.ts";
import { readLedgerEvents } from "./core/ledger-read.ts";
import { projectTask, type AcceptanceRole } from "./core/task-state.ts";
import type { SurfaceDaemonApi } from "./surface-rpc.ts";
import { cleanupDaemonWorkspacesAndProjectsViaWs } from "./daemon-cli.ts";
import { projectStateDir, readProjectRegistration, resolveProject, writeProjectRegistration } from "./core/project.ts";
import { changedFiles, commitSeatMemoryOnRoot, deleteTaskWorktreeBranch, removeTaskWorktree, type LandingResult } from "./core/workspace.ts";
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
  },
) {
  return factory.history.runOperation(async () => {
    factory.validateAccept({ ...input, authority: deps.authority });
    const contract = factory.contractFor(input.task);
    if (contract !== undefined) {
      let excludePaths: Set<string> | undefined;
      const attempt = projectTask(factory.ledger.events, input.task).attempts.find((a) => a.attempt === input.attempt);
      const claimedSha = attempt?.events.findLast((e) => e.event === "claim_reported")?.sha;
      if (contract.base !== undefined && claimedSha !== undefined) {
        const diff = await changedFiles(contract.workspace, contract.base, claimedSha);
        if (diff.ok) excludePaths = new Set(diff.files);
      }
      commitSeatMemoryOnRoot(contract.workspace, excludePaths);
    }
    const event = await factory.accept({ ...input, authority: deps.authority });
    if (event.landing !== "pending-conflict") {
      await archiveAcceptedTaskWorkspace(factory, deps.daemon, input.task, deps.home, deps.cleanup);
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
export function acceptanceSummary(input: { task: string; attempt: number; by: string; landing?: LandingResult["landing"]; landingNote?: string }): string {
  return (
    `task ${input.task} accepted at attempt ${input.attempt} by ${input.by}` +
    (input.landing === "landed"
      ? " · landed into <project-root>"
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
): Promise<void> {
  const contract = factory.contractFor(task);
  if (contract === undefined) return;
  const project = resolveProject(contract.workspace);
  if (!project.ok) return;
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
        try {
          await daemon.agents.ref(peer.id).archive();
        } catch {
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

/**
 * Returns every Task in `events` that is definitively settled (`closed`, or
 * `accepted` with `landing !== "pending-conflict"`). Open, running, and
 * `pending-conflict` Tasks are excluded.
 */
export function settledTasksForSweep(events: readonly LedgerEvent[]): Map<string, "closed" | "accepted"> {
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
  const settled = new Map<string, "closed" | "accepted">();
  for (const [task, history] of byTask) {
    const projected = projectTask(history, task);
    if (projected.status === "closed") {
      settled.set(task, "closed");
    } else if (projected.status === "accepted" && !projected.pendingLanding) {
      settled.set(task, "accepted");
    }
  }
  return settled;
}

/**
 * Idempotent self-heal sweep for settled Tasks (`closed` or `accepted` without
 * `pending-conflict`): archives unarchived non-running Peers, prunes stale
 * `taskWorkspaces` keys from `project.json`, removes leftover worktrees under
 * `<projectStateDir>/worktrees/<task>`, and sweeps orphaned daemon workspace
 * records. Never touches running/initializing Peers, Supervisors, Leads, or
 * unsettled/`pending-conflict` Tasks.
 */
export async function sweepSettledTaskArtifacts(input: {
  stateDir: string;
  slug: string;
  root: string;
  daemon?: SurfaceDaemonApi;
  home?: string;
  cleanup?: typeof cleanupDaemonWorkspacesAndProjectsViaWs;
  log?: (msg: string) => void;
}): Promise<{ archivedPeerIds: string[]; prunedTasks: string[]; removedWorktrees: string[] }> {
  const empty = { archivedPeerIds: [], prunedTasks: [], removedWorktrees: [] };
  const ledgerPath = join(projectStateDir(input.stateDir, input.slug), "ledger.jsonl");
  const read = readLedgerEvents(ledgerPath);
  if (!("events" in read) || read.events === undefined || read.events.length === 0) return empty;
  const events = read.events;
  const settled = settledTasksForSweep(events);
  if (settled.size === 0) return empty;

  const reg = readProjectRegistration(input.stateDir, input.slug);
  const worktreesDir = join(projectStateDir(input.stateDir, input.slug), "worktrees");

  const candidateTasks = new Set<string>();
  for (const task of Object.keys(reg?.taskWorkspaces ?? {})) {
    if (settled.has(task)) candidateTasks.add(task);
  }
  if (existsSync(worktreesDir)) {
    try {
      for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
        if (entry.isDirectory() && settled.has(entry.name)) {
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
      if (typeof labelTask === "string" && settled.has(labelTask)) {
        candidateTasks.add(labelTask);
      }
      if (typeof agent.cwd === "string" && agent.cwd.startsWith(prefix)) {
        const rest = agent.cwd.slice(prefix.length);
        const taskSeg = rest.split("/")[0];
        if (taskSeg && settled.has(taskSeg)) candidateTasks.add(taskSeg);
      }
    }
    if (liveNonSeatIds.size > 0) {
      for (const rec of readCorrelations(input.stateDir)) {
        if (
          rec.role === "agent" &&
          rec.projectSlug === input.slug &&
          rec.task !== undefined &&
          rec.agentId !== undefined &&
          settled.has(rec.task) &&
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
  const taskWorkspacesPatch: Record<string, null> = {};
  const rootExists = existsSync(input.root);

  for (const task of candidateTasks) {
    const settlement = settled.get(task);
    if (settlement === undefined) continue;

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
    for (const peer of peers) {
      if (input.daemon?.agents?.ref === undefined) continue;
      try {
        await input.daemon.agents.ref(peer.id).archive();
        archivedPeerIds.push(peer.id);
      } catch {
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
          if (settlement === "closed") {
            await deleteTaskWorktreeBranch(input.root, task);
          }
        } else {
          rmSync(worktreePath, { recursive: true, force: true });
        }
        removedWorktrees.push(task);
      } catch {
        // best-effort worktree removal
      }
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

  if (archivedPeerIds.length > 0 || prunedTasks.length > 0 || removedWorktrees.length > 0) {
    input.log?.(
      `${input.slug}: settled-task sweep archived ${archivedPeerIds.length} peer(s), pruned ${prunedTasks.length} taskWorkspace(s), removed ${removedWorktrees.length} worktree(s)`,
    );
  }
  return { archivedPeerIds, prunedTasks, removedWorktrees };
}

