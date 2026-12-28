import { executeAcceptance } from "./commands.ts";
import { FactoryError } from "./core/errors.ts";
import type { Factory } from "./core/factory.ts";
import {
  checkUpstream,
  integrationTarget,
  isIntegrated,
  pendingTips,
  prepareIntegration,
  requireCheckpoint,
  type IntegrationContext,
} from "./core/integration.ts";
import { pendingLandings } from "./core/task-state.ts";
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
) {
  guard(factory, c, { queue });
  const target = integrationTarget(c);
  if (!target || target.head !== sha) throw new FactoryError("base-moved", "Prepare integration and specify its exact HEAD.");
  await checkUpstream(c, target);
  if (pendingTips(factory, c).some((t) => !isIntegrated(target, t.sha)))
    throw new FactoryError("merge-blocked", "Prepare all pending tips before running a checkpoint.");
  const task = "integration-check-" + sha.slice(0, 12);
  if (factory.ledger.eventsFor(task).some((e) => e.event === "attempt_accepted"))
    throw new FactoryError("already-accepted", "This integration checkpoint has already settled.");
  factory.setContract({
    task,
    workspace: target.path,
    gate,
    gateTier: "checkpoint",
    base: sha,
    timeoutSeconds: 3600,
    by: "owner",
  });
  const admitted = await factory.admitClaim({ task, sha, mechanical: "lead_verify" });
  if (admitted.status !== "queued") throw new FactoryError("invalid-claim", "Could not enqueue integration checkpoint.");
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
  return `Queued ${task} #${admitted.attempt} on ${sha}. Run integration retry after GREEN.`;
}
