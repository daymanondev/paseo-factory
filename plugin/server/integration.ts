import { trackRelease } from "./release-progress.ts";
import { readReleaseRequest, readReleaseSettings } from "./core/project-settings.ts";
import { checkRepoReleaseIntegrity } from "./release.ts";
import { isReadOnlyPeerDisposition } from "./core/events.ts";
import { executeAcceptance } from "./commands.ts";
import { FactoryError } from "./core/errors.ts";
import type { Factory } from "./core/factory.ts";
import {
  checkUpstream,
  integrationTarget,
  isIntegrated,
  pendingTips,
  prepareIntegration,
  remoteHead,
  requireCheckpoint,
  type IntegrationContext,
} from "./core/integration.ts";
import { pendingLandings, projectTask } from "./core/task-state.ts";
import type { GateQueue } from "./gate-queue.ts";
import type { SurfaceDaemonApi } from "./surface-rpc.ts";

type RecoveryOptions = { daemon?: SurfaceDaemonApi; home?: string; queue?: GateQueue };
function guard(factory: Factory, c: IntegrationContext, options: RecoveryOptions) {
  const snap = options.queue?.snapshot();
  if (snap && [...snap.running, ...snap.queued].some((i) => i.projectSlug === c.slug))
    throw new FactoryError("gate-in-flight", "Wait for this Project's Gate before integrating.");
  for (const event of pendingLandings(factory.ledger.events)) {
    if (factory.contractFor(event.task)?.workspace !== c.root)
      throw new FactoryError("merge-blocked", "Resolve the original Project workspace binding before retrying.");
  }
}

export async function recoverIntegration(
  factory: Factory,
  c: IntegrationContext,
  options: RecoveryOptions,
  mode: "prepare" | "retry" = "retry",
) {
  guard(factory, c, options);
  const prepared = await prepareIntegration(c, factory);
  const tips = pendingTips(factory, c);
  const summary = `${prepared.path} · ${prepared.head} · ${tips.length} pending`;
  if (mode === "prepare") return summary;
  if (tips.some((t) => !isIntegrated(prepared, t.sha)))
    throw new FactoryError("merge-blocked", "Integration does not contain every pending task.");
  const covered = tips.some((t) => t.sha === prepared.head);
  const proof = covered ? undefined : requireCheckpoint(factory, prepared);
  await checkUpstream(c, prepared);
  guard(factory, c, options);
  // Preflight all approvals before removing any worktree. A crash can replay the suffix.
  for (const tip of tips) factory.validateAccept({ ...tip, authority: "owner" });
  for (const tip of tips) {
    const result = await executeAcceptance(
      factory,
      { task: tip.task, attempt: tip.attempt, accepted_by: "owner" },
      { authority: "owner", daemon: options.daemon, home: options.home },
    );
    if (result.landing !== "landed") throw new FactoryError("merge-blocked", result.landingNote ?? tip.task);
  }
  // A mechanical checkpoint has no Peer or task workspace to archive.
  if (
    proof &&
    factory.contractFor(proof.task)?.workspace === prepared.path &&
    !factory.ledger.eventsFor(proof.task).some((e) => e.event === "attempt_accepted")
  ) {
    await factory.accept({ ...proof, authority: "owner", accepted_by: "owner" });
  }
  return `Integrated ${tips.map((t) => t.task).join(", ") || "current checkpoint"} on ${prepared.head} in ${prepared.path}. Owner checkout unchanged.`;
}

export async function queueIntegrationCheck(
  factory: Factory,
  c: IntegrationContext,
  queue: GateQueue,
  gate: string,
  sha: string,
  release = false,
) {
  guard(factory, c, { queue });
  const target = integrationTarget(c);
  if (!target || target.head !== sha)
    throw new FactoryError("base-moved", "Prepare integration and specify its exact HEAD.");
  await checkUpstream(c, target);
  if (pendingTips(factory, c).some((t) => !isIntegrated(target, t.sha)))
    throw new FactoryError("merge-blocked", "Prepare all pending tips before running a checkpoint.");
  const task = (release ? "release-check-" : "integration-check-") + sha.slice(0, 12);
  if (factory.ledger.eventsFor(task).some((e) => e.event === "attempt_accepted"))
    throw new FactoryError("already-accepted", "This integration checkpoint has already settled.");
  factory.setContract({
    task,
    workspace: target.path,
    gate,
    gateTier: "checkpoint",
    base: sha,
    timeoutSeconds: 3600,
    by: release ? "lead" : "owner",
  });
  const admitted = await factory.admitClaim({ task, sha, mechanical: "lead_verify" });
  if (admitted.status !== "queued")
    throw new FactoryError("invalid-claim", "Could not enqueue integration checkpoint.");
  queue.enqueue({
    projectSlug: c.slug,
    task,
    attempt: admitted.attempt,
    sha,
    cmd: gate,
    cwd: target.path,
    logPath: admitted.logPath,
    timeoutMs: admitted.timeoutMs,
    mechanical: "lead_verify",
  });
  if (release)
    return `Queued ${task} #${admitted.attempt} on ${sha}. End your turn and wait for the verdict. No push or tag.`;
  return `Queued ${task} #${admitted.attempt} on ${sha}. Run integration retry after GREEN.`;
}

// Lead can replay an accepted checkpoint. No caller-supplied commands, version,
// release-intent consumption or branch publication on this path.
export async function releaseCheckpoint(factory: Factory, c: IntegrationContext, queue: GateQueue, sha: string) {
  const settings = readReleaseSettings(c.stateDir, c.slug);
  if (settings.mode === "off" || (settings.mode === "on-request" && !readReleaseRequest(c.stateDir, c.slug)))
    throw new FactoryError("release-not-granted", "An active release grant is required.");
  guard(factory, c, { queue });
  if (pendingLandings(factory.ledger.events).length)
    throw new FactoryError("merge-blocked", "Resolve pending approvals first.");
  const current = integrationTarget(c);
  if (!current || current.head !== sha)
    throw new FactoryError("base-moved", "Inspect the integration HEAD before requesting a checkpoint.");
  // Decline unpublished unreviewed local changes before synchronizing origin.
  const integrity = await checkRepoReleaseIntegrity({ factory, projectRoot: current.path });
  if (!integrity.ok) {
    // A fast-forward to the exact remote branch can include upstream code
    // beyond our last approval. Never exempt unpublished local revisions.
    if (integrity.code !== "head-not-accepted" || (await remoteHead(c, current.branch)) !== sha)
      throw new FactoryError(integrity.code, integrity.message);
  }
  const target = await trackRelease(c.stateDir, c.slug, (phase) => {
    phase("Merging");
    return prepareIntegration(c, factory);
  });
  if (target.head !== sha)
    throw new FactoryError(
      "base-moved",
      `Upstream changed. Review integration HEAD ${target.head} and request a checkpoint on that SHA.`,
    );
  const events = factory.ledger.events;
  const reset = events.findLastIndex((e) => (e.event as string) === "project_reset");
  for (let i = events.length - 1; i > reset; i--) {
    const event = events[i]!;
    if (event.event !== "attempt_accepted") continue;
    const state = projectTask(factory.ledger.eventsFor(event.task), event.task);
    const contract = state.contract;
    const proof = state.currentAttempt?.gate;
    if (
      contract?.gateTier !== "checkpoint" ||
      isReadOnlyPeerDisposition(contract.disposition) ||
      !state.settled ||
      !state.currentAttempt?.reportComplete ||
      !proof?.sha ||
      proof.verdict !== "green" ||
      proof.attempt !== event.attempt ||
      (contract.workspace !== c.root && contract.workspace !== target.path) ||
      !isIntegrated(target, proof.sha)
    )
      continue;
    if (proof.sha === sha) {
      requireCheckpoint(factory, target);
      return `Already GREEN at ${sha}. No Gate rerun or publication.`;
    }
    if (contract.artifact.trim() || contract.freshEyes || contract.watch || !contract.gate.trim())
      throw new FactoryError(
        "checkpoint-required",
        "This checkpoint requires task-specific evidence. Use Owner integration verification.",
      );
    return queueIntegrationCheck(factory, c, queue, contract.gate, sha, true);
  }
  throw new FactoryError(
    "checkpoint-required",
    "No accepted checkpoint recipe on this integration line. Use Owner integration verification.",
  );
}
