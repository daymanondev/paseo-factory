import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { projectStateDir } from "./core/project.ts";
import { integrationTarget, isIntegrated, type IntegrationContext } from "./core/integration.ts";
import { atomicRecord } from "./core/requirement-source.ts";
import type { LedgerEvent } from "./core/events.ts";
import { hasUnansweredPeerAsk, projectTask } from "./core/task-state.ts";

type Context = IntegrationContext & { events: readonly LedgerEvent[] };
type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}
function overlap(a: string, b: string) {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

// Hypothetical eligibility only. No reservation, scheduling or spawning.
export function evaluatePair(ctx: Context, proposal: unknown) {
  const { base, candidates } = fields(proposal);
  const reasons = new Set<string>(),
    shared = new Set<string>();
  const pair = Array.isArray(candidates) && candidates.length === 2 ? candidates.map(fields) : [];
  const names = pair.map((p) => (typeof p.task === "string" && /^[\w.-]{1,100}$/.test(p.task) ? p.task : ""));
  if (names.length !== 2 || names[0] === names[1] || names.includes("")) reasons.add("two distinct Tasks required");
  const target = integrationTarget(ctx) ?? {
    path: ctx.root,
    branch: "",
    head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: ctx.root, encoding: "utf8" }).trim(),
  };
  if (base !== target.head) reasons.add("base moved");
  const accepted = (task: string, sha: unknown) => {
    const s = projectTask(ctx.events, task);
    return (
      typeof sha === "string" &&
      /^[a-f0-9]{40,64}$/.test(sha) &&
      s.settled &&
      !s.needsHuman &&
      !s.closed &&
      s.acceptance &&
      s.epoch.includes(s.acceptance) &&
      s.currentAttempt?.attempt === s.maxAttempt &&
      s.currentAttempt?.reportComplete &&
      s.currentAttempt.gate?.verdict === "green" &&
      s.currentAttempt.gate.sha === sha &&
      isIntegrated(target, sha)
    );
  };
  const check = ctx.events.findLast(
    (e) =>
      e.event === "gate_finished" &&
      e.sha === target.head &&
      projectTask(ctx.events, e.task).contract?.gateTier === "checkpoint",
  );
  if (check?.event !== "gate_finished" || check.verdict !== "green" || !accepted(check.task, base))
    reasons.add("unverified base");
  const footprints = pair.map((p, i) => {
    const name = names[i]!;
    const s = projectTask(ctx.events, name);
    if (
      !s.contract ||
      s.contract.base !== target.head ||
      s.contract.seq !== p.contractSeq ||
      (s.contract.disposition ?? "engineer") !== "engineer" ||
      s.status !== "waiting" ||
      hasUnansweredPeerAsk(ctx.events, name) ||
      (s.contract.workspace !== ctx.root && s.contract.workspace !== target.path)
    )
      reasons.add("stale or unavailable engineer Contract");
    if (p.ready !== true || p.independent !== true || p.complete !== true)
      reasons.add("readiness, independence or ownership unknown");
    if (!Array.isArray(p.effects) || p.effects.length) reasons.add("external, shared or unknown effects");
    if (!Array.isArray(p.inputs)) reasons.add("missing inputs");
    else
      for (const dependency of p.inputs) {
        const { task, sha } = fields(dependency);
        if (typeof task !== "string" || names.includes(task) || !accepted(task, sha))
          reasons.add("cyclic or stale input");
      }
    const resources = (key: string) => {
      const value = p[key];
      if (!Array.isArray(value) || value.length > 128) {
        reasons.add("missing or oversized " + key);
        return [];
      }
      const result: string[] = [];
      for (const item of value) {
        if (
          typeof item !== "string" ||
          !/^(file|api|data|fixture|device|port|lifecycle|resource):[\w.-]+(?:\/[\w.-]+)*$/.test(item) ||
          item.length > 256 ||
          item.split(/[:/]/).some((segment) => segment === "." || segment === "..")
        ) {
          reasons.add("unknown resource");
          continue;
        }
        result.push(item.toLowerCase());
      }
      return result;
    };
    const reads = resources("reads"),
      writes = resources("writes"),
      exclusive = resources("exclusive");
    if (
      !writes.length ||
      writes.some((r) => !r.startsWith("file:") || /(^file:|\/)(migrations?|agents\.md|\.factory|\.git)(\/|$)/.test(r))
    )
      reasons.add("shared or unknown write surface");
    return { mutates: [...writes, ...exclusive], all: [...reads, ...writes, ...exclusive] };
  });
  for (const [i, footprint] of footprints.entries()) {
    for (const write of footprint.mutates)
      for (const resource of footprints[1 - i]!.all) if (overlap(write, resource)) shared.add(write);
  }
  if (shared.size) reasons.add("overlapping ownership or resource");
  return {
    tasks: names,
    head: target.head,
    eligible: !reasons.size,
    reasons: [...reasons],
    overlap: [...shared],
    execution: "serial",
    pilot: "blocked",
    blocker: "Heavy commands outside the Gate queue are not machine-wide limited",
  };
}

export function recordShadowPair(ctx: Context, proposal: unknown) {
  const decision = evaluatePair(ctx, proposal);
  atomicRecord(join(projectStateDir(ctx.stateDir, ctx.slug), "pair-decisions", randomUUID() + ".json"), {
    at: new Date().toISOString(),
    ...decision,
  });
  return decision;
}
