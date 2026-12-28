/** A Project-owned integration checkout. The Owner checkout supplies Git objects only. */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { Factory } from "./factory.ts";
import { FactoryError } from "./errors.ts";
import { projectStateDir, resolveProject } from "./project.ts";
import { readReleaseSettings } from "./project-settings.ts";
import { pendingLandings, projectTask } from "./task-state.ts";

export interface IntegrationContext {
  stateDir: string;
  slug: string;
  root: string;
}
export interface IntegrationTarget {
  path: string;
  branch: string;
  head: string;
}
const options = {
  encoding: "utf8" as const,
  timeout: 30000,
  env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_MERGE_AUTOEDIT: "no" },
};
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { ...options, cwd, stdio: "pipe" }).trim();
}
function stop(reason: string): never {
  throw new FactoryError("merge-blocked", reason);
}
function includes(cwd: string, sha: string, tip = "HEAD") {
  try {
    git(cwd, "merge-base", "--is-ancestor", sha, tip);
    return true;
  } catch {
    return false;
  }
}
export function isIntegrated(target: IntegrationTarget, sha: string) {
  return includes(target.path, sha, target.head);
}
function location(c: IntegrationContext) {
  return join(projectStateDir(c.stateDir, c.slug), "integration", basename(c.root));
}
function prefix(c: IntegrationContext) {
  return "factory-integration/" + c.slug + "/";
}

export function integrationTarget(c: IntegrationContext): IntegrationTarget | undefined {
  const path = location(c);
  if (!existsSync(path)) return undefined;
  const project = resolveProject(path);
  const owner = resolveProject(c.root);
  if (
    !owner.ok ||
    !project.ok ||
    project.gitCommonDir !== owner.gitCommonDir ||
    realpathSync(path) !== project.root ||
    project.root === owner.root
  )
    stop("Integration checkout is not a linked worktree of this Project.");
  const ref = git(path, "branch", "--show-current");
  if (!ref.startsWith(prefix(c))) stop("Restore the managed integration branch before continuing.");
  return { path, branch: ref.slice(prefix(c).length), head: git(path, "rev-parse", "HEAD") };
}

export function ensureClean(path: string) {
  const status = git(path, "status", "--porcelain", "--untracked-files=normal");
  if (
    status ||
    ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"].some((name) =>
      existsSync(git(path, "rev-parse", "--path-format=absolute", "--git-path", name)),
    )
  ) {
    stop(`Resolve and commit the pending changes in ${path} before retrying. ${status.split("\n")[0] ?? ""}`);
  }
}

export async function remoteHead(c: IntegrationContext, branch: string) {
  git(c.root, "check-ref-format", "--branch", branch);
  if (!git(c.root, "remote").split("\n").includes("origin")) return undefined;
  const ref = "refs/heads/" + branch;
  const run = promisify(execFile);
  try {
    const result = await run("git", ["ls-remote", "--heads", "origin", ref], { ...options, cwd: c.root });
    const sha = result.stdout.trim().split(/\s/)[0];
    if (!sha) stop(`origin/${branch} is missing. Check the release branch.`);
    if (!/^[a-f0-9]{40,64}$/.test(sha)) stop("Invalid remote revision.");
    if (!includes(c.root, sha, sha)) {
      await run("git", ["fetch", "--no-tags", "--no-write-fetch-head", "origin", ref], { ...options, cwd: c.root });
      if (!includes(c.root, sha, sha)) stop("Remote changed during fetch. Retry integration.");
    }
    return sha;
  } catch (error) {
    if (error instanceof FactoryError) throw error;
    stop(`Cannot verify origin/${branch}. Check network and remote access before retrying.`);
  }
}

export async function checkUpstream(c: IntegrationContext, target: IntegrationTarget) {
  ensureClean(target.path);
  const upstream = await remoteHead(c, target.branch);
  if (upstream && !includes(target.path, upstream, target.head))
    stop(`origin/${target.branch} advanced. Prepare integration and verify the new HEAD.`);
  ensureClean(target.path);
  if (git(target.path, "rev-parse", "HEAD") !== target.head) stop("Integration changed during verification.");
}

export function pendingTips(factory: Factory, c: IntegrationContext) {
  return pendingLandings(factory.ledger.events, c.root).map((event) => {
    const state = projectTask(factory.ledger.eventsFor(event.task), event.task);
    const gate = state.currentAttempt?.gate;
    const spawn = state.history.findLast((e) => e.event === "spawn_dispatched");
    const worktree = factory.worktreeFor(event.task) ?? spawn?.worktree;
    if (!gate?.sha || gate.verdict !== "green" || !worktree || !existsSync(worktree))
      stop(`Missing proof or worktree for ${event.task}. Preserve its branch.`);
    ensureClean(worktree);
    const linked = resolveProject(worktree);
    const owner = resolveProject(c.root);
    if (
      !linked.ok ||
      !owner.ok ||
      linked.gitCommonDir !== owner.gitCommonDir ||
      linked.root === owner.root ||
      git(worktree, "branch", "--show-current") !== "factory/" + event.task
    )
      stop(`Invalid worktree binding for ${event.task}. Preserve its files.`);
    if (
      git(worktree, "rev-parse", "HEAD") !== gate.sha ||
      git(c.root, "rev-parse", "refs/heads/factory/" + event.task) !== gate.sha
    )
      stop(`${event.task} moved after verification. Review its worktree before recovery.`);
    return { task: event.task, attempt: event.attempt, sha: gate.sha };
  });
}

export async function prepareIntegration(c: IntegrationContext, factory: Factory): Promise<IntegrationTarget> {
  const tips = pendingTips(factory, c);
  let target = integrationTarget(c);
  const branch = readReleaseSettings(c.stateDir, c.slug).branch || target?.branch || git(c.root, "branch", "--show-current");
  if (!branch || (target && branch !== target.branch)) stop("Check the Project target branch before continuing.");
  if (target) ensureClean(target.path);
  const upstream = await remoteHead(c, branch);
  if (target) {
    ensureClean(target.path);
    if (integrationTarget(c)?.head !== target.head) stop("Integration changed during fetch. Retry preparation.");
  }
  if (!target) {
    const local = git(c.root, "branch", "--show-current") === branch ? git(c.root, "rev-parse", "HEAD") : undefined;
    // A private commit on the Owner branch must not silently enter a release.
    const base = upstream ?? local;
    // Fail closed if activating isolation would omit a prior verified landing.
    const landed = factory.ledger.events.findLast((e) => e.event === "attempt_accepted" && e.landing === "landed");
    if (landed?.event === "attempt_accepted" && base) {
      const prior = projectTask(factory.ledger.eventsFor(landed.task), landed.task).currentAttempt?.gate?.sha;
      if (!prior || !includes(c.root, prior, base)) stop("Review the unpublished local landing before activating integration.");
    }
    if (!base) stop("No local or remote base for integration.");
    const path = location(c);
    git(c.root, "worktree", "add", "-b", prefix(c) + branch, path, base);
    target = integrationTarget(c)!;
  }
  const { path } = target;
  // Collapse stacked approvals to their maximal tips. Never squash or select a side.
  const commits = [...new Set([...(upstream ? [upstream] : []), ...tips.map((t) => t.sha)])];
  for (const sha of commits) {
    if (includes(path, sha) || commits.some((other) => other !== sha && includes(path, sha, other))) continue;
    try {
      await promisify(execFile)("git", ["merge", "--no-edit", includes(path, "HEAD", sha) ? "--ff-only" : "--no-ff", sha], {
        ...options,
        cwd: path,
      });
    } catch {
      stop(
        `Merge stopped in ${path}. Inspect git status, resolve conflicts there and commit, then retry. Owner checkout unchanged.`,
      );
    }
  }
  ensureClean(path);
  return integrationTarget(c)!;
}

export function requireCheckpoint(factory: Factory, target: IntegrationTarget) {
  const events = factory.ledger.events;
  const gate = events.findLast(
    (e) => e.event === "gate_finished" && e.sha === target.head && factory.contractFor(e.task)?.gateTier === "checkpoint",
  );
  if (gate?.event !== "gate_finished" || gate.verdict !== "green")
    stop("A green checkpoint on the exact integration HEAD is required.");
  const state = projectTask(factory.ledger.eventsFor(gate.task), gate.task);
  if (state.closed || !state.currentAttempt?.reportComplete || state.currentAttempt.gate?.seq !== gate.seq)
    stop("Integration checkpoint is incomplete.");
  return { task: gate.task, attempt: gate.attempt };
}
