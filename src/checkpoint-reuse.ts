import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { ContractSet, GateFinished, LedgerEvent } from "./events.ts";
import type { GateResult } from "./gate.ts";
import { projectTask } from "./task-state.ts";

// A trusted Gate opts in only when all its inputs are tracked outside the
// report directory or supplied by the host environment. Never infer this from
// a shell string. Keep the environment fingerprint in memory, per Factory.
export function checkpointIdentity(contract: ContractSet, timeoutMs: number) {
  if (
    contract.gateTier !== "checkpoint" ||
    contract.artifact.trim() ||
    !contract.gate.startsWith("# factory:reuse-verification-docs\n") ||
    !contract.gate.split("\n").some((line) => line.trim() && !line.trim().startsWith("#"))
  )
    return undefined;
  return createHash("sha256")
    .update(
      JSON.stringify([
        contract.workspace,
        contract.gate,
        timeoutMs,
        process.execPath,
        process.version,
        Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b)),
      ]),
    )
    .digest("hex");
}

export interface CheckpointSource {
  identity: string;
  gate: GateFinished;
}

export function reuseVerificationReport(
  source: CheckpointSource | undefined,
  identity: string | undefined,
  events: readonly LedgerEvent[],
  cwd: string,
  sha: string,
): GateResult | undefined {
  if (!source || !identity || identity !== source.identity) return;
  const gate = source.gate;
  const age = Date.now() - Date.parse(gate.ts);
  if (!gate.sha || gate.verdict !== "green" || !gate.outputPath || !Number.isFinite(age) || age < 0 || age > 3600_000)
    return;
  const latest = events.findLast((e) => e.event === "gate_finished" || (e.event as string) === "project_reset");
  if (latest?.seq !== gate.seq) return;
  const state = projectTask(events, gate.task);
  if (
    !state.settled ||
    state.closed ||
    !state.currentAttempt?.reportComplete ||
    state.currentAttempt.gate?.seq !== gate.seq
  )
    return;
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      stdio: "pipe",
    });
  try {
    const log = lstatSync(gate.outputPath);
    if (!log.isFile()) return;
    // Only a single child of the tested commit. No merge, rename, deletion,
    // symlink, executable, submodule, generated registry or ambiguous filename.
    if (git("show", "-s", "--format=%P", sha).trim() !== gate.sha) return;
    const raw = git(
      "diff-tree",
      "--no-commit-id",
      "--ignore-submodules=none",
      "--no-renames",
      "--raw",
      "-r",
      "-z",
      gate.sha,
      sha,
      "--",
    );
    const entries = raw.split("\0");
    if (entries.pop() !== "" || !entries.length || entries.length % 2) return;
    for (let i = 0; i < entries.length; i += 2) {
      if (
        !/^:(000000|100644) 100644 [a-f0-9]+ [a-f0-9]+ [AM]$/.test(entries[i]!) ||
        !/^docs\/verification\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.md$/.test(entries[i + 1]!)
      )
        return;
    }
  } catch {
    return;
  }
  const note = `Reused checkpoint ${gate.task} #${gate.attempt} at ${gate.sha} for ${sha}. Only verification Markdown changed. No shell rerun.`;
  return { exit: 0, verdict: "green", timedOut: false, note, output: note + "\n" };
}
