import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { foldKpis, foldTasks } from "../plugin/server/view.ts";
import { taskStatusLines } from "../src/task-status.ts";
import { projectTask } from "../src/task-state.ts";
import { createFactory } from "../src/factory.ts";
import { createFactory as createCoreFactory } from "../plugin/server/core/factory.ts";
import { CorrelationRegistry } from "../src/correlations.ts";
import { projectStateDir, readProjectRegistration, resolveProject, writeProjectRegistration } from "../src/project.ts";
import { LEDGER_REFERENCE_KINDS, MAX_ATTEMPTS, NEEDS_HUMAN_REASONS, needsHumanEvidenceIsValid } from "../src/events.ts";
import type { LedgerEvent, NeedsHumanReason } from "../src/events.ts";
import { parseLedgerJsonl } from "../src/ledger-validation.ts";
import { Ledger } from "../src/ledger.ts";
import { planLegacyIdentity, remapLedgerReferences } from "../src/history-identity.ts";
import { validateHistoryCausality } from "../src/history-import.ts";
import { renderReport } from "../src/report.ts";
import { sharedTools } from "../src/mcp/shared.ts";
import type { UsageAgentSource } from "../src/usage-extractor.ts";
import { hydrateVaultProductsFromRuntime } from "../src/vault-materialization.ts";
import { leadDecision, observeTasks } from "../plugin/bin/driver.mjs";
import { spoolRootFor, startSpool } from "../plugin/server/spool.ts";
import { FactoryError } from "../src/errors.ts";
import { disposeDir, factoryErrorCode, gitCommitAll, gitCommitChanges, makeTempDir } from "./helpers.ts";

function makeWorkspace(dir: string): { workspace: string; artifact: string; sha: string } {
  const workspace = join(dir, "ws");
  mkdirSync(join(workspace, "src"), { recursive: true });
  const artifact = "src/format.ts";
  writeFileSync(join(workspace, artifact), "export function pad() {}\n");
  const sha = gitCommitAll(workspace);
  return { workspace, artifact, sha };
}

/** A minimal complete 4-Part Brief — the slp-mode Lead seat's mandatory description shape (ADR 0054 §1). */
const FOUR_PART_BRIEF = [
  "1. Bounded Outcome",
  "Land the slice.",
  "",
  "2. Contract Boundary & Regression Invariants",
  "Existing HEAD behavior stays green.",
  "",
  "3. Excluded / Deferred",
  "None.",
  "",
  "4. Verification",
  "true",
].join("\n");

// ---- the canonical Project identity (v0.0.14, ADR 0010 §1/§5) --------------------------------

/** The slug the spec's formula demands for a repo whose git dir sits at `<repo>/.git`. */
function expectedSlugFor(repo: string): { slug: string; gitCommonDir: string } {
  const gitCommonDir = realpathSync(join(repo, ".git"));
  const hash = createHash("sha1").update(gitCommonDir).digest("hex").slice(0, 6);
  return { slug: `${basenameOf(repo)}-${hash}`, gitCommonDir };
}

function basenameOf(path: string): string {
  const trimmed = path.endsWith("/") && path.length > 1 ? path.slice(0, -1) : path;
  const at = trimmed.lastIndexOf("/");
  return at === -1 ? trimmed : trimmed.slice(at + 1);
}

test("resolveProject: one canonical Project per repo — the same root and slug from any directory inside it", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const repo = join(dir, "acme-api");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "x.ts"), "export const x = 1;\n");
  gitCommitAll(repo);
  const expected = expectedSlugFor(repo);

  const fromRoot = resolveProject(repo);
  assert.ok(fromRoot.ok, fromRoot.ok ? "" : fromRoot.reason);
  const fromInside = resolveProject(join(repo, "src"));
  assert.ok(fromInside.ok, fromInside.ok ? "" : fromInside.reason);
  assert.equal(fromRoot.root, fromInside.root, "any cwd inside the repo resolves the same top-level checkout");
  assert.equal(fromRoot.gitCommonDir, expected.gitCommonDir);
  assert.equal(fromRoot.slug, expected.slug, "slug = <basename(root)>-<sha1(realpath(gitCommonDir)).slice(0,6)>");
  assert.equal(projectStateDir(join(dir, "state"), fromRoot.slug), join(dir, "state", "projects", fromRoot.slug));
});

test("resolveProject: a linked worktree keeps the main repo's git dir in its slug — the hash anchors the repo", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const repo = join(dir, "main-repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "a.txt"), "a\n");
  gitCommitAll(repo);
  const worktreeDir = join(dir, "feature-wt");
  execFileSync("git", ["worktree", "add", "-q", "-b", "feature", worktreeDir], { cwd: repo, stdio: ["ignore", "ignore", "pipe"] });
  const main = expectedSlugFor(repo);

  const resolved = resolveProject(worktreeDir);
  assert.ok(resolved.ok, resolved.ok ? "" : resolved.reason);
  assert.equal(resolved.gitCommonDir, main.gitCommonDir, "--git-common-dir follows the link back to the main repo's git dir");
  const mainHash = createHash("sha1").update(main.gitCommonDir).digest("hex").slice(0, 6);
  assert.equal(resolved.slug, `feature-wt-${mainHash}`);
});

test("resolveProject: a directory outside any git repo is a named refusal, never a guess", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const plain = join(dir, "plain");
  mkdirSync(plain, { recursive: true });

  const resolved = resolveProject(plain);
  assert.ok(!resolved.ok);
  assert.match(resolved.reason, /git/);
});

test("a project-scoped factory keeps its ledger, reports, and gate logs under projects/<slug>/ — the root ledger stays untouched", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const stateDir = join(dir, "factory");
  const project = resolveProject(workspace);
  assert.ok(project.ok, project.ok ? "" : project.reason);

  const factory = createFactory({ stateDir, projectSlug: project.slug });
  factory.setContract({ task: "P1", workspace, gate: "true", artifact });
  const outcome = await factory.claim({ task: "P1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(outcome.verdict, "green");

  const projectDir = join(stateDir, "projects", project.slug);
  assert.ok(existsSync(join(projectDir, "ledger.jsonl")), "the ledger lands under projects/<slug>/");
  assert.ok(existsSync(join(projectDir, "report-P1-1.md")), "reports land under projects/<slug>/");
  assert.ok(existsSync(join(projectDir, "gate-P1-1.log")), "gate logs land under projects/<slug>/");
  assert.ok(!existsSync(join(stateDir, "ledger.jsonl")), "no project scope, no root ledger — the trees stay isolated");
  assert.equal(factory.stateDir, stateDir, "the Factory's stateDir stays the root: the spool, the choke writable set, and the git-block log keep their root paths");

  // The legacy path: no projectSlug → exactly today's layout (every pre-0.0.14 test's law).
  const legacy = createFactory({ stateDir: join(dir, "legacy") });
  legacy.setContract({ task: "L1", workspace, gate: "true", artifact });
  await legacy.claim({ task: "L1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.ok(existsSync(join(dir, "legacy", "ledger.jsonl")));
  assert.ok(!existsSync(join(dir, "legacy", "projects")));
});

test("setContract records the workspace with the criteria, allows re-contracting an unaccepted task into a new epoch, and refuses once accepted or while an attempt is open", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  const evt = factory.setContract({ task: "T1", workspace, gate: "npm test", artifact });

  const { ts, ...rest } = evt;
  assert.match(ts, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(rest, {
    seq: 1,
    event: "contract_set",
    task: "T1",
    workspace,
    gate: "npm test",
    artifact,
    base: sha, // recorded on every Contract since v0.0.2 (ticket 03 R2)
  });

  // Re-contracting an unaccepted task with no open attempt starts a fresh Contract epoch.
  const evt2 = factory.setContract({ task: "T1", workspace, gate: "true", artifact });
  assert.equal(evt2.event, "contract_set");
  assert.equal(evt2.seq, 2);
  assert.equal(factory.contractFor("T1")?.gate, "true");

  // While an attempt is started/open in the current epoch, setContract refuses with gate-in-flight.
  factory.ledger.append({ event: "claim_reported", task: "T1", attempt: 1, sha });
  assert.throws(
    () => factory.setContract({ task: "T1", workspace, gate: "true", artifact }),
    factoryErrorCode("gate-in-flight"),
  );
  factory.ledger.append({ event: "gate_finished", task: "T1", attempt: 1, exit: 1, verdict: "red", note: "failed" });
  factory.ledger.append({ event: "report_written", task: "T1", attempt: 1, path: "report-T1-1.md" });

  // Once the attempt closes, re-contracting T1 starts epoch 3, where the next claim continues monotonically at attempt 2.
  const evt3 = factory.setContract({ task: "T1", workspace, gate: "true", artifact });
  assert.equal(evt3.event, "contract_set");

  // Once a task is accepted, setContract refuses with already-accepted.
  const claimed = await factory.claim({ task: "T1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(claimed.attempt, 2);
  assert.equal(claimed.verdict, "green");
  await factory.accept({ task: "T1", attempt: 2 });
  assert.throws(
    () => factory.setContract({ task: "T1", workspace, gate: "echo easier", artifact }),
    factoryErrorCode("already-accepted"),
  );
});

test("setContract rejects a workspace that is not an existing absolute directory", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  for (const bad of ["relative/ws", "/definitely/not/here"]) {
    assert.throws(
      () => factory.setContract({ task: "W1", workspace: bad, gate: "true", artifact: "src/x.ts" }),
      factoryErrorCode("invalid-contract"),
      `workspace "${bad}" must be rejected`,
    );
  }
  assert.throws(
    () => factory.setContract({ task: "W1", workspace: join(workspace, "src", "format.ts"), gate: "true", artifact: "src/x.ts" }),
    factoryErrorCode("invalid-contract"),
    "a file is not a workspace",
  );
  assert.deepEqual([...factory.ledger.events], []);
});

test("setContract rejects unusable input instead of writing it to the ledger", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  for (const bad of ["", "../evil", "a/b", ".hidden", "task with spaces"]) {
    assert.throws(
      () => factory.setContract({ task: bad, workspace, gate: "npm test", artifact: "src/x.ts" }),
      (err: unknown) => err instanceof FactoryError,
      `task id "${bad}" must be rejected`,
    );
  }
  assert.throws(() => factory.setContract({ task: "T1", workspace, gate: "  ", artifact: "src/x.ts" }), FactoryError);
  assert.throws(() => factory.setContract({ task: "T1", workspace, gate: "npm test", artifact: "" }), FactoryError);
  assert.deepEqual([...factory.ledger.events], [], "rejected input must not touch the ledger");
});

test("claim without a contract fails before anything is appended", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  await assert.rejects(factory.claim({ task: "T404", sha: "a1b2c3d", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }), factoryErrorCode("unknown-task"));
  assert.deepEqual([...factory.ledger.events], []);
});

test("claim with an unknown sha is a red verdict, never a HEAD fallback", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  factory.setContract({ task: "U1", workspace, gate: "true", artifact });
  const outcome = await factory.claim({ task: "U1", sha: "1234567890123456789012345678901234567890", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(outcome.verdict, "red");
  assert.equal(outcome.attempt, 1);
  assert.equal(outcome.gate.exit, null, "the gate command must not run on an unverified sha");
  assert.match(outcome.gate.note, /cannot be resolved/);
  assert.equal(outcome.gate.sha, undefined);
  assert.deepEqual(
    factory.ledger.eventsFor("U1").map((e) => e.event),
    ["contract_set", "claim_reported", "gate_started", "gate_finished", "report_written"],
  );
});

test("claim with an empty sha is refused at admission for engineer dispositions, while a read-only disposition resolves HEAD (ADR 0053 §4)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  // The pre-0053 law let an empty sha fall to a red Verdict; ADR 0053 §4
  // makes the commit mandatory for engineers AT ADMISSION — no Attempt opens.
  factory.setContract({ task: "U2", workspace, gate: "true", artifact });
  await assert.rejects(
    factory.claim({ task: "U2", sha: "   ", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }),
    factoryErrorCode("invalid-claim"),
  );
  assert.deepEqual(
    factory.ledger.eventsFor("U2").map((e) => e.event),
    ["contract_set"],
    "the refused claim opened no Attempt",
  );

  // The read-only disposition claims at the execution tree's HEAD instead —
  // and since ADR 0054 §1 it contracts without an output artifact.
  factory.setContract({ task: "U2-RO", workspace, gate: "true", disposition: "reviewer" });
  const outcome = await factory.claim({ task: "U2-RO", sha: "", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(outcome.verdict, "green");
  assert.equal(factory.ledger.eventsFor("U2-RO").find((e) => e.event === "claim_reported")?.sha, sha, "the omitted commit resolved to HEAD");
});

test("a read-only claim with an empty gate records the synthetic green verdict and accepts through the merge-free read-only landing (ADR 0054 §2, ticket 02)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  factory.setContract({ task: "ROSYN-1", workspace, gate: "", disposition: "scout" });
  const outcome = await factory.claim({ task: "ROSYN-1", sha: "", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(outcome.verdict, "green");
  assert.equal(outcome.attempt, 1);
  assert.equal(outcome.gate.exit, 0, "the synthetic verdict records exit 0 without spawning a shell");
  assert.equal(outcome.gate.note, "read-only disposition (scout) — 6-field handoff recorded, no shell gate required");
  assert.equal(outcome.gate.sha, sha, "the omitted commit defaulted to the execution tree's HEAD");
  assert.ok(existsSync(outcome.reportPath), "report-<task>-<attempt>.md generates as usual");
  assert.deepEqual(
    factory.ledger.eventsFor("ROSYN-1").map((e) => e.event),
    ["contract_set", "claim_reported", "gate_started", "gate_finished", "report_written"],
  );

  // A green synthetic attempt is acceptance evidence exactly like a green
  // shell attempt — and the read-only landing stays merge-free: no landing
  // fields on attempt_accepted (ticket 05's law, unchanged by ticket 02).
  const accepted = await factory.accept({ task: "ROSYN-1", attempt: 1, accepted_by: "owner" });
  assert.equal(accepted.event, "attempt_accepted");
  assert.equal(accepted.landing, undefined, "the read-only landing records no merge");
});

test("a lead_verify mechanical re-run claims with no Peer handoff (ADR 0053 §4 scope): the marker rides claim_reported, the report names the re-run, and no Outcome is forged", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  factory.setContract({ task: "LV1", workspace, gate: "true", artifact });

  // Never both: the marker plus a handoff is refused at admission — no Attempt.
  await assert.rejects(
    factory.claim({
      task: "LV1", sha, mechanical: "lead_verify",
      handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" },
    }),
    factoryErrorCode("invalid-claim"),
  );
  await assert.rejects(
    factory.claim({ task: "LV1", sha, mechanical: "reset" as never }),
    factoryErrorCode("invalid-claim"),
  );
  assert.deepEqual(
    factory.ledger.eventsFor("LV1").map((e) => e.event),
    ["contract_set"],
    "the malformed mechanical claims opened no Attempt",
  );

  // The mechanical re-run carries the marker instead of any handoff.
  const outcome = await factory.claim({ task: "LV1", sha, mechanical: "lead_verify", agent: "lead-1" });
  assert.equal(outcome.verdict, "green");
  assert.equal(outcome.handoff, undefined, "no Peer handoff rides the mechanical re-run");
  const claimLine = factory.ledger.eventsFor("LV1").find((e) => e.event === "claim_reported");
  assert.equal(claimLine?.mechanical, "lead_verify", "the claim line carries the mechanical marker");
  assert.equal(claimLine?.handoff, undefined, "the claim line carries no handoff");
  const report = readFileSync(outcome.reportPath, "utf8");
  assert.match(report, /- Lead verification \(`lead_verify`\): mechanical re-run of the Contract Gate by the Lead — no Peer handoff on this claim/);
  assert.doesNotMatch(report, /- Outcome:/, "the mechanical re-run renders no forged Peer outcome");

  // The replay at the same sha carries the marker through the outcome.
  const replay = await factory.claim({ task: "LV1", sha, mechanical: "lead_verify", agent: "lead-1" });
  assert.equal(replay.verdict, "green");
  assert.equal(replay.mechanical, "lead_verify", "the replayed outcome keeps the mechanical marker");
  assert.equal(replay.handoff, undefined);
});

test("claim on a dirty tree is red even though the commit exists", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  writeFileSync(join(workspace, artifact), "export function pad() { return 1; }\n"); // uncommitted change
  factory.setContract({ task: "D1", workspace, gate: "true", artifact });
  const outcome = await factory.claim({ task: "D1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(outcome.verdict, "red");
  assert.equal(outcome.gate.exit, null);
  assert.match(outcome.gate.note, /not clean at the claimed commit before the gate/);
  assert.equal(outcome.gate.sha, sha, "the sha still resolved, so the verdict records what it attests");
});

test("a gate that moves HEAD during the run is red even when it exits 0", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  factory.setContract({ task: "M1", workspace, gate: "git commit -q --allow-empty -m moved", artifact });
  const outcome = await factory.claim({ task: "M1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(outcome.verdict, "red");
  assert.equal(outcome.gate.exit, 0, "the command itself succeeded — that is exactly the trap");
  assert.match(outcome.gate.note, /workspace moved during the gate/);
});

test("a claim by short sha attests the full resolved commit", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  factory.setContract({ task: "S1", workspace, gate: "true", artifact });
  const outcome = await factory.claim({ task: "S1", sha: sha.slice(0, 7), handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(outcome.verdict, "green");
  assert.equal(outcome.gate.sha, sha);
  assert.match(sha, /^[0-9a-f]{40}$/);
  const report = readFileSync(outcome.reportPath, "utf8");
  assert.ok(report.includes(`- Attested commit: \`${sha}\``), "the report shows the commit the verdict attests");
});

test("claim red path appends the full event sequence and writes the report", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const stateDir = join(dir, "factory");
  const factory = createFactory({ stateDir });

  factory.setContract({ task: "T9", workspace, gate: "exit 3", artifact });
  const outcome = await factory.claim({ task: "T9", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(outcome.verdict, "red");
  assert.equal(outcome.gate.exit, 3);
  assert.deepEqual(
    factory.ledger.eventsFor("T9").map((e) => e.event),
    ["contract_set", "claim_reported", "gate_started", "gate_finished", "report_written"],
  );
  assert.equal(outcome.reportPath, join(stateDir, "report-T9-1.md"));
  const report = readFileSync(outcome.reportPath, "utf8");
  assert.match(report, /# T9 — /);
  assert.ok(report.includes("- Verdict: RED —"));
});

test("claim green path when gate passes and artifact exists at the claimed commit", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  factory.setContract({ task: "T10", workspace, gate: "true", artifact });
  const outcome = await factory.claim({ task: "T10", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(outcome.verdict, "green");
  const report = readFileSync(outcome.reportPath, "utf8");
  assert.ok(report.includes("- Verdict: GREEN —"));
  assert.ok(!report.includes("Conclusion"), "the report states evidence, it does not conclude");
  assert.ok(!/\bDONE\b/.test(report), '"done" stays out of the report — green is evidence, not acceptance');
});

test("claim timeout flows through as red with exit null", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory"), timeoutMs: 250 });

  factory.setContract({ task: "T11", workspace, gate: "sleep 30", artifact });
  const outcome = await factory.claim({ task: "T11", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(outcome.verdict, "red");
  assert.equal(outcome.gate.exit, null);
  assert.match(outcome.gate.note, /timeout/i);
});

test("a gate command that does not exist is red with the shell's exit code", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  factory.setContract({ task: "T12", workspace, gate: "definitely-not-a-command-xyz", artifact });
  const outcome = await factory.claim({ task: "T12", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  // /bin/sh resolves command-not-found itself and exits 127 — the factory
  // records that fact instead of special-casing it.
  assert.equal(outcome.verdict, "red");
  assert.equal(outcome.gate.exit, 127);
  assert.match(outcome.gate.note, /not found/i);
  assert.deepEqual(
    factory.ledger.eventsFor("T12").map((e) => e.event),
    ["contract_set", "claim_reported", "gate_started", "gate_finished", "report_written"],
  );
});

test("a workspace git cannot read is refused at contract time — the base is the diff range (ticket 03 R2)", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const workspace = join(dir, "plain");
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, "src", "format.ts"), "export function pad() {}\n");
  const factory = createFactory({ stateDir: join(dir, "factory") });

  // Since v0.0.2 every Contract records its base commit, so a workspace with
  // no resolvable HEAD is refused up front — scoped or not.
  assert.throws(
    () => factory.setContract({ task: "G1", workspace, gate: "true", artifact: "src/format.ts" }),
    factoryErrorCode("invalid-contract"),
  );
  assert.deepEqual([...factory.ledger.events], []);
});

test("scoped contract: an in-scope-only diff behaves exactly as today", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const stateDir = join(dir, "factory");
  const factory = createFactory({ stateDir });

  factory.setContract({ task: "SC1", workspace, gate: "true", artifact, scope: ["src"] });
  writeFileSync(join(workspace, "src", "extra.ts"), "export const extra = 1;\n");
  const sha2 = gitCommitChanges(workspace, "add extra module in scope");
  const outcome = await factory.claim({ task: "SC1", sha: sha2, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(outcome.verdict, "green");
  assert.equal(outcome.gate.sha, sha2);
  const report = readFileSync(outcome.reportPath, "utf8");
  assert.ok(report.includes("scope: `src`"), "the report shows the declared boundary");
});

test("ADR 0028: general code files outside declared scope do not red a green Gate, and artifact is optional", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  factory.setContract({ task: "SC2", workspace, gate: "true", artifact, scope: ["src"] });
  writeFileSync(join(workspace, "src", "extra.ts"), "export const extra = 1;\n");
  writeFileSync(join(workspace, "README.md"), "# touched helper/doc file outside scope\n");
  const sha2 = gitCommitChanges(workspace, "add extra module and touch README");
  const outcome = await factory.claim({ task: "SC2", sha: sha2, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(outcome.verdict, "green", "general code/doc files never handcuff or red a green Gate (ADR 0028 §1)");
  assert.equal(outcome.gate.exit, 0);

  // Optional artifact (ADR 0028 §3): omitting artifact stores "" and verifies purely by gate + commit cleanliness
  const wsNoArt = join(dir, "ws-no-art");
  mkdirSync(join(wsNoArt, "src"), { recursive: true });
  writeFileSync(join(wsNoArt, "src", "index.ts"), "export const ok = true;\n");
  const shaNoArt = gitCommitAll(wsNoArt);
  const contractNoArt = factory.setContract({ task: "NO-ART", workspace: wsNoArt, gate: "true" });
  assert.equal(contractNoArt.artifact, "");
  const claimNoArt = await factory.claim({ task: "NO-ART", sha: shaNoArt, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(claimNoArt.verdict, "green");
});

test("omitted scope keeps the unrestricted v0.0.1 behavior", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  factory.setContract({ task: "SC3", workspace, gate: "true", artifact });
  writeFileSync(join(workspace, "README.md"), "# anywhere is fine without a scope\n");
  const sha2 = gitCommitChanges(workspace, "touch README with no scope declared");
  const outcome = await factory.claim({ task: "SC3", sha: sha2, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(outcome.verdict, "green");
});

test("the memory write fence on claims: AGENTS.md/CLAUDE.md/CONTEXT.md edits red every contract that does not scope them", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  // Unrestricted scope used to mean "anywhere is fine" — the fence (v0.0.14,
  // ADR 0010 §6) carves the three memory files out of that: project memory is
  // the Supervisor/Lead's act, never a worker's side effect.
  factory.setContract({ task: "F1", workspace, gate: "true", artifact });
  writeFileSync(join(workspace, "AGENTS.md"), "# poisoned rules\n");
  const poisoned = gitCommitChanges(workspace, "edit AGENTS.md");
  const unscoped = await factory.claim({ task: "F1", sha: poisoned, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(unscoped.verdict, "red");
  assert.equal(unscoped.gate.exit, 0, "the gate passed — the memory edit is what is red");
  assert.match(unscoped.gate.note, /AGENTS\.md/, "the offending file is named");
  assert.match(unscoped.gate.note, /memory/i);
  assert.ok(!unscoped.gate.note.includes("outside declared scope"), "an unscoped contract speaks the fence's words, not the scope check's");

  // A scoped contract that does NOT list the memory file: the memory fence reds it.
  const ws2 = join(dir, "ws2");
  mkdirSync(join(ws2, "src"), { recursive: true });
  writeFileSync(join(ws2, artifact), "export function pad() {}\n");
  gitCommitAll(ws2);
  factory.setContract({ task: "F2", workspace: ws2, gate: "true", artifact, scope: ["src"] });
  writeFileSync(join(ws2, "CLAUDE.md"), "# poisoned too\n");
  const fencedScoped = gitCommitChanges(ws2, "edit CLAUDE.md");
  const scoped = await factory.claim({ task: "F2", sha: fencedScoped, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(scoped.verdict, "red");
  assert.match(scoped.gate.note, /changes to fenced memory files/);
  assert.match(scoped.gate.note, /CLAUDE\.md/);

  // The opt-in: a Contract that explicitly scopes the memory file admits the
  // edit (documentation maintenance is legal work when contracted for).
  const ws3 = join(dir, "ws3");
  mkdirSync(join(ws3, "src"), { recursive: true });
  writeFileSync(join(ws3, artifact), "export function pad() {}\n");
  gitCommitAll(ws3);
  factory.setContract({ task: "F3", workspace: ws3, gate: "true", artifact, scope: ["AGENTS.md"] });
  writeFileSync(join(ws3, "AGENTS.md"), "# a ratified rule, deliberately contracted\n");
  const ratified = gitCommitChanges(ws3, "edit AGENTS.md under an explicit scope");
  const allowed = await factory.claim({ task: "F3", sha: ratified, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(allowed.verdict, "green", "an explicitly scoped memory edit is contracted work");
});

test("unusable scope entries are rejected without touching the ledger", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  for (const bad of [["/absolute/path"], ["../escape"], [""], ["ok", ".."]]) {
    assert.throws(
      () => factory.setContract({ task: "SC4", workspace, gate: "true", artifact, scope: bad as string[] }),
      factoryErrorCode("invalid-contract"),
      `scope ${JSON.stringify(bad)} must be rejected`,
    );
  }
  assert.deepEqual([...factory.ledger.events], []);
});

test("a scoped contract refuses a workspace git cannot read", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const workspace = join(dir, "plain");
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, "src", "format.ts"), "export function pad() {}\n");
  const factory = createFactory({ stateDir: join(dir, "factory") });

  assert.throws(
    () => factory.setContract({ task: "SC5", workspace, gate: "true", artifact: "src/format.ts", scope: ["src"] }),
    factoryErrorCode("invalid-contract"),
  );
});

test("setContract carries an optional skills list — validated when present, omitted when empty", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  // A second, distinct tree — one contract per workspace (the conflict guard's own law).
  const secondWorkspace = join(dir, "ws2");
  mkdirSync(join(secondWorkspace, "src"), { recursive: true });
  writeFileSync(join(secondWorkspace, artifact), "export function pad() {}\n");
  gitCommitAll(secondWorkspace);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  const withSkills = factory.setContract({ task: "SK1", workspace, gate: "true", artifact, skills: ["tdd", "diagnosing-bugs"] });
  assert.deepEqual(withSkills.skills, ["tdd", "diagnosing-bugs"], "the mandated skills ride the Contract line");

  const empty = factory.setContract({ task: "SK2", workspace: secondWorkspace, gate: "true", artifact, skills: [] });
  assert.equal("skills" in empty, false, "an empty list omits the field — scope's own law");

  for (const bad of [[""], ["ok", 1], ["  "]]) {
    assert.throws(
      () => factory.setContract({ task: "SKX", workspace: secondWorkspace, gate: "true", artifact, skills: bad as unknown as string[] }),
      factoryErrorCode("invalid-contract"),
      `skills ${JSON.stringify(bad)} must be rejected`,
    );
  }
  assert.equal(
    factory.ledger.events.filter((e) => e.event === "contract_set").length,
    2,
    "only the two valid contracts landed — rejected skills touch nothing",
  );
});

test("two tasks share one ledger with independent seq and reports", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const ws2 = join(dir, "ws2");
  mkdirSync(join(ws2, "src"), { recursive: true });
  writeFileSync(join(ws2, artifact), "export function pad() {}\n");
  const sha2 = gitCommitAll(ws2);
  const stateDir = join(dir, "factory");
  const factory = createFactory({ stateDir });

  factory.setContract({ task: "A1", workspace, gate: "true", artifact });
  factory.setContract({ task: "A2", workspace: ws2, gate: "exit 1", artifact });
  const first = await factory.claim({ task: "A1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  const second = await factory.claim({ task: "A2", sha: sha2, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(first.verdict, "green");
  assert.equal(second.verdict, "red");
  assert.deepEqual(factory.ledger.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.notEqual(first.reportPath, second.reportPath);
});

test("a second claim after a red attempt opens attempt 2 with its own report (ADR 0003)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const stateDir = join(dir, "factory");
  const factory = createFactory({ stateDir });

  factory.setContract({ task: "R1", workspace, gate: "exit 1", artifact });
  const first = await factory.claim({ task: "R1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  const second = await factory.claim({ task: "R1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });

  assert.equal(first.attempt, 1);
  assert.equal(second.attempt, 2);
  assert.equal(second.reportPath, join(stateDir, "report-R1-2.md"));
  assert.ok(existsSync(join(stateDir, "report-R1-1.md")), "attempt 1's report is never overwritten");
  assert.deepEqual(
    factory.ledger.eventsFor("R1").filter((e) => "attempt" in e && e.attempt === 2).map((e) => e.event),
    ["claim_reported", "gate_started", "gate_finished", "report_written"],
  );
  const report2 = readFileSync(second.reportPath, "utf8");
  assert.ok(report2.includes("- Attempt: 2 of 2"));
});

test("a claim while the previous attempt's gate is still running is rejected (ADR 0003)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  factory.setContract({ task: "R2", workspace, gate: "sleep 1", artifact });
  const inFlight = factory.claim({ task: "R2", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  await assert.rejects(factory.claim({ task: "R2", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }), factoryErrorCode("gate-running"));
  const outcome = await inFlight;
  assert.equal(outcome.attempt, 1, "the original claim completes untouched");
  assert.deepEqual(
    factory.ledger.eventsFor("R2").map((e) => e.event),
    ["contract_set", "claim_reported", "gate_started", "gate_finished", "report_written"],
    "the rejected claim appended nothing",
  );
});

test("accept: the Owner accepts a green attempt, once, and only green attempts (ADR 0002)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const stateDir = join(dir, "factory");
  const factory = createFactory({ stateDir });

  factory.setContract({ task: "AC1", workspace, gate: "grep -q padEnd src/format.ts", artifact });
  const red = await factory.claim({ task: "AC1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(red.verdict, "red");
  await assert.rejects(factory.accept({ task: "AC1", attempt: 1 }), factoryErrorCode("not-green"));
  assert.deepEqual(
    factory.ledger.eventsFor("AC1").filter((e) => e.event === "attempt_accepted"),
    [],
    "a rejected acceptance writes nothing",
  );

  // The agent fixes the work; the next attempt is green and acceptable.
  writeFileSync(join(workspace, artifact), "export function pad(input: string, width: number): string {\n  return input.padEnd(width).slice(0, width);\n}\n");
  const sha2 = gitCommitChanges(workspace, "fix pad");
  const green = await factory.claim({ task: "AC1", sha: sha2, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(green.verdict, "green");

  const accepted = await factory.accept({ task: "AC1", attempt: green.attempt });
  assert.equal(accepted.event, "attempt_accepted");
  assert.equal(accepted.attempt, green.attempt);

  await assert.rejects(factory.accept({ task: "AC1", attempt: 1 }), factoryErrorCode("already-accepted"));
  await assert.rejects(factory.accept({ task: "AC1", attempt: 9 }), factoryErrorCode("unknown-attempt"));
  await assert.rejects(factory.accept({ task: "AC2", attempt: 1 }), factoryErrorCode("unknown-task"));
  await assert.rejects(factory.accept({ task: "AC1", attempt: 0 }), factoryErrorCode("invalid-attempt"));
});

test("opening the ledger closes an attempt interrupted mid-gate: red, reported, logged (ADR 0003)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const stateDir = join(dir, "factory");

  // The factory "crashes" mid-gate: claim_reported + gate_started, nothing after.
  const crashed = createFactory({ stateDir });
  crashed.setContract({ task: "REC1", workspace, gate: "sleep 30", artifact });
  crashed.ledger.append({ event: "claim_reported", task: "REC1", attempt: 1, sha });
  crashed.ledger.append({ event: "gate_started", task: "REC1", attempt: 1, cmd: "sleep 30" });

  const reopened = createFactory({ stateDir });

  assert.deepEqual(reopened.recoveredAttempts, [{ task: "REC1", attempt: 1 }]);
  const gate = reopened.ledger.eventsFor("REC1").findLast((e) => e.event === "gate_finished");
  assert.equal(gate?.verdict, "red");
  assert.equal(gate?.exit, null);
  assert.match(gate?.note ?? "", /interrupted — the factory restarted before the Gate finished/);
  const reportPath = join(stateDir, "report-REC1-1.md");
  assert.ok(existsSync(reportPath), "the recovered attempt still gets its report");
  assert.match(readFileSync(reportPath, "utf8"), /- Verdict: RED — interrupted/);

  // The task is claimable again — the recovered attempt is closed.
  const next = await reopened.claim({ task: "REC1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(next.attempt, 2, "the next claim opens attempt 2, never reuses the interrupted one");
});

test("opening the ledger closes an attempt interrupted before the gate even started", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const stateDir = join(dir, "factory");

  const crashed = createFactory({ stateDir });
  crashed.setContract({ task: "REC2", workspace, gate: "true", artifact });
  crashed.ledger.append({ event: "claim_reported", task: "REC2", attempt: 1, sha });

  const reopened = createFactory({ stateDir });

  assert.deepEqual(reopened.recoveredAttempts, [{ task: "REC2", attempt: 1 }]);
  const gate = reopened.ledger.eventsFor("REC2").findLast((e) => e.event === "gate_finished");
  assert.match(gate?.note ?? "", /interrupted — the factory restarted before the Gate started/);
});

test("liveContractFor binds a cwd to a live contract — exact, nested, retired by acceptance", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const wsA = join(dir, "wsA");
  const wsB = join(dir, "wsB");
  for (const ws of [wsA, wsB]) {
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "x.ts"), "x\n");
    gitCommitAll(ws);
  }
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "A", workspace: wsA, gate: "true", artifact: "src/x.ts" });
  factory.setContract({ task: "B", workspace: wsB, gate: "true", artifact: "src/x.ts" });

  assert.equal(factory.liveContractFor(wsA)?.task, "A");
  assert.equal(factory.liveContractFor(join(wsA, "src"))?.task, "A", "a cwd inside the workspace is still that workspace's agent");
  assert.equal(factory.liveContractFor(wsB)?.task, "B");
  assert.equal(factory.liveContractFor(join(dir, "wsA-evil")), undefined, "a sibling prefix is not inside — /wsA-evil must not match /wsA");

  // Acceptance retires: once A is accepted, its tree binds no live contract.
  factory.ledger.append({ event: "attempt_accepted", task: "A", attempt: 1 });
  assert.equal(factory.liveContractFor(wsA), undefined, "accepted — no live contract, no choke");
  assert.equal(factory.liveContractFor(wsB)?.task, "B", "acceptance is per task, not global");
});

test("setContract refuses a workspace overlapping another live contract — equal, nested, containing (H1/H2)", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const wsA = join(dir, "wsA");
  const wsDeep = join(wsA, "deep");
  const wsB = join(dir, "wsB");
  for (const ws of [wsA, wsDeep, wsB]) {
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "x.ts"), "x\n");
    gitCommitAll(ws);
  }
  gitCommitAll(dir); // the parent tree of them all — for the "contains" arm
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "A", workspace: wsA, gate: "true", artifact: "src/x.ts", scope: ["src"] });

  // Same tree, overlapping explicit scope — equal conflict.
  assert.throws(
    () => factory.setContract({ task: "SAME", workspace: wsA, gate: "true", artifact: "src/x.ts", scope: ["src"] }),
    (err: unknown) => err instanceof FactoryError && err.code === "workspace-conflict" && /is the same tree as.*task A/.test(err.message),
  );
  // A contract inside A's tree — nests.
  assert.throws(
    () => factory.setContract({ task: "NEST", workspace: wsDeep, gate: "true", artifact: "src/x.ts" }),
    (err: unknown) => err instanceof FactoryError && err.code === "workspace-conflict" && /sits inside/.test(err.message),
  );
  // A contract on the parent tree — contains A.
  assert.throws(
    () => factory.setContract({ task: "WIDE", workspace: dir, gate: "true", artifact: "wsA/src/x.ts" }),
    (err: unknown) => err instanceof FactoryError && err.code === "workspace-conflict" && /contains/.test(err.message),
  );
  // A trailing slash on the same tree with overlapping scope is still the same tree.
  assert.throws(
    () => factory.setContract({ task: "SLASH", workspace: `${wsA}/`, gate: "true", artifact: "src/x.ts", scope: ["src"] }),
    factoryErrorCode("workspace-conflict"),
  );
  // Every refusal left the ledger untouched.
  assert.deepEqual(
    factory.ledger.events.map((e) => `${e.event}:${"task" in e ? e.task : ""}`),
    ["contract_set:A"],
  );

  // Acceptance retires the tree: A accepted, the same workspace contracts again.
  factory.ledger.append({ event: "attempt_accepted", task: "A", attempt: 1 });
  const next = factory.setContract({ task: "REUSE", workspace: wsA, gate: "true", artifact: "src/x.ts", scope: ["src"] });
  assert.equal(next.event, "contract_set");

  // Unscoped Contracts on the same Project root coexist without conflict (ADR 0028 §2).
  const unscopedSame = createFactory({ stateDir: join(dir, "state-unscoped") });
  unscopedSame.setContract({ task: "U1", workspace: wsA, gate: "true", artifact: "src/x.ts" });
  assert.equal(unscopedSame.setContract({ task: "U2", workspace: wsA, gate: "true", artifact: "src/x.ts" }).event, "contract_set");

  // Sibling trees never conflicted in the first place.
  const sibling = createFactory({ stateDir: join(dir, "state2") });
  sibling.setContract({ task: "A", workspace: wsA, gate: "true", artifact: "src/x.ts" });
  assert.equal(sibling.setContract({ task: "B", workspace: wsB, gate: "true", artifact: "src/x.ts" }).event, "contract_set");
});

test("claim refuses on an accepted task — the H6 rider closes the loop's far end", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "CLOSED", workspace, gate: "true", artifact });
  await factory.claim({ task: "CLOSED", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  await factory.accept({ task: "CLOSED", attempt: 1 });
  const eventsBefore = factory.ledger.events.length;

  await assert.rejects(factory.claim({ task: "CLOSED", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }), factoryErrorCode("already-accepted"));
  assert.equal(factory.ledger.events.length, eventsBefore, "the refused claim appends nothing");
});

test("requestSpawn dispatches a contracted task and appends exactly one spawn_dispatched line", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "SPAWN-1", workspace, gate: "true", artifact, scope: ["src"] });

  const decision = factory.requestSpawn({ task: "SPAWN-1", provider: "claude/opus-4-8", arity: 2 });

  assert.equal(decision.outcome, "dispatched");
  const { ts, ...rest } = decision.event;
  assert.deepEqual(rest, { seq: 2, event: "spawn_dispatched", task: "SPAWN-1", provider: "claude/opus-4-8", arity: 2 });
  assert.deepEqual(factory.ledger.eventsFor("SPAWN-1").map((e) => e.event), ["contract_set", "spawn_dispatched"]);
});

test("requestSpawn refuses and records one spawn_refused line per rule", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const elsewhere = join(dir, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "x"), "x\n");
  gitCommitAll(elsewhere);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "KNOWN", workspace, gate: "true", artifact, scope: ["src"] });
  factory.setContract({ task: "BARE", workspace: elsewhere, gate: "true", artifact: "x" });

  // Unknown task — the refusal still gets its line, named for the ask.
  const unknown = factory.requestSpawn({ task: "GHOST", provider: "claude", arity: 1 });
  assert.equal(unknown.outcome, "refused");
  if (unknown.outcome === "refused") {
    assert.equal(unknown.code, "unknown-task");
    assert.equal(unknown.event.rule, "spawn:unknown-task");
    assert.match(unknown.event.reason, /no contract set for task GHOST/);
  }

  // Malformed task id — refused, not thrown.
  const invalid = factory.requestSpawn({ task: "no spaces", provider: "claude", arity: 1 });
  assert.equal(invalid.outcome, "refused");
  if (invalid.outcome === "refused") assert.equal(invalid.event.rule, "spawn:invalid-task");

  // Unscoped contracts dispatch at both arity 1 and arity ≥ 2 (ADR 0028 §2: Task worktrees isolate parallel runs).
  const bare1 = factory.requestSpawn({ task: "BARE", provider: "claude", arity: 1 });
  assert.equal(bare1.outcome, "dispatched");
  const bare2 = factory.requestSpawn({ task: "BARE", provider: "claude", arity: 2 });
  assert.equal(bare2.outcome, "dispatched");

  // Accepted task — closed to spawns.
  await factory.claim({ task: "KNOWN", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  await factory.accept({ task: "KNOWN", attempt: 1 });
  const accepted = factory.requestSpawn({ task: "KNOWN", provider: "claude", arity: 1 });
  assert.equal(accepted.outcome, "refused");
  if (accepted.outcome === "refused") assert.equal(accepted.event.rule, "spawn:accepted-task");

  const lines = factory.ledger.events.filter((e) => e.event === "spawn_refused");
  assert.equal(lines.length, 3, "every refusal is exactly one line");
  assert.ok(lines.every((e) => e.event === "spawn_refused" && typeof e.provider === "string" && e.arity >= 1));
});

test("requestSpawn refuses a workspace overlapping another live contract — the driver's spawn-time arm", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const wsA = join(dir, "wsA");
  const wsB = join(dir, "wsB");
  for (const ws of [wsA, wsB]) {
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "x.ts"), "x\n");
    gitCommitAll(ws);
  }
  // Contract both before either is live-blocked: the overlap was contracted
  // via direct ledger appends (the setContract guard would refuse it), so the
  // spawn-time scan is the last line of defense — belt and braces by design.
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "A", workspace: wsA, gate: "true", artifact: "src/x.ts", scope: ["src"] });
  const bContract = factory.ledger.append({ event: "contract_set", task: "B", workspace: join(wsA, "sub"), gate: "true", artifact: "src/x.ts", scope: ["src"] });
  assert.ok(bContract.event === "contract_set");

  const refused = factory.requestSpawn({ task: "B", provider: "claude", arity: 2 });
  assert.equal(refused.outcome, "refused");
  if (refused.outcome === "refused") {
    assert.equal(refused.code, "workspace-conflict");
    assert.equal(refused.event.rule, "spawn:workspace-conflict");
    assert.match(refused.event.reason, /sits inside the live contract of task A/);
  }
  // The scan is symmetric: A's tree now contains B's live contract, so A
  // refuses too — an overlapping live set is unsafe for both sides, whoever
  // contracted it.
  const alsoRefused = factory.requestSpawn({ task: "A", provider: "claude", arity: 2 });
  assert.equal(alsoRefused.outcome, "refused");
  if (alsoRefused.outcome === "refused") {
    assert.equal(alsoRefused.code, "workspace-conflict");
    assert.match(alsoRefused.event.reason, /contains the live contract of task B/);
  }
});

// ---- per-dispatch thinking effort on spawn (v0.5.0 ticket 04, ADR 0054 §4) --------------

test("requestSpawn records the per-dispatch thinking tier and its reason on spawn_dispatched", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "THINK-1", workspace, gate: "true", artifact, scope: ["src"] });

  const decision = factory.requestSpawn({
    task: "THINK-1",
    provider: "zcode/GLM-5.3:high",
    arity: 1,
    thinking: "max",
    thinkingReason: "The ledger schema refactor carries high uncertainty and a heavy verification burden.",
  });

  assert.equal(decision.outcome, "dispatched");
  const { ts, ...rest } = decision.event;
  assert.deepEqual(rest, {
    seq: 2,
    event: "spawn_dispatched",
    task: "THINK-1",
    provider: "zcode/GLM-5.3:high",
    arity: 1,
    thinking: "max",
    thinkingReason: "The ledger schema refactor carries high uncertainty and a heavy verification burden.",
  });
  // A spawn without the override records neither field — the line stays exactly as before.
  const bare = factory.requestSpawn({ task: "THINK-1", provider: "zcode/GLM-5.3:high", arity: 1 });
  assert.equal(bare.outcome, "dispatched");
  const { ts: bareTs, ...bareRest } = bare.event;
  assert.deepEqual(bareRest, { seq: 3, event: "spawn_dispatched", task: "THINK-1", provider: "zcode/GLM-5.3:high", arity: 1 });
});

test("requestSpawn refuses thinking without a reason or with an unknown tier — invalid-spawn, one line each", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "THINK-2", workspace, gate: "true", artifact, scope: ["src"] });

  const noReason = factory.requestSpawn({ task: "THINK-2", provider: "zcode/GLM-5.3:high", arity: 1, thinking: "high", thinkingReason: "" });
  assert.equal(noReason.outcome, "refused");
  if (noReason.outcome === "refused") {
    assert.equal(noReason.code, "invalid-spawn");
    assert.equal(noReason.event.rule, "spawn:invalid-request");
    assert.equal(noReason.event.reason, "thinkingReason is required when thinking is specified");
  }

  // "ultra" is deliberately not a tier — a JS caller (the driver) can send
  // one; the typed surface takes the cast and the factory refuses at runtime.
  const unknownTier = factory.requestSpawn({ task: "THINK-2", provider: "zcode/GLM-5.3:high", arity: 1, thinking: "ultra" as never, thinkingReason: "typo tier" });
  assert.equal(unknownTier.outcome, "refused");
  if (unknownTier.outcome === "refused") {
    assert.equal(unknownTier.code, "invalid-spawn");
    assert.match(unknownTier.event.reason, /low \| medium \| high \| xhigh \| max/);
  }

  const lines = factory.ledger.eventsFor("THINK-2").filter((e) => e.event === "spawn_refused");
  assert.equal(lines.length, 2, "every refusal is exactly one line");
  // The refused tiers never reach a dispatched line.
  assert.equal(factory.ledger.eventsFor("THINK-2").some((e) => e.event === "spawn_dispatched"), false);
});

// ---- the Lead's two acts (v0.0.10, ticket 03 items 2–3) ------------------------------

test("repoke dispatches once per task and refuses the second ask with one repoke_refused line (the structural idempotency)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "LEAD1", workspace, gate: "true", artifact });

  const first = factory.repoke("LEAD1", "ag-lead1");
  assert.equal(first.outcome, "dispatched");
  const { ts, ...rest } = first.outcome === "dispatched" ? first.event : { ts: "", event: undefined };
  assert.deepEqual(rest, { seq: 2, event: "repoke_dispatched", task: "LEAD1", agent: "ag-lead1", kind: "denial-stall" }, "the dispatch line IS the spent marker with its denial-stall kind");

  // The one-per-task law lives plugin-side: a second ask names its own refusal.
  const second = factory.repoke("LEAD1", "ag-lead1");
  assert.equal(second.outcome, "refused");
  if (second.outcome === "refused") {
    assert.equal(second.code, "already-spent");
    assert.equal(second.event.rule, "repoke:already-spent");
    assert.match(second.event.reason, /already spent its one re-poke/);
    assert.equal(second.event.agent, "ag-lead1", "the refusal names the target the request named");
  }

  // Unknown task and malformed ids — each still exactly one line.
  const unknown = factory.repoke("GHOST", "ag-x");
  assert.equal(unknown.outcome === "refused" && unknown.event.rule, "repoke:unknown-task");
  const invalid = factory.repoke("no spaces", "ag-x");
  assert.equal(invalid.outcome === "refused" && invalid.event.rule, "repoke:invalid-task");

  // An accepted task is closed to pokes as to spawns (its own tree — LEAD1's stays live).
  const wsDone = join(dir, "ws-done");
  mkdirSync(join(wsDone, "src"), { recursive: true });
  writeFileSync(join(wsDone, "src", "x.ts"), "x\n");
  const shaDone = gitCommitAll(wsDone);
  factory.setContract({ task: "DONE", workspace: wsDone, gate: "true", artifact: "src/x.ts" });
  await factory.claim({ task: "DONE", sha: shaDone, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  await factory.accept({ task: "DONE", attempt: 1 });
  const accepted = factory.repoke("DONE", "ag-done");
  assert.equal(accepted.outcome === "refused" && accepted.event.rule, "repoke:accepted-task");

  assert.deepEqual(
    factory.ledger.events.filter((e) => e.event === "repoke_refused").map((e) => (e as { rule: string }).rule),
    ["repoke:already-spent", "repoke:unknown-task", "repoke:invalid-task", "repoke:accepted-task"],
    "every refusal is one recorded line, the spawn precedent",
  );
});

test("needsHuman appends the named end only over a corroborated spend — the meter's own refusal law", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "LEAD2", workspace, gate: "true", artifact });

  // No spend yet — nothing to name, no line. needsHuman throws
  // synchronously (the meter's own shape), so the closures carry it.
  assert.throws(
    () => factory.needsHuman({ task: "LEAD2", reason: "denied-again", evidence: { denial: 3, repoke: 4 } }),
    factoryErrorCode("invalid-needs-human"),
  );
  assert.equal(factory.ledger.events.some((e) => e.event === "needs_human"), false);

  // The stall's own denial — the evidence's denial must be a real line.
  const denial = factory.ledger.append({
    event: "permit_denied",
    task: "LEAD2",
    agent: "ag-lead2",
    name: "Bash",
    kind: "tool",
    command: "git reset --hard",
    rule: "policy:S1-git-vocabulary",
    reason: "caught",
  });
  const dispatch = factory.repoke("LEAD2", "ag-lead2");
  assert.equal(dispatch.outcome, "dispatched");
  const spentSeq = dispatch.outcome === "dispatched" ? dispatch.event.seq : 0;

  // Evidence must name THE spend the slice holds.
  assert.throws(
    () => factory.needsHuman({ task: "LEAD2", reason: "silent-after-repoke", evidence: { denial: 1, repoke: spentSeq + 5 } }),
    factoryErrorCode("invalid-needs-human"),
  );
  assert.throws(
    // The cast is the point: the vocabulary is a compile-time fact, and the
    // runtime guard still refuses what a cast smuggles through.
    () => factory.needsHuman({ task: "LEAD2", reason: "nudged" as NeedsHumanReason, evidence: { denial: 1, repoke: spentSeq } }),
    factoryErrorCode("invalid-needs-human"),
    "the reason vocabulary is fixed",
  );
  assert.throws(
    () => factory.needsHuman({ task: "GHOST", reason: "denied-again", evidence: { denial: 1, repoke: spentSeq } }),
    factoryErrorCode("unknown-task"),
  );

  const line = factory.needsHuman({ task: "LEAD2", reason: "silent-after-repoke", evidence: { denial: denial.seq, repoke: spentSeq } });
  const { ts, ...rest } = line;
  assert.deepEqual(rest, { seq: spentSeq + 1, event: "needs_human", task: "LEAD2", reason: "silent-after-repoke", evidence: { denial: denial.seq, repoke: spentSeq } });

  // The task is not closed: a second needs_human line is another recorded
  // fact (the ledger appends), and the wake path stays the ordinary spawn.
  assert.equal(factory.ledger.eventsFor("LEAD2").some((e) => e.event === "attempt_accepted"), false);
});

// ---- v0.0.12 (ADR 0008): attempt-ceiling + respawn ----------------------------------

test("claim enforces the Attempt ceiling (MAX_ATTEMPTS = 3): Attempts 1–3 open, Attempt 4 throws attempt-ceiling with zero new ledger lines", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "CEIL1", workspace, gate: "false", artifact });

  assert.equal(MAX_ATTEMPTS, 3, "the ceiling is fixed in code at 3 (ADR 0008 §1)");

  for (let i = 1; i <= MAX_ATTEMPTS; i++) {
    const out = await factory.claim({ task: "CEIL1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
    assert.equal(out.attempt, i);
    assert.equal(out.verdict, "red");
  }
  const countAfterThree = factory.ledger.eventsFor("CEIL1").length;

  await assert.rejects(
    () => factory.claim({ task: "CEIL1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }),
    factoryErrorCode("attempt-ceiling"),
    "no fourth Attempt may open",
  );
  assert.equal(
    factory.ledger.eventsFor("CEIL1").length,
    countAfterThree,
    "the refused fourth claim writes neither claim_reported nor gate_started",
  );
});

test("requestSpawn refuses at the Attempt ceiling (spawn:attempt-ceiling) when three red Attempts are already on record", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "CEIL-SP", workspace, gate: "false", artifact });

  for (let i = 1; i <= 2; i++) {
    await factory.claim({ task: "CEIL-SP", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  }
  const beforeCeiling = factory.requestSpawn({ task: "CEIL-SP", provider: "pi/zai/glm-5.3", arity: 1 });
  assert.equal(beforeCeiling.outcome, "dispatched", "below the ceiling, dispatching a fresh spawn to finish the remaining Attempt is legal");

  await factory.claim({ task: "CEIL-SP", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  const atCeiling = factory.requestSpawn({ task: "CEIL-SP", provider: "pi/zai/glm-5.3", arity: 1 });
  assert.equal(atCeiling.outcome, "refused");
  if (atCeiling.outcome === "refused") {
    assert.equal(atCeiling.code, "attempt-ceiling");
    assert.equal(atCeiling.event.rule, "spawn:attempt-ceiling");
    assert.match(atCeiling.event.reason, /attempt ceiling/);
  }
});

test("respawn enforces one automatic Respawn per progress marker (spawn_dispatched or gate_finished), resets after a new Attempt, and records refusals", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "RESP1", workspace, gate: "false", artifact });

  // Before any spawn_dispatched, respawn refuses with respawn:not-spawned.
  const notSpawned = factory.respawn({ task: "RESP1", provider: "pi/zai/glm-5.3", died_agent: "ag-0" });
  assert.equal(notSpawned.outcome, "refused");
  if (notSpawned.outcome === "refused") {
    assert.equal(notSpawned.code, "not-spawned");
    assert.equal(notSpawned.event.rule, "respawn:not-spawned");
  }

  // Initial spawn sets the first progress marker.
  const spawned = factory.requestSpawn({ task: "RESP1", provider: "pi/zai/glm-5.3", arity: 1 });
  assert.equal(spawned.outcome, "dispatched");

  // First death after spawn → respawn_dispatched.
  const first = factory.respawn({ task: "RESP1", provider: "pi/zai/glm-5.3", died_agent: "ag-1" });
  assert.equal(first.outcome, "dispatched");
  if (first.outcome === "dispatched") {
    const { ts, ...rest } = first.event;
    assert.deepEqual(rest, {
      seq: 4,
      event: "respawn_dispatched",
      task: "RESP1",
      provider: "pi/zai/glm-5.3",
      died_agent: "ag-1",
    });
  }

  // Second death with no new gate_finished in between → refused (respawn:already-spent).
  const second = factory.respawn({ task: "RESP1", provider: "pi/zai/glm-5.3", died_agent: "ag-2" });
  assert.equal(second.outcome, "refused");
  if (second.outcome === "refused") {
    assert.equal(second.code, "respawn-ceiling");
    assert.equal(second.event.rule, "respawn:already-spent");
    assert.equal(second.event.died_agent, "ag-2");
  }

  // A new Attempt (gate_finished) is a new progress marker — resets the one-respawn allowance.
  const a1 = await factory.claim({ task: "RESP1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(a1.attempt, 1);
  assert.equal(a1.verdict, "red");

  const afterAttempt1 = factory.respawn({ task: "RESP1", provider: "pi/zai/glm-5.3", died_agent: "ag-2" });
  assert.equal(afterAttempt1.outcome, "dispatched", "a new gate_finished progress marker allows one fresh respawn");

  const spentAgain = factory.respawn({ task: "RESP1", provider: "pi/zai/glm-5.3", died_agent: "ag-3" });
  assert.equal(spentAgain.outcome, "refused");
  if (spentAgain.outcome === "refused") {
    assert.equal(spentAgain.code, "respawn-ceiling");
    assert.equal(spentAgain.event.rule, "respawn:already-spent");
  }

  // Exhaust Attempts 2 and 3 → respawn refuses at attempt-ceiling.
  await factory.claim({ task: "RESP1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  await factory.claim({ task: "RESP1", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  const atCeiling = factory.respawn({ task: "RESP1", provider: "pi/zai/glm-5.3", died_agent: "ag-4" });
  assert.equal(atCeiling.outcome, "refused");
  if (atCeiling.outcome === "refused") {
    assert.equal(atCeiling.code, "attempt-ceiling");
    assert.equal(atCeiling.event.rule, "respawn:attempt-ceiling");
  }

  // Validation refusals: invalid request, invalid task, unknown task.
  const badReq = factory.respawn({ task: "RESP1", provider: "pi/zai/glm-5.3", died_agent: "  " });
  assert.equal(badReq.outcome === "refused" && badReq.event.rule, "respawn:invalid-request");
  const badTask = factory.respawn({ task: "bad task", provider: "pi/zai/glm-5.3", died_agent: "ag-x" });
  assert.equal(badTask.outcome === "refused" && badTask.event.rule, "respawn:invalid-task");
  const unknown = factory.respawn({ task: "GHOST", provider: "pi/zai/glm-5.3", died_agent: "ag-x" });
  assert.equal(unknown.outcome === "refused" && unknown.event.rule, "respawn:unknown-task");
});

test("needsHuman corroborates attempt-ceiling and died-after-respawn against the ledger slice, refusing forged or mismatched evidence", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "NH-V12", workspace, gate: "false", artifact });

  const spawnOut = factory.requestSpawn({ task: "NH-V12", provider: "pi/zai/glm-5.3", arity: 1 });
  assert.equal(spawnOut.outcome, "dispatched");
  const spawnSeq = spawnOut.outcome === "dispatched" ? spawnOut.event.seq : 0;

  // Before any respawn, died-after-respawn refuses.
  assert.throws(
    () => factory.needsHuman({ task: "NH-V12", reason: "died-after-respawn", evidence: { spawn: spawnSeq, respawn: spawnSeq + 1 } }),
    factoryErrorCode("invalid-needs-human"),
  );

  const respawnOut = factory.respawn({ task: "NH-V12", provider: "pi/zai/glm-5.3", died_agent: "ag-1" });
  assert.equal(respawnOut.outcome, "dispatched");
  const respawnSeq = respawnOut.outcome === "dispatched" ? respawnOut.event.seq : 0;

  // Mismatched reason + evidence shape refuses.
  assert.throws(
    () => factory.needsHuman({ task: "NH-V12", reason: "died-after-respawn", evidence: { attempt: 3, gate: respawnSeq } as never }),
    factoryErrorCode("invalid-needs-human"),
  );
  // Forged spawn seq refuses.
  assert.throws(
    () => factory.needsHuman({ task: "NH-V12", reason: "died-after-respawn", evidence: { spawn: 999, respawn: respawnSeq } }),
    factoryErrorCode("invalid-needs-human"),
  );

  // Valid died-after-respawn appends needs_human.
  const diedLine = factory.needsHuman({
    task: "NH-V12",
    reason: "died-after-respawn",
    evidence: { spawn: spawnSeq, respawn: respawnSeq },
  });
  assert.equal(diedLine.reason, "died-after-respawn");
  assert.deepEqual(diedLine.evidence, { spawn: spawnSeq, respawn: respawnSeq });

  // Once a gate_finished lands after respawnSeq, that respawn is no longer an unprogressed death.
  const a1 = await factory.claim({ task: "NH-V12", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.throws(
    () => factory.needsHuman({ task: "NH-V12", reason: "died-after-respawn", evidence: { spawn: spawnSeq, respawn: respawnSeq } }),
    factoryErrorCode("invalid-needs-human"),
    "a gate_finished after respawn invalidates died-after-respawn for that earlier respawn",
  );

  // Attempt-ceiling requires attempt === 3 and a red gate_finished at attempt 3.
  assert.throws(
    () => factory.needsHuman({ task: "NH-V12", reason: "attempt-ceiling", evidence: { attempt: 1, gate: a1.gate.seq } }),
    factoryErrorCode("invalid-needs-human"),
  );
  assert.throws(
    () => factory.needsHuman({ task: "NH-V12", reason: "attempt-ceiling", evidence: { attempt: 3, gate: a1.gate.seq } }),
    factoryErrorCode("invalid-needs-human"),
    "a1's gate_finished is attempt 1, not 3",
  );

  await factory.claim({ task: "NH-V12", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  const a3 = await factory.claim({ task: "NH-V12", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(a3.attempt, 3);
  assert.equal(a3.verdict, "red");

  const ceilLine = factory.needsHuman({
    task: "NH-V12",
    reason: "attempt-ceiling",
    evidence: { attempt: 3, gate: a3.gate.seq },
  });
  assert.equal(ceilLine.reason, "attempt-ceiling");
  assert.deepEqual(ceilLine.evidence, { attempt: 3, gate: a3.gate.seq });
});





// ---- the Task worktree (v0.0.14, ADR 0010 §4/§5): spawn records it, claim and the choke bind to it ----

/** One git fact about a checkout, as a string — the worktree tests' `git rev-parse` shorthand. */
function gitFact(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A real linked worktree the way the driver's task-worktree.mjs allocates it — outside the project root, like `<stateDir>/projects/<slug>/worktrees/<task>`. */
function makeTaskWorktree(dir: string, workspace: string, task: string, base: string): string {
  const path = join(dir, "state", "worktrees", task);
  execFileSync("git", ["worktree", "add", "-b", `factory/${task}`, path, base], { cwd: workspace });
  return path;
}

test("spawn records the driver's worktree; worktreeFor reads it back, claim and the choke bind to it", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  const worktree = makeTaskWorktree(dir, workspace, "WTA", base);
  factory.setContract({ task: "WTA", workspace, gate: "true", artifact });
  const spawn = factory.requestSpawn({ task: "WTA", provider: "claude", arity: 1, worktree });
  assert.equal(spawn.outcome, "dispatched");
  if (spawn.outcome === "dispatched") {
    assert.equal(spawn.event.worktree, worktree, "the driver-level execution detail rides the spawn line");
  }
  assert.equal(factory.worktreeFor("WTA"), worktree);

  // The choke's binding (liveContractFor): the worktree and its subdirs bind
  // to the task's contract — the worktree sits OUTSIDE <project-root>, so
  // this is the binding that keeps a worktree agent contracted.
  assert.equal(factory.liveContractFor(worktree)?.task, "WTA");
  assert.equal(factory.liveContractFor(join(worktree, "src"))?.task, "WTA");
  assert.equal(factory.liveContractFor(workspace)?.task, "WTA", "the project root still binds its own contract too");
  assert.equal(factory.worktreeFor("NOPE"), undefined);

  // The claim executes in the worktree: the gate's cwd, the clean checks, and
  // the diff all read the worktree, and <project-root> never moves.
  writeFileSync(join(worktree, artifact), "export function pad(input: string, width: number): string {\n  return input.padEnd(width).slice(0, width);\n}\n");
  const claimed = gitCommitChanges(worktree, "work in the worktree");
  const outcome = await factory.claim({ task: "WTA", sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(outcome.verdict, "green", "the gate ran against the worktree tree");
  assert.equal(gitFact(workspace, ["rev-parse", "HEAD"]), base, "the project root never moved");
  assert.equal(gitFact(workspace, ["status", "--porcelain"]), "", "the project root stayed clean");
  assert.equal(gitFact(worktree, ["rev-parse", "HEAD"]), claimed);

  // A spawn without a worktree (the legacy spelling) records no field, and
  // worktreeFor stays undefined — the claim falls back to the contract workspace.
  const dir2 = makeTempDir();
  disposeDir(t, dir2);
  const { workspace: ws2, artifact: artifact2, sha: base2 } = makeWorkspace(dir2);
  factory.setContract({ task: "WTB", workspace: ws2, gate: "true", artifact: artifact2 });
  const legacy = factory.requestSpawn({ task: "WTB", provider: "claude", arity: 1 });
  assert.equal(legacy.outcome, "dispatched");
  if (legacy.outcome === "dispatched") assert.equal("worktree" in legacy.event, false);
  assert.equal(factory.worktreeFor("WTB"), undefined);
  const legacyOutcome = await factory.claim({ task: "WTB", sha: base2, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(legacyOutcome.verdict, "green", "no worktree — the claim runs at the contract workspace, v0.0.5's law");
});

test("re-contract preserves the live worktree and original base so its commits still claim and land", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });
  const worktree = makeTaskWorktree(dir, workspace, "RECONTRACT", base);
  factory.setContract({ task: "RECONTRACT", workspace, gate: "true", artifact, scope: ["src"] });
  assert.equal(factory.requestSpawn({ task: "RECONTRACT", provider: "claude", arity: 1, worktree }).outcome, "dispatched");
  writeFileSync(join(worktree, artifact), "export const implemented = true;\n");
  const claimed = gitCommitChanges(worktree, "work before re-contract");
  writeFileSync(join(workspace, "other.txt"), "root advanced\n");
  const rootHead = gitCommitChanges(workspace, "advance root");

  const contract = factory.setContract({ task: "RECONTRACT", workspace, gate: "true", artifact, scope: ["src", "test"] });
  assert.equal(contract.base, base, "scope changes retain the branch's original diff base");
  assert.notEqual(contract.base, rootHead);
  assert.equal(factory.worktreeFor("RECONTRACT"), worktree);
  assert.equal(factory.liveContractFor(worktree)?.seq, contract.seq);
  assert.equal(factory.liveContractFor(join(worktree, "src"))?.seq, contract.seq);
  assert.equal((await factory.claim({ task: "RECONTRACT", sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
  assert.equal((await factory.accept({ task: "RECONTRACT", attempt: 1, accepted_by: "lead" })).landing, "landed");
  assert.equal(spawnSync("git", ["merge-base", "--is-ancestor", claimed, "HEAD"], { cwd: workspace }).status, 0);
  assert.equal(readFileSync(join(workspace, artifact), "utf8"), "export const implemented = true;\n");
});

test("re-contract treats an empty base as omitted and still honors an explicit base", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });
  const worktree = makeTaskWorktree(dir, workspace, "BASE", base);
  factory.setContract({ task: "BASE", workspace, gate: "true", artifact });
  factory.requestSpawn({ task: "BASE", provider: "claude", arity: 1, worktree });
  writeFileSync(join(workspace, "other.txt"), "root advanced\n");
  const rootHead = gitCommitChanges(workspace, "advance root");
  assert.equal(factory.setContract({ task: "BASE", workspace, gate: "true", artifact, base: "" }).base, base);
  assert.equal(factory.setContract({ task: "BASE", workspace, gate: "true", artifact, base: rootHead }).base, rootHead);
});

test("re-contract never resurrects a removed worktree or history purged by project reset", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });
  const worktree = makeTaskWorktree(dir, workspace, "REMOVED", base);
  factory.setContract({ task: "REMOVED", workspace, gate: "true", artifact });
  factory.requestSpawn({ task: "REMOVED", provider: "claude", arity: 1, worktree });
  execFileSync("git", ["worktree", "remove", "--force", worktree], { cwd: workspace });
  writeFileSync(join(workspace, "other.txt"), "root advanced\n");
  const rootHead = gitCommitChanges(workspace, "advance root");
  const contract = factory.setContract({ task: "REMOVED", workspace, gate: "true", artifact });
  assert.equal(contract.base, rootHead, "a missing worktree gets a fresh base");
  assert.equal(factory.worktreeFor("REMOVED"), undefined);
  assert.equal(factory.liveContractFor(worktree), undefined);

  factory.resetProject(workspace);
  const remainingWorktree = makeTaskWorktree(dir, workspace, "RESET", rootHead);
  factory.setContract({ task: "RESET", workspace, gate: "true", artifact });
  factory.requestSpawn({ task: "RESET", provider: "claude", arity: 1, worktree: remainingWorktree });
  factory.resetProject(workspace);
  assert.equal(existsSync(remainingWorktree), true, "reset may leave a directory behind");
  factory.setContract({ task: "RESET", workspace, gate: "true", artifact });
  assert.equal(factory.worktreeFor("RESET"), undefined, "purged history cannot restore an old worktree");
  assert.equal(factory.liveContractFor(remainingWorktree), undefined);
});

test("a new epoch spawn supersedes the inherited worktree binding", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });
  const worktree = makeTaskWorktree(dir, workspace, "REPLACED", base);
  factory.setContract({ task: "REPLACED", workspace, gate: "true", artifact });
  factory.requestSpawn({ task: "REPLACED", provider: "claude", arity: 1, worktree });
  factory.setContract({ task: "REPLACED", workspace, gate: "true", artifact });
  assert.equal(factory.worktreeFor("REPLACED"), worktree);
  assert.equal(factory.requestSpawn({ task: "REPLACED", provider: "claude", arity: 1 }).outcome, "dispatched");
  assert.equal(factory.worktreeFor("REPLACED"), undefined, "a legacy spawn replaces the previous task execution");
  assert.equal(factory.liveContractFor(worktree), undefined);
});

test("acceptance retires the worktree binding too — the choke does not outlive the task", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });
  const worktree = makeTaskWorktree(dir, workspace, "WTC", base);
  factory.setContract({ task: "WTC", workspace, gate: "true", artifact });
  factory.requestSpawn({ task: "WTC", provider: "claude", arity: 1, worktree });
  assert.equal(factory.liveContractFor(worktree)?.task, "WTC");
  factory.ledger.append({ event: "attempt_accepted", task: "WTC", attempt: 1 });
  assert.equal(factory.liveContractFor(worktree), undefined, "accepted — the worktree binds no live contract either");
  assert.equal(factory.worktreeFor("WTC"), undefined, "a retired task no longer resolves its worktree");
});

// ---- same-Project parallel Tasks (v0.0.14, ADR 0010 §4): the worktree exemption of the H1/H2 guard ----

test("two Tasks of one Project contract and run concurrently when their scopes are disjoint", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });

  // Same <project-root>, disjoint scope globs: both contracts land, both
  // spawns dispatch — each Task executes in its own worktree, so the
  // single-checkout collision the H1/H2 guard exists for cannot happen.
  factory.setContract({ task: "PP1", workspace, gate: "true", artifact, scope: ["src/"] });
  factory.setContract({ task: "PP2", workspace, gate: "true", artifact, scope: ["docs/"] });
  assert.equal(factory.requestSpawn({ task: "PP1", provider: "claude", arity: 1 }).outcome, "dispatched");
  assert.equal(factory.requestSpawn({ task: "PP2", provider: "claude", arity: 1 }).outcome, "dispatched");
});

test("the exemption is the declared boundary: overlapping scopes, an unscoped sibling, and nesting still refuse", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "PO1", workspace, gate: "true", artifact, scope: ["src"] });

  // Overlap: src/format.ts sits inside src — one boundary, two owners, refused.
  assert.throws(
    () => factory.setContract({ task: "PO2", workspace, gate: "true", artifact, scope: ["src/format.ts"] }),
    (err: unknown) => err instanceof FactoryError && err.code === "workspace-conflict" && /overlap/.test(err.message),
    "overlapping scopes refuse, naming the overlap",
  );
  // ADR 0028 §2: unscoped siblings on the same Project root are permitted (each Task gets its own isolated worktree).
  assert.equal(factory.setContract({ task: "PO3", workspace, gate: "true", artifact }).event, "contract_set");
  const dir2 = makeTempDir();
  disposeDir(t, dir2);
  const { workspace: ws2, artifact: artifact2 } = makeWorkspace(dir2);
  const factory2 = createFactory({ stateDir: join(dir2, "state") });
  factory2.setContract({ task: "PO4", workspace: ws2, gate: "true", artifact: artifact2 });
  assert.equal(
    factory2.setContract({ task: "PO5", workspace: ws2, gate: "true", artifact: artifact2, scope: ["docs/"] }).event,
    "contract_set",
  );
  // Nesting never rides the exemption — only the SAME tree does.
  const deep = join(workspace, "deep");
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "x.ts"), "x\n");
  gitCommitChanges(workspace, "add deep dir");
  assert.throws(
    () => factory.setContract({ task: "PO6", workspace: deep, gate: "true", artifact, scope: ["deep/"] }),
    (err: unknown) => err instanceof FactoryError && err.code === "workspace-conflict" && /sits inside/.test(err.message),
  );
  // And the spawn-time arm carries the same exemption: two disjoint scoped
  // siblings of one tree both dispatch (the single-checkout collision the
  // arm exists for cannot happen when each runs in its own worktree).
  const factory3 = createFactory({ stateDir: join(dir2, "state3") });
  factory3.setContract({ task: "PO7", workspace: ws2, gate: "true", artifact: artifact2, scope: ["src"] });
  factory3.setContract({ task: "PO8", workspace: ws2, gate: "true", artifact: artifact2, scope: ["docs"] });
  assert.equal(factory3.requestSpawn({ task: "PO7", provider: "claude", arity: 1 }).outcome, "dispatched");
  assert.equal(factory3.requestSpawn({ task: "PO8", provider: "claude", arity: 1 }).outcome, "dispatched");
});

// ---- accept authority (ADR 0030): Lead owns semantic review; Needs-human still requires escalation ----

/** A green attempt on a fresh contract, the lead-rule tests' shared setup. */
async function greenAttempt(dir: string, task: string): Promise<{ factory: ReturnType<typeof createFactory>; workspace: string; artifact: string }> {
  const { workspace, artifact } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task, workspace, gate: "true", artifact });
  writeFileSync(join(workspace, artifact), "export function pad(input: string, width: number): string {\n  return input.padEnd(width).slice(0, width);\n}\n");
  const sha = gitCommitChanges(workspace, `green ${task}`);
  const outcome = await factory.claim({ task, sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(outcome.verdict, "green");
  return { factory, workspace, artifact };
}

test("accept authority: the Lead accepts a green attempt with no fresh-eyes CONCERN", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { factory } = await greenAttempt(dir, "LA1");

  const accepted = await factory.accept({ task: "LA1", attempt: 1, accepted_by: "lead" });
  assert.equal(accepted.event, "attempt_accepted");
  assert.equal(accepted.accepted_by, "lead");
});

for (const outcome of ["pending", "incomplete", "failed", "concern", "clear"] as const) {
  test(`Lead accepts historical GREEN evidence with ${outcome} Fresh-eyes state after restart`, async (t) => {
    const dir = makeTempDir();
    disposeDir(t, dir);
    const { workspace, artifact, sha } = makeWorkspace(dir);
    const stateDir = join(dir, "state");
    const factory = createFactory({ stateDir });
    factory.ledger.append({ event: "contract_set", task: "LEGACY", workspace, artifact, gate: "true", base: sha, freshEyes: true });
    factory.ledger.append({ event: "claim_reported", task: "LEGACY", attempt: 1, sha });
    factory.ledger.append({ event: "gate_finished", task: "LEGACY", attempt: 1, verdict: "green", exit: 0, note: "", sha });
    if (outcome === "failed" || outcome === "concern" || outcome === "clear") {
      factory.ledger.append({ event: "fresh_eyes_written", task: "LEGACY", attempt: 1, model: "legacy", outcome, finding: "historical", durationMs: 1 });
    }
    if (outcome !== "pending") factory.ledger.append({ event: "report_written", task: "LEGACY", attempt: 1, path: "Report.md" });
    const state = projectTask(factory.ledger.events, "LEGACY");
    assert.equal(state.attempts[0]!.reviewState, outcome);
    assert.equal(state.attempts[0]!.leadEligible, true);
    const restarted = createFactory({ stateDir });
    assert.equal((await restarted.accept({ task: "LEGACY", attempt: 1, accepted_by: "lead", authority: "lead" })).accepted_by, "lead");
    assert.equal(projectTask(restarted.ledger.events, "LEGACY").attempts[0]!.leadEligible, false, "settled attempts cannot be accepted again");
  });
}

test("a task in needs_human refuses the Lead until activity displaces the marker", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { factory } = await greenAttempt(dir, "LA4");

  // The stall's named end after the green verdict: a denial that survived its poke.
  factory.repoke("LA4", "ag-1");
  const repoke = factory.ledger.eventsFor("LA4").findLast((e) => e.event === "repoke_dispatched");
  const denial = factory.ledger.append({ event: "permit_denied", task: "LA4", agent: "ag-1", name: "Bash", kind: "tool", command: "rm -rf /", rule: "policy:S2-outside-writable", reason: "r" });
  factory.needsHuman({ task: "LA4", reason: "denied-again", evidence: { denial: denial.seq, repoke: repoke?.seq ?? 0 } });

  await assert.rejects(
    factory.accept({ task: "LA4", attempt: 1, accepted_by: "lead" }),
    (err: unknown) => err instanceof FactoryError && err.code === "lead-accept-refused" && /needs_human/.test(err.message),
  );
  assert.equal(factory.ledger.eventsFor("LA4").some((e) => e.event === "attempt_accepted"), false);
  // The Owner's override stands over the escalation too.
  assert.equal((await factory.accept({ task: "LA4", attempt: 1, accepted_by: "owner" })).accepted_by, "owner");

  // Displacement: an Owner answer wakes the task, a new green attempt lands,
  // and the Lead may accept THAT attempt (ADR 0010 §3 — corrective work within the ceiling).
  const dir2 = makeTempDir();
  disposeDir(t, dir2);
  const { factory: f2, workspace } = await greenAttempt(dir2, "LA5");
  const denial2 = f2.ledger.append({ event: "permit_denied", task: "LA5", agent: "ag-1", name: "Bash", kind: "tool", command: "x", rule: "policy:S2-outside-writable", reason: "r" });
  const poke2 = f2.repoke("LA5", "ag-1");
  assert.equal(poke2.outcome, "dispatched");
  const repoke2 = f2.ledger.eventsFor("LA5").findLast((e) => e.event === "repoke_dispatched");
  f2.needsHuman({ task: "LA5", reason: "denied-again", evidence: { denial: denial2.seq, repoke: repoke2?.seq ?? 0 } });
  await assert.rejects(f2.accept({ task: "LA5", attempt: 1, accepted_by: "lead" }), factoryErrorCode("lead-accept-refused"));
  // Wake-up: new spawn, new attempt, green again — the marker is displaced.
  f2.requestSpawn({ task: "LA5", provider: "claude", arity: 1 });
  writeFileSync(join(workspace, "src", "format.ts"), "export function pad(input: string, width: number): string {\n  return input.padEnd(width, \"0\").slice(0, width);\n}\n");
  const sha2 = gitCommitChanges(workspace, "corrective work");
  const second = await f2.claim({ task: "LA5", sha: sha2, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(second.verdict, "green");
  assert.equal((await f2.accept({ task: "LA5", attempt: second.attempt, accepted_by: "lead" })).accepted_by, "lead");
});

test("accepted_by stays the submitting shell's verbatim stamp outside the seat names (the v0.0.9 law)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { factory } = await greenAttempt(dir, "LA6");

  // A delegated agent's id is not one of the three seats — it records
  // verbatim, with no Lead privileges attached to an unnamed seat.
  const stamped = await factory.accept({ task: "LA6", attempt: 1, accepted_by: "agent-supervisor-1" });
  assert.equal(stamped.accepted_by, "agent-supervisor-1");
});

// ---- landing on Accept (v0.0.14, ADR 0010 §4): claimedCommit into <project-root>, worktree removed ----

test("landing: a green worktree attempt fast-forwards into <project-root>, the worktree goes, factory/<task> survives", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  const worktree = makeTaskWorktree(dir, workspace, "LW1", base);
  factory.setContract({ task: "LW1", workspace, gate: "true", artifact });
  factory.requestSpawn({ task: "LW1", provider: "claude", arity: 1, worktree });

  writeFileSync(join(worktree, artifact), "export function pad(input: string, width: number): string {\n  return input.padEnd(width).slice(0, width);\n}\n");
  const claimed = gitCommitChanges(worktree, "the verified work");
  const outcome = await factory.claim({ task: "LW1", sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(outcome.verdict, "green");

  const accepted = await factory.accept({ task: "LW1", attempt: 1, accepted_by: "lead" });
  assert.equal(accepted.landing, "landed");
  assert.equal(accepted.landingNote, undefined);
  assert.equal(gitFact(workspace, ["rev-parse", "HEAD"]), claimed, "the root's branch fast-forwarded to the verified commit");
  assert.equal(gitFact(workspace, ["status", "--porcelain"]), "", "landing left the root clean");
  assert.equal(existsSync(worktree), false, "the temporary worktree is removed");
  assert.equal(gitFact(workspace, ["rev-parse", "--verify", "factory/LW1"]), claimed, "branch factory/<task> survives the landing");
});

test("landing on a root that advanced: merge --no-ff brings the attempt's whole range in", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  const worktree = makeTaskWorktree(dir, workspace, "LW2", base);
  factory.setContract({ task: "LW2", workspace, gate: "true", artifact });
  factory.requestSpawn({ task: "LW2", provider: "claude", arity: 1, worktree });

  writeFileSync(join(worktree, artifact), "export function pad(input: string, width: number): string {\n  return input.padEnd(width).slice(0, width);\n}\n");
  const claimed = gitCommitChanges(worktree, "the verified work");
  // Meanwhile the project root advanced on its own.
  writeFileSync(join(workspace, "other.txt"), "root work\n");
  const rootMoved = gitCommitChanges(workspace, "the root advanced");
  assert.equal(await factory.claim({ task: "LW2", sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }).then((o) => o.verdict), "green");

  const accepted = await factory.accept({ task: "LW2", attempt: 1 });
  assert.equal(accepted.landing, "landed");
  assert.notEqual(gitFact(workspace, ["rev-parse", "HEAD"]), claimed, "a merge commit sits on top, not a fast-forward");
  assert.notEqual(gitFact(workspace, ["rev-parse", "HEAD"]), rootMoved);
  assert.equal(spawnSync("git", ["merge-base", "--is-ancestor", claimed, "HEAD"], { cwd: workspace }).status, 0, "the verified range is in the root's history");
  assert.ok(existsSync(join(workspace, "other.txt")), "the root's own work is intact");
  assert.match(readFileSync(join(workspace, artifact), "utf8"), /padEnd/, "the attempt's work landed too");
  assert.equal(gitFact(workspace, ["status", "--porcelain"]), "");
  assert.equal(existsSync(worktree), false);
});

test("a dirty root lands pending-conflict: the acceptance records, the branch and the worktree survive", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  const worktree = makeTaskWorktree(dir, workspace, "LW3", base);
  factory.setContract({ task: "LW3", workspace, gate: "true", artifact });
  factory.requestSpawn({ task: "LW3", provider: "claude", arity: 1, worktree });

  writeFileSync(join(worktree, artifact), "export function pad(input: string, width: number): string {\n  return input.padEnd(width).slice(0, width);\n}\n");
  const claimed = gitCommitChanges(worktree, "the verified work");
  assert.equal((await factory.claim({ task: "LW3", sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");
  // The Owner has uncommitted edits at the root — landing must not touch them.
  writeFileSync(join(workspace, "dirt.txt"), "uncommitted\n");

  const accepted = await factory.accept({ task: "LW3", attempt: 1, accepted_by: "owner" });
  assert.equal(accepted.landing, "pending-conflict");
  assert.equal(factory.worktreeFor("LW3"), worktree, "pending landing keeps its worktree binding");
  assert.equal(factory.liveContractFor(worktree)?.task, "LW3", "the write fence stays bound until landing succeeds");
  assert.match(accepted.landingNote ?? "", /not clean/);
  assert.equal(gitFact(workspace, ["rev-parse", "HEAD"]), base, "the root never moved");
  assert.ok(readFileSync(join(workspace, "dirt.txt"), "utf8") === "uncommitted\n", "the dirty edit is untouched");
  assert.equal(existsSync(worktree), true, "the worktree survives a pending-conflict landing");
  assert.equal(gitFact(workspace, ["rev-parse", "--verify", "factory/LW3"]), claimed, "the verified work is never lost");
});

test("a merge conflict lands pending-conflict with the root left clean — the conflict is named, never lived in", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  const worktree = makeTaskWorktree(dir, workspace, "LW4", base);
  factory.setContract({ task: "LW4", workspace, gate: "true", artifact });
  factory.requestSpawn({ task: "LW4", provider: "claude", arity: 1, worktree });

  writeFileSync(join(worktree, artifact), "export const worktreeSide = 1;\n");
  const claimed = gitCommitChanges(worktree, "the verified work");
  // The root edits the SAME file differently and commits — a true merge conflict.
  writeFileSync(join(workspace, artifact), "export const rootSide = 2;\n");
  const rootMoved = gitCommitChanges(workspace, "the root advanced conflicting");
  assert.equal((await factory.claim({ task: "LW4", sha: claimed, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })).verdict, "green");

  const accepted = await factory.accept({ task: "LW4", attempt: 1 });
  assert.equal(accepted.landing, "pending-conflict");
  assert.match(accepted.landingNote ?? "", /conflict/i, "the reason names the conflict");
  assert.equal(gitFact(workspace, ["rev-parse", "HEAD"]), rootMoved, "the root stays at its own commit — the failed merge is aborted");
  assert.equal(gitFact(workspace, ["status", "--porcelain"]), "", "the root is left clean, not mid-merge");
  assert.equal(readFileSync(join(workspace, artifact), "utf8"), "export const rootSide = 2;\n", "the root's own edit is untouched");
  assert.equal(existsSync(worktree), true);
  assert.equal(gitFact(workspace, ["rev-parse", "--verify", "factory/LW4"]), claimed, "the verified work waits on its branch for the Lead to resolve");
});

test("two same-Project Tasks run their claims concurrently in sibling worktrees — no collision, root untouched", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  const wtA = makeTaskWorktree(dir, workspace, "PR1", base);
  const wtB = makeTaskWorktree(dir, workspace, "PR2", base);
  factory.setContract({ task: "PR1", workspace, gate: "true", artifact: "src/format.ts", scope: ["src/one"] });
  factory.setContract({ task: "PR2", workspace, gate: "true", artifact: "src/format.ts", scope: ["src/two"] });
  for (const [task, wt] of [["PR1", wtA], ["PR2", wtB]] as const) {
    const spawn = factory.requestSpawn({ task, provider: "claude", arity: 1, worktree: wt });
    assert.equal(spawn.outcome, "dispatched", `${task} dispatched in its own worktree`);
  }
  // Both agents work in their own trees; the claims run interleaved.
  mkdirSync(join(wtA, "src", "one"), { recursive: true });
  writeFileSync(join(wtA, "src", "one", "a.ts"), "export const a = 1;\n");
  mkdirSync(join(wtB, "src", "two"), { recursive: true });
  writeFileSync(join(wtB, "src", "two", "b.ts"), "export const b = 2;\n");
  const shaA = gitCommitChanges(wtA, "task one");
  const shaB = gitCommitChanges(wtB, "task two");
  const [first, second] = await Promise.all([factory.claim({ task: "PR1", sha: shaA, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }), factory.claim({ task: "PR2", sha: shaB, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } })]);
  assert.equal(first.verdict, "green");
  assert.equal(second.verdict, "green");
  assert.equal(gitFact(workspace, ["rev-parse", "HEAD"]), base, "the root sat at base through both runs");
  assert.equal(gitFact(workspace, ["status", "--porcelain"]), "");
  // And both land independently: accept PR1, its work shows in the root; PR2's branch waits untouched.
  const accepted = await factory.accept({ task: "PR1", attempt: 1, accepted_by: "lead" });
  assert.equal(accepted.landing, "landed");
  assert.ok(existsSync(join(workspace, "src", "one", "a.ts")), "PR1's verified work is in the root");
  assert.equal(gitFact(workspace, ["rev-parse", "--verify", "factory/PR2"]), shaB, "PR2's verified work waits on its branch");
});

test("re-contracting an unaccepted task after MAX_ATTEMPTS and needs_human opens a fresh Contract epoch, resetting attempts and needs_human while preserving prior ledger events (v0.0.24)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });

  // Epoch 1: contract T-01 with a failing gate, spawn, exhaust 3 attempts, and record needs_human.
  const c1 = factory.setContract({ task: "T-01", workspace, gate: "false", artifact });
  const sp1 = factory.requestSpawn({ task: "T-01", provider: "opencode/nemotron", arity: 1 });
  assert.equal(sp1.outcome, "dispatched");
  const a1 = await factory.claim({ task: "T-01", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  const a2 = await factory.claim({ task: "T-01", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  const a3 = await factory.claim({ task: "T-01", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(a1.attempt, 1);
  assert.equal(a2.attempt, 2);
  assert.equal(a3.attempt, 3);
  assert.equal(a3.verdict, "red");
  factory.needsHuman({ task: "T-01", reason: "attempt-ceiling", evidence: { attempt: 3, gate: a3.gate.seq } });

  assert.equal(factory.attemptsOf("T-01").length, 3);
  assert.equal(factory.isNeedsHuman("T-01"), true);
  assert.equal(factory.activeSpawnOf("T-01")?.seq, sp1.event.seq);
  assert.equal(factory.lastProgressSeq("T-01"), a3.gate.seq);

  const epoch1EventCount = factory.ledger.eventsFor("T-01").length;
  const epoch1Seqs = factory.ledger.eventsFor("T-01").map((e) => e.seq);

  // Epoch 2: re-contract T-01 with a passing gate.
  const c2 = factory.setContract({ task: "T-01", workspace, gate: "true", artifact, description: "Fresh wave" });
  assert.ok(c2.seq > c1.seq);
  assert.equal(factory.contractFor("T-01")?.seq, c2.seq);
  assert.equal(factory.contractFor("T-01")?.gate, "true");
  assert.deepEqual(factory.attemptsOf("T-01"), []);
  assert.equal(factory.isNeedsHuman("T-01"), false);
  assert.equal(factory.activeSpawnOf("T-01"), undefined);
  assert.equal(factory.lastProgressSeq("T-01"), 0);

  // Spawn and claim in the new epoch continue monotonically at attempt 4, and Lead can accept.
  const sp2 = factory.requestSpawn({ task: "T-01", provider: "opencode/nemotron", arity: 1 });
  assert.equal(sp2.outcome, "dispatched");
  assert.equal(factory.activeSpawnOf("T-01")?.seq, sp2.event.seq);
  assert.equal(factory.lastProgressSeq("T-01"), sp2.event.seq);

  const epoch2Attempt1 = await factory.claim({ task: "T-01", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(epoch2Attempt1.attempt, 4);
  assert.equal(epoch2Attempt1.verdict, "green");
  assert.equal(factory.attemptsOf("T-01").length, 1);
  assert.equal(factory.attemptsOf("T-01")[0]?.attempt, 4);
  assert.equal(factory.attemptsOf("T-01")[0]?.verdict, "green");

  const report = readFileSync(epoch2Attempt1.reportPath, "utf8");
  assert.ok(report.includes("- Attempt: 4 (1 of 1 in epoch)"), "report in epoch 2 shows monotonic attempt and epoch ordinal");
  assert.ok(report.includes("- Contract: `true` green"), "report in epoch 2 uses epoch 2's contract");

  const accepted = await factory.accept({ task: "T-01", attempt: 4, accepted_by: "lead" });
  assert.equal(accepted.event, "attempt_accepted");
  assert.equal(accepted.attempt, 4);

  // All historical events from epoch 1 remain untouched in the append-only ledger.
  const allForTask = factory.ledger.eventsFor("T-01");
  assert.deepEqual(allForTask.slice(0, epoch1EventCount).map((e) => e.seq), epoch1Seqs);
});

test("resetProject purges target project tasks, events, reports, and gate logs while preserving other projects (v0.0.24)", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace: wsA, artifact, sha: shaA } = makeWorkspace(dir);
  const wsB = join(dir, "wsB");
  mkdirSync(join(wsB, "src"), { recursive: true });
  writeFileSync(join(wsB, artifact), "export function pad() { return 'b'; }\n");
  const shaB = gitCommitAll(wsB);

  const stateDir = join(dir, "state");
  const slugA = "projA-111111";
  const slugB = "projB-222222";
  mkdirSync(join(stateDir, "projects", slugA), { recursive: true });
  mkdirSync(join(stateDir, "projects", slugB), { recursive: true });

  const factory = createFactory({ stateDir });
  factory.setContract({ task: "A-1", workspace: wsA, gate: "echo gateA", artifact });
  factory.setContract({ task: "B-1", workspace: wsB, gate: "echo gateB", artifact });

  const claimA = await factory.claim({ task: "A-1", sha: shaA, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  const claimB = await factory.claim({ task: "B-1", sha: shaB, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(claimA.verdict, "green");
  assert.equal(claimB.verdict, "green");
  await factory.accept({ task: "A-1", attempt: 1 });

  // Also record a git_blocked line inside wsA and a project-scoped report file under projects/<slugA>.
  factory.ledger.append({
    event: "git_blocked",
    command: "git push",
    rule: "git:push",
    reason: "push is forbidden",
    cwd: wsA,
    blockId: "blk-1",
  });

  const scopedReportA = join(stateDir, "projects", slugA, "report-A-1-1.md");
  writeFileSync(scopedReportA, "# Scoped report\n");

  assert.equal(existsSync(claimA.reportPath), true);
  assert.equal(existsSync(claimB.reportPath), true);
  assert.equal(existsSync(scopedReportA), true);

  const res = factory.resetProject(wsA, slugA);
  assert.deepEqual(res.tasks, ["A-1"]);
  assert.ok(res.purgedEvents >= 6, `expected at least 6 purged events, got ${res.purgedEvents}`);
  assert.ok(res.removedFiles >= 2, `expected at least 2 removed files, got ${res.removedFiles}`);

  // Project A's contract, events, and report/gate files are gone.
  assert.equal(factory.contractFor("A-1"), undefined);
  assert.equal(factory.liveContractFor(wsA), undefined);
  assert.deepEqual(factory.ledger.eventsFor("A-1"), []);
  assert.equal(existsSync(claimA.reportPath), false);
  assert.equal(existsSync(scopedReportA), false);

  // Project B's contract, events, and report/gate files remain intact.
  assert.equal(factory.contractFor("B-1")?.workspace, wsB);
  assert.equal(factory.ledger.eventsFor("B-1").length, 5);
  assert.equal(existsSync(claimB.reportPath), true);

  // Task A-1 can now be contracted fresh at Attempt 1 (not blocked by prior acceptance).
  const recontracted = factory.setContract({ task: "A-1", workspace: wsA, gate: "true", artifact });
  assert.equal(recontracted.task, "A-1");
});

test("ADR 0030: Lead contracts leave Fresh-eyes off for all identities and retain explicit legacy validation", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace } = makeWorkspace(dir);

  // A usable lane never enables Fresh-eyes implicitly, including correlated Lead callers.
  const stateDirUsable = join(dir, "state-usable");
  const correlations = new CorrelationRegistry(stateDirUsable);
  const leadCorr = correlations.issue({ role: "lead", projectSlug: "proj-1", projectRoot: workspace, agentId: "agent-lead-99" });
  const factoryUsable = createFactory({ stateDir: stateDirUsable, eyeCliProbe: () => true });

  const cSeat = factoryUsable.setContract({
    task: "SD-1",
    workspace,
    gate: "true",
    artifact: "src/format.ts",
    scope: ["src/one"],
    seat: "lead",
    by: "some-agent",
    description: FOUR_PART_BRIEF,
  });
  assert.equal(cSeat.freshEyes, undefined, "Lead defaults to Gate-only");

  const cByLead = factoryUsable.setContract({
    task: "SD-2",
    workspace,
    gate: "true",
    artifact: "src/format.ts",
    scope: ["src/two"],
    by: "lead",
  });
  assert.equal(cByLead.freshEyes, undefined, "Lead defaults to Gate-only");

  const cCorr = factoryUsable.setContract({
    task: "SD-3",
    workspace,
    gate: "true",
    artifact: "src/format.ts",
    scope: ["src/three"],
    by: leadCorr.agentId,
  });
  assert.equal(cCorr.freshEyes, undefined, "Lead defaults to Gate-only");

  // Explicit freshEyes: false from Lead opts out even when the lane is usable.
  const cOptOut = factoryUsable.setContract({
    task: "SD-4",
    workspace,
    gate: "true",
    artifact: "src/format.ts",
    scope: ["src/four"],
    seat: "lead",
    by: "lead",
    freshEyes: false,
    description: FOUR_PART_BRIEF,
  });
  assert.equal(cOptOut.freshEyes, undefined, "Lead passing freshEyes: false omits freshEyes");
  assert.equal("freshEyes" in cOptOut, false);

  // Owner (non-Lead) omitting freshEyes leaves freshEyes off even when lane is usable.
  const cOwner = factoryUsable.setContract({
    task: "SD-5",
    workspace,
    gate: "true",
    artifact: "src/format.ts",
    scope: ["src/five"],
    by: "owner",
  });
  assert.equal(cOwner.freshEyes, undefined, "Owner omitting freshEyes leaves freshEyes off");

  // 2. Unusable freshEyes lane: Lead omitting freshEyes degrades gracefully to off, while explicit freshEyes: true fails fast.
  const stateDirUnusable = join(dir, "state-unusable");
  const factoryUnusable = createFactory({ stateDir: stateDirUnusable, eyeCliProbe: () => false });

  const cDegraded = factoryUnusable.setContract({
    task: "SD-6",
    workspace,
    gate: "true",
    artifact: "src/format.ts",
    scope: ["src/six"],
    seat: "lead",
    by: "lead",
    description: FOUR_PART_BRIEF,
  });
  assert.equal(cDegraded.freshEyes, undefined, "Lead omitting freshEyes on an unusable lane succeeds with freshEyes omitted");
  assert.equal("freshEyes" in cDegraded, false);

  assert.throws(
    () =>
      factoryUnusable.setContract({
        task: "SD-7",
        workspace,
        gate: "true",
        artifact: "src/format.ts",
        scope: ["src/seven"],
        seat: "lead",
        by: "lead",
        freshEyes: true,
        description: FOUR_PART_BRIEF,
      }),
    factoryErrorCode("eye-unconfigured"),
    "Lead explicitly passing freshEyes: true on an unusable lane still fails fast with eye-unconfigured",
  );
});



test("same-project contracts reject overlap under glob scopes and permit disjoint static prefixes", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const cases: [string, string, boolean][] = [
    ["tests/e2e/**", "tests/e2e/smoke.spec.ts", true],
    ["src/**/*.ts", "src/*.js", true],
    ["src/component*.ts", "src/components/**", true],
    ["src/**/*.ts", "docs/**", false],
    ["src", "src-other/**", false],
  ];
  cases.forEach(([first, second, overlap], index) => {
    const factory = createFactory({ stateDir: join(dir, `factory-${index}`) });
    factory.setContract({ task: "FIRST", workspace, gate: "true", artifact, scope: [first] });
    const setSecond = () => factory.setContract({ task: "SECOND", workspace, gate: "true", artifact, scope: [second] });
    if (overlap) assert.throws(setSecond, factoryErrorCode("workspace-conflict"), `${first} overlaps ${second}`);
    else assert.doesNotThrow(setSecond, `${first} is disjoint from ${second}`);
  });
});

// ---- the v0.0.38 Project-scoped station lanes at contract time (ADR 0026 §1) ------------------

/** Writes one Project's lanes.json override under `<stateDir>/projects/<slug>/`. */
function writeProjectLaneOverrides(stateDir: string, slug: string, lanes: Record<string, string>): void {
  mkdirSync(join(stateDir, "projects", slug), { recursive: true });
  writeFileSync(join(stateDir, "projects", slug, "lanes.json"), `${JSON.stringify(lanes, null, 2)}\n`);
}

test("v0.0.38 (ADR 0026 §1): setContract resolves the freshEyes and watch lanes from the Contract workspace's Project", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const project = resolveProject(workspace);
  assert.ok(project.ok, project.ok ? "" : project.reason);
  const stateDir = join(dir, "factory");
  writeProjectLaneOverrides(stateDir, project.slug, { freshEyes: "claude/claude-sonnet-4-6", watch: "claude/claude-opus-4-6" });

  // The fail-fast probes vouch for the PROJECT's lanes — the machine table
  // (absent here, so the default would be pi/zai/glm-5.3) never answers.
  const eyeProbes: string[] = [];
  const watchProbes: string[] = [];
  const factory = createFactory({
    stateDir,
    eyeCliProbe: (lane) => (eyeProbes.push(lane), true),
    watchCopilotProbe: (lane) => (watchProbes.push(lane), true),
  });
  const contract = factory.setContract({ task: "PSC1", workspace, gate: "true", artifact, freshEyes: true, watch: true });
  assert.equal(contract.freshEyes, true);
  assert.equal(contract.watch, true);
  assert.deepEqual(eyeProbes, ["claude/claude-sonnet-4-6"], "the eye probe vouches for the Project's lane");
  assert.deepEqual(watchProbes, ["claude/claude-opus-4-6"], "the watch probe vouches for the Project's lane");

  // A Project lane whose CLI the host refuses fails fast on the PROJECT lane
  // — the refusal names it, proving the machine default was never consulted.
  const refusing = createFactory({ stateDir: join(dir, "factory-refuse"), eyeCliProbe: () => false });
  writeProjectLaneOverrides(join(dir, "factory-refuse"), project.slug, { freshEyes: "claude/claude-sonnet-4-6" });
  assert.throws(
    () => refusing.setContract({ task: "PSC2", workspace, gate: "true", artifact, freshEyes: true }),
    (err: unknown) => err instanceof Error && factoryErrorCode("eye-unconfigured")(err) && /claude\/claude-sonnet-4-6/.test(err.message),
  );

  // Project lane availability never enables Fresh-eyes implicitly.
  const lead = createFactory({ stateDir: join(dir, "factory-lead"), eyeCliProbe: () => true });
  writeProjectLaneOverrides(join(dir, "factory-lead"), project.slug, { freshEyes: "claude/claude-sonnet-4-6" });
  const leadContract = lead.setContract({ task: "PSC3", workspace, gate: "true", artifact, seat: "lead", description: FOUR_PART_BRIEF });
  assert.equal(leadContract.freshEyes, undefined);
});

test("same-SHA GREEN claims reuse completed evidence within their epoch", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });
  factory.setContract({ task: "retry", workspace, gate: "true", artifact });
  const first = await factory.claim({ task: "retry", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  const count = factory.ledger.events.length;
  assert.deepEqual(await factory.claim({ task: "retry", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }), first);
  assert.equal(factory.ledger.events.length, count);
  factory.setContract({ task: "retry", workspace, gate: "false", artifact });
  const epoch2First = await factory.claim({ task: "retry", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(epoch2First.verdict, "red");
  assert.equal(epoch2First.attempt, 2);
  const epoch2Second = await factory.claim({ task: "retry", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(epoch2Second.attempt, 3);
});

test("accept refuses while another attempt is in flight", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });
  factory.setContract({ task: "busy", workspace, gate: "true", artifact });
  await factory.claim({ task: "busy", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  factory.ledger.append({ event: "claim_reported", task: "busy", attempt: 2, sha });
  factory.ledger.append({ event: "gate_started", task: "busy", attempt: 2, cmd: "true" });
  await assert.rejects(factory.accept({ task: "busy", attempt: 1 }), factoryErrorCode("gate-in-flight"));
});

test("accepted task projection retains accepted GREEN evidence after a ghost RED attempt", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });
  factory.setContract({ task: "ghost", workspace, gate: "true", artifact });
  await factory.claim({ task: "ghost", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  await factory.accept({ task: "ghost", attempt: 1 });
  factory.ledger.append({ event: "gate_finished", task: "ghost", attempt: 2, verdict: "red", exit: 1, note: "ghost" });
  const state = projectTask(factory.ledger.events, "ghost");
  assert.equal(state.status, "accepted");
  assert.equal(state.currentAttempt?.attempt, 1);
  assert.equal(state.verdict, "green");
  assert.match(taskStatusLines(factory.ledger.events)[0]!, /verdict=green/);
  assert.equal(foldTasks(factory.ledger.events)[0]!.currentAttempt, 1);
  assert.equal(foldTasks(factory.ledger.events)[0]!.verdict, "green");
});

// ---- clean Task retirement (v0.5.0, ADR 0054 §5, ticket 05) -----------------------------------

test("close: the Lead retires a superseded Task — task_closed appends, the worktree and factory/<task> branch go, and every projection reads closed", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha: base } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  const worktree = makeTaskWorktree(dir, workspace, "CL1", base);
  factory.setContract({ task: "CL1", workspace, gate: "true", artifact, scope: ["src/**"] });
  factory.requestSpawn({ task: "CL1", provider: "claude", arity: 1, worktree });

  // The superseded Task's live Contract blocks a scope-overlapping sibling on the same tree — until it closes.
  assert.throws(
    () => factory.setContract({ task: "CL2", workspace, gate: "true", scope: ["src/**"] }),
    factoryErrorCode("workspace-conflict"),
  );

  const closed = await factory.close({ task: "CL1", reason: "superseded after the context-ceiling split", by: "lead" });
  assert.equal(closed.event, "task_closed");
  assert.equal(closed.task, "CL1");
  assert.equal(closed.reason, "superseded after the context-ceiling split");
  assert.equal(closed.closed_by, "lead");
  assert.equal(existsSync(worktree), false, "the Task worktree is removed");
  assert.equal(gitFact(workspace, ["branch", "--list", "factory/CL1"]), "", "branch factory/<task> is deleted");
  assert.equal(factory.worktreeFor("CL1"), undefined, "a closed Task retires its worktree binding — the choke does not outlive it");

  const state = projectTask(factory.ledger.events, "CL1");
  assert.equal(state.status, "closed");
  assert.deepEqual(state.closed, { seq: closed.seq, at: closed.ts, reason: "superseded after the context-ceiling split", by: "lead" });

  const view = foldTasks(factory.ledger.events).find((entry) => entry.task === "CL1");
  assert.ok(view !== undefined, "foldTasks still surfaces the closed Task — closed history, not vanished history");
  assert.equal(view.status, "closed");
  assert.deepEqual(view.closed, { seq: closed.seq, at: closed.ts, reason: "superseded after the context-ceiling split", by: "lead" });
  assert.deepEqual(
    foldKpis(foldTasks(factory.ledger.events)),
    { needsHuman: 0, running: 0, readyToAccept: 0, accepted: 0, totalCostUsd: 0, totalTokens: 0 },
    "a closed Task counts in no KPI tile",
  );

  // The closed Task is no live contract anymore: the scope-overlapping sibling on the same tree contracts cleanly.
  factory.setContract({ task: "CL2", workspace, gate: "true", scope: ["src/**"] });
  // The append-only ledger owes the second close its one refusal.
  await assert.rejects(factory.close({ task: "CL1", reason: "again", by: "lead" }), factoryErrorCode("already-closed"));
});

test("close refuses unknown, accepted, closed, in-flight, and Agent-seated closers — one code each, no line written", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });
  await assert.rejects(factory.close({ task: "GHOST", reason: "never contracted" }), factoryErrorCode("unknown-task"));
  await assert.rejects(factory.close({ task: "CL-EMPTY", reason: "  " }), factoryErrorCode("invalid-close"));

  // Settled acceptance is the other terminal — only retirement-by-close may close.
  const acceptedDir = join(dir, "accepted");
  const accepted = await greenAttempt(acceptedDir, "ACC-CL");
  await accepted.factory.accept({ task: "ACC-CL", attempt: 1 });
  await assert.rejects(accepted.factory.close({ task: "ACC-CL", reason: "too late" }), factoryErrorCode("already-accepted"));

  // An open Attempt holds the close exactly as it holds accept.
  factory.setContract({ task: "BUSY", workspace, gate: "true", artifact });
  await factory.claim({ task: "BUSY", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  factory.ledger.append({ event: "claim_reported", task: "BUSY", attempt: 2, sha });
  factory.ledger.append({ event: "gate_started", task: "BUSY", attempt: 2, cmd: "true" });
  await assert.rejects(factory.close({ task: "BUSY", reason: "mid-gate" }), factoryErrorCode("gate-running"));

  // A working Agent seat never closes — the accept law's mirror.
  factory.setContract({ task: "IDLE", workspace, gate: "true", artifact });
  await assert.rejects(
    factory.close({ task: "IDLE", reason: "agent tries", by: "worker-1", authority: "agent" }),
    factoryErrorCode("agent-cannot-close"),
  );
  assert.equal(factory.ledger.events.filter((evt) => evt.event === "task_closed").length, 0, "no refusal wrote a task_closed line");
});

test("task_closed is terminal at every write seam — spawn, claim, re-contract, and accept all refuse after the close", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });
  factory.setContract({ task: "CL-TERM", workspace, gate: "true", artifact });
  const green = await factory.claim({ task: "CL-TERM", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  assert.equal(green.verdict, "green");
  await factory.close({ task: "CL-TERM", reason: "superseded after the context-ceiling split", by: "lead" });

  // A straggler driver's spawn hears the terminal refusal — one line for the ask, no dispatch.
  const spawn = factory.requestSpawn({ task: "CL-TERM", provider: "claude", arity: 1 });
  assert.equal(spawn.outcome, "refused");
  if (spawn.outcome === "refused") {
    assert.equal(spawn.code, "already-closed");
    assert.equal(spawn.event.rule, "spawn:closed-task");
    assert.match(spawn.event.reason, /already closed/);
  }

  // A straggler Peer's claim opens no fresh Attempt — and no replay of the closed green evidence either.
  await assert.rejects(
    factory.claim({ task: "CL-TERM", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }),
    factoryErrorCode("already-closed"),
  );

  // The retired ID never re-contracts into a new epoch.
  assert.throws(
    () => factory.setContract({ task: "CL-TERM", workspace, gate: "true", artifact }),
    factoryErrorCode("already-closed"),
  );

  // The just-closed green evidence is no longer accept-worthy.
  await assert.rejects(factory.accept({ task: "CL-TERM", attempt: 1, accepted_by: "lead" }), factoryErrorCode("already-closed"));

  const tail = factory.ledger.eventsFor("CL-TERM");
  assert.equal(tail.filter((e) => e.event === "spawn_dispatched").length, 0, "no spawn dispatched after the close");
  assert.equal(tail.filter((e) => e.event === "claim_reported").length, 1, "no fresh Attempt opened after the close");
  assert.equal(tail.filter((e) => e.event === "contract_set").length, 1, "no re-contract after the close");
  assert.equal(tail.filter((e) => e.event === "attempt_accepted").length, 0, "no acceptance after the close");
});

test("a pre-0054 ledger without task_closed projects unchanged — accepted stays accepted, no closed field appears", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { factory } = await greenAttempt(dir, "HIST-1");
  await factory.accept({ task: "HIST-1", attempt: 1 });
  const state = projectTask(factory.ledger.events, "HIST-1");
  assert.equal(state.status, "accepted");
  assert.equal(state.closed, undefined);
  const view = foldTasks(factory.ledger.events)[0]!;
  assert.equal(view.status, "accepted");
  assert.equal(view.closed, undefined);
});

test("gate_queued projects as open/running, blocks double-claim, skips recoverInterruptedAttempts when unstarted, and admits + executes cleanly", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const stateDir = join(dir, "state");
  const factory = createFactory({ stateDir });
  factory.setContract({ task: "GQ-1", workspace, gate: "true", artifact });

  const handoff = { outcome: "complete" as const, scope: "s", verification: "v", unknowns: "n" };

  // Dirty tree refuses synchronously at admitClaim without opening an Attempt.
  writeFileSync(join(workspace, artifact), "export function dirty() {}\n");
  await assert.rejects(
    factory.admitClaim({ task: "GQ-1", sha, handoff }),
    factoryErrorCode("invalid-claim"),
  );
  assert.equal(factory.ledger.eventsFor("GQ-1").length, 1, "dirty admitClaim opens no Attempt");

  // Unknown SHA refuses synchronously at admitClaim without opening an Attempt.
  execFileSync("git", ["checkout", "--", artifact], { cwd: workspace });
  await assert.rejects(
    factory.admitClaim({ task: "GQ-1", sha: "deadbeef".repeat(5), handoff }),
    factoryErrorCode("invalid-claim"),
  );
  assert.equal(factory.ledger.eventsFor("GQ-1").length, 1, "unknown-sha admitClaim opens no Attempt");

  // Valid admitClaim records gate_queued without running Gate yet.
  const admission = await factory.admitClaim({ task: "GQ-1", sha, handoff, agent: "peer-1", queueId: "gq-1" });
  assert.equal(admission.status, "queued");
  if (admission.status !== "queued") return;
  assert.equal(admission.attempt, 1);
  assert.equal(admission.sha, sha);

  const projected = projectTask(factory.ledger.events, "GQ-1");
  assert.equal(projected.status, "running");
  assert.equal(projected.inFlightAttempt, 1);
  assert.equal(projected.attempts[0]?.open, true);
  assert.equal(projected.attempts[0]?.gateOpen, true);

  // Double-claim while queued refuses with gate-running.
  await assert.rejects(
    factory.admitClaim({ task: "GQ-1", sha, handoff }),
    factoryErrorCode("gate-running"),
  );

  // Reboot before dequeue leaves unstarted gate_queued intact (not clobbered red!).
  factory.history.stop();
  const restarted = createFactory({ stateDir });
  assert.equal(restarted.recoveredAttempts.length, 0, "unstarted gate_queued is NOT clobbered on reboot");
  assert.deepEqual(
    restarted.ledger.eventsFor("GQ-1").map((e) => e.event),
    ["contract_set", "gate_queued"],
  );

  // Dequeued execution runs Gate and finishes GREEN.
  const outcome = await restarted.executeQueuedClaim({
    task: "GQ-1",
    attempt: 1,
    sha,
    handoff,
    agent: "peer-1",
  });
  assert.ok(outcome !== undefined);
  assert.equal(outcome.verdict, "green");
  assert.equal(outcome.attempt, 1);
  assert.deepEqual(
    restarted.ledger.eventsFor("GQ-1").map((e) => e.event),
    ["contract_set", "gate_queued", "claim_reported", "gate_started", "gate_finished", "report_written"],
  );

  // Re-claiming same green SHA replays idempotently without re-queueing.
  const replay = await restarted.admitClaim({ task: "GQ-1", sha, handoff, agent: "peer-1" });
  assert.equal(replay.status, "replayed");
  if (replay.status === "replayed") {
    assert.equal(replay.outcome.attempt, 1);
    assert.equal(replay.outcome.verdict, "green");
  }
});

test("R2 Disposition Transition Fence blocks changing disposition with a live Peer unless resetPeer: true, and never persists input-only flags", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const workspace = join(dir, "repo");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "app.txt"), "base\n");
  const baseSha = gitCommitAll(workspace, "init");
  const factory = createFactory({ stateDir: join(dir, "state") });

  factory.setContract({ task: "FENCE-1", workspace, gate: "", disposition: "scout" });

  // 1. Read-only -> writable and read-only -> read-only are blocked when hasLivePeer: true and resetPeer !== true.
  for (const next of [{ disposition: "engineer" as const, gate: "true" }, { disposition: "architect" as const, gate: "" }, { disposition: "reviewer" as const, gate: "" }]) {
    assert.throws(
      () => factory.setContract({ task: "FENCE-1", workspace, gate: next.gate, disposition: next.disposition, hasLivePeer: true }),
      (err: unknown) => err instanceof FactoryError && err.code === "invalid-contract" && /resetPeer: true/.test(err.message),
    );
  }
  assert.equal(factory.ledger.eventsFor("FENCE-1").filter((e) => e.event === "contract_set").length, 1);

  // 2. Same disposition succeeds even with hasLivePeer: true and resetPeer omitted.
  const sameEvt = factory.setContract({ task: "FENCE-1", workspace, gate: "", disposition: "scout", description: "Updated brief", hasLivePeer: true });
  assert.equal(sameEvt.disposition, "scout");
  assert.equal("hasLivePeer" in sameEvt, false);
  assert.equal("resetPeer" in sameEvt, false);

  // 3. No live Peer (hasLivePeer omitted / false) allows disposition transitions freely.
  factory.setContract({ task: "FENCE-1", workspace, gate: "true" }); // omitted disposition === "engineer"
  // Omitted <-> explicit "engineer" counts as the same disposition even with hasLivePeer: true.
  const sameEng = factory.setContract({ task: "FENCE-1", workspace, gate: "true", disposition: "engineer", hasLivePeer: true });
  assert.equal(sameEng.disposition, "engineer");

  // 4. Writable -> read-only is blocked with hasLivePeer: true unless resetPeer: true.
  assert.throws(
    () => factory.setContract({ task: "FENCE-1", workspace, gate: "", disposition: "reviewer", hasLivePeer: true, resetPeer: false }),
    factoryErrorCode("invalid-contract"),
  );
  const resetEvt = factory.setContract({ task: "FENCE-1", workspace, gate: "", disposition: "reviewer", hasLivePeer: true, resetPeer: true });
  assert.equal(resetEvt.disposition, "reviewer");
  assert.equal("hasLivePeer" in resetEvt, false);
  assert.equal("resetPeer" in resetEvt, false);

  // 5. Precedence: gate-in-flight, already-accepted, and already-closed take precedence over the fence.
  const admitted = await factory.admitClaim({
    task: "FENCE-1",
    sha: baseSha,
    handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" },
  });
  assert.equal(admitted.status, "executed");
  assert.equal(admitted.outcome.verdict, "green");
  await factory.accept({ task: "FENCE-1", attempt: 1 });
  assert.throws(
    () => factory.setContract({ task: "FENCE-1", workspace, gate: "true", disposition: "engineer", hasLivePeer: true }),
    factoryErrorCode("already-accepted"),
  );

  factory.setContract({ task: "FENCE-INFLIGHT", workspace, gate: "true", disposition: "engineer" });
  factory.ledger.append({ event: "claim_reported", task: "FENCE-INFLIGHT", attempt: 1, sha: baseSha });
  factory.ledger.append({ event: "gate_started", task: "FENCE-INFLIGHT", attempt: 1, cmd: "true" });
  assert.throws(
    () => factory.setContract({ task: "FENCE-INFLIGHT", workspace, gate: "", disposition: "scout", hasLivePeer: true }),
    factoryErrorCode("gate-in-flight"),
  );

  factory.setContract({ task: "FENCE-CLOSED", workspace, gate: "", disposition: "scout" });
  await factory.close({ task: "FENCE-CLOSED", reason: "retired" });
  assert.throws(
    () => factory.setContract({ task: "FENCE-CLOSED", workspace, gate: "true", disposition: "engineer", hasLivePeer: true }),
    factoryErrorCode("already-closed"),
  );
});

test("ADR 0081: read-only accept removes worktree and deletes factory/<task> branch; idempotent only on accepted_by: 'system'", async (t) => {
  const dir = makeTempDir("ro-branch-");
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "factory") });

  // 1. Read-only accept removes worktree AND deletes empty factory/<task> branch.
  const wtScout = join(dir, "wt-scout");
  execFileSync("git", ["worktree", "add", "-q", "-b", "factory/RO-BR-1", wtScout, sha], { cwd: workspace });
  factory.setContract({ task: "RO-BR-1", workspace, gate: "", disposition: "scout" });
  factory.requestSpawn({ task: "RO-BR-1", provider: "pi/zai/glm-5.3", arity: 1, worktree: wtScout });
  const scoutOutcome = await factory.claim({
    task: "RO-BR-1",
    sha: "",
    handoff: { outcome: "complete", scope: "read README.md", verification: "clean HEAD", unknowns: "none" },
  });
  assert.equal(scoutOutcome.verdict, "green");

  const sysAccepted = await factory.accept({ task: "RO-BR-1", attempt: 1, accepted_by: "system", authority: "lead" });
  assert.equal(sysAccepted.accepted_by, "system");
  assert.equal(existsSync(wtScout), false, "read-only worktree removed");
  assert.equal(execFileSync("git", ["branch", "--list", "factory/RO-BR-1"], { cwd: workspace, encoding: "utf8" }).trim(), "", "empty read-only branch deleted");

  // 2. Subsequent accept for the same attempt on accepted_by: "system" is idempotent (no duplicate event).
  const countBefore = factory.ledger.eventsFor("RO-BR-1").length;
  const repeat = await factory.accept({ task: "RO-BR-1", attempt: 1, accepted_by: "lead", authority: "lead" });
  assert.equal(repeat.seq, sysAccepted.seq);
  assert.equal(factory.ledger.eventsFor("RO-BR-1").length, countBefore);

  // Agent authority still refuses even on auto-settled tasks, and wrong attempt refuses.
  await assert.rejects(
    factory.accept({ task: "RO-BR-1", attempt: 1, accepted_by: "agent", authority: "agent" }),
    factoryErrorCode("agent-cannot-orchestrate"),
  );
  await assert.rejects(
    factory.accept({ task: "RO-BR-1", attempt: 2, accepted_by: "lead", authority: "lead" }),
    factoryErrorCode("unknown-attempt"),
  );

  // 3. Manual read-only accept (accepted_by: "lead") still refuses already-accepted on retry.
  factory.setContract({ task: "RO-BR-2", workspace, gate: "", disposition: "architect" });
  await factory.claim({
    task: "RO-BR-2",
    sha: "",
    handoff: { outcome: "complete", scope: "arch", verification: "clean HEAD", unknowns: "none" },
  });
  await factory.accept({ task: "RO-BR-2", attempt: 1, accepted_by: "lead", authority: "lead" });
  await assert.rejects(
    factory.accept({ task: "RO-BR-2", attempt: 1, accepted_by: "lead", authority: "lead" }),
    factoryErrorCode("already-accepted"),
  );

  // 4. Engineer accept still preserves factory/<task> branch.
  const wtEng = join(dir, "wt-eng");
  execFileSync("git", ["worktree", "add", "-q", "-b", "factory/ENG-BR-1", wtEng, sha], { cwd: workspace });
  writeFileSync(join(wtEng, basenameOf(artifact)), "eng change\n");
  execFileSync("git", ["add", "-A"], { cwd: wtEng });
  execFileSync("git", ["commit", "-q", "-m", "eng"], { cwd: wtEng });
  const engSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtEng, encoding: "utf8" }).trim();
  factory.setContract({ task: "ENG-BR-1", workspace, gate: "true", artifact: basenameOf(artifact), disposition: "engineer" });
  factory.requestSpawn({ task: "ENG-BR-1", provider: "pi/zai/glm-5.3", arity: 1, worktree: wtEng });
  await factory.claim({
    task: "ENG-BR-1",
    sha: engSha,
    handoff: { outcome: "complete", scope: "artifact", verification: "true", unknowns: "none" },
  });
  await factory.accept({ task: "ENG-BR-1", attempt: 1, accepted_by: "lead", authority: "lead" });
  assert.notEqual(execFileSync("git", ["branch", "--list", "factory/ENG-BR-1"], { cwd: workspace, encoding: "utf8" }).trim(), "", "engineer branch preserved");
});

// ---- Milestone A1 (v0.45.0): monotonic Attempt, stalled-life-signal, causality & vault materialization ----

test("A1: monotonic Attempt numbering across re-contracts (1, 2 -> contract_set -> 3, 4, 5 -> attempt-ceiling) and report epoch ordinals", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const factory = createFactory({ stateDir: join(dir, "state") });

  const c1 = factory.setContract({ task: "MONO-1", workspace, gate: "false", artifact });
  const sp1 = factory.requestSpawn({ task: "MONO-1", provider: "claude", arity: 1 });
  assert.equal(sp1.outcome, "dispatched");

  const a1 = await factory.claim({ task: "MONO-1", sha, handoff: { outcome: "complete", scope: "s", verification: "v1", unknowns: "n" } });
  const a2 = await factory.claim({ task: "MONO-1", sha, handoff: { outcome: "complete", scope: "s", verification: "v2", unknowns: "n" } });
  assert.equal(a1.attempt, 1);
  assert.equal(a2.attempt, 2);

  // Premature attempt-ceiling with only 2 attempts in Epoch 1 refuses.
  assert.throws(
    () => factory.needsHuman({ task: "MONO-1", reason: "attempt-ceiling", evidence: { attempt: 2, gate: a2.gate.seq } }),
    factoryErrorCode("invalid-needs-human"),
  );

  // Re-contract into Epoch 2: attempts continue monotonically at 3, 4, 5 (all 3 Epoch-2 attempts permitted).
  const c2 = factory.setContract({ task: "MONO-1", workspace, gate: "false", artifact, description: "Epoch 2" });
  assert.ok(c2.seq > c1.seq);
  const sp2 = factory.requestSpawn({ task: "MONO-1", provider: "claude", arity: 1 });
  assert.equal(sp2.outcome, "dispatched");

  const a3 = await factory.claim({ task: "MONO-1", sha, handoff: { outcome: "complete", scope: "s", verification: "v3", unknowns: "n" } });
  assert.equal(a3.attempt, 3);
  assert.equal(factory.requestSpawn({ task: "MONO-1", provider: "claude", arity: 1 }).outcome, "dispatched");

  const a4 = await factory.claim({ task: "MONO-1", sha, handoff: { outcome: "complete", scope: "s", verification: "v4", unknowns: "n" } });
  assert.equal(a4.attempt, 4);
  assert.equal(factory.respawn({ task: "MONO-1", provider: "claude", died_agent: "ag-dead" }).outcome, "dispatched");

  const a5 = await factory.claim({ task: "MONO-1", sha, handoff: { outcome: "complete", scope: "s", verification: "v5", unknowns: "n" } });
  assert.equal(a5.attempt, 5);

  // 4th attempt in Epoch 2 hits epoch-scoped MAX_ATTEMPTS = 3 across claim, requestSpawn, and respawn.
  await assert.rejects(
    factory.claim({ task: "MONO-1", sha, handoff: { outcome: "complete", scope: "s", verification: "v6", unknowns: "n" } }),
    factoryErrorCode("attempt-ceiling"),
  );
  const spawnCeiling = factory.requestSpawn({ task: "MONO-1", provider: "claude", arity: 1 });
  assert.equal(spawnCeiling.outcome, "refused");
  if (spawnCeiling.outcome === "refused") assert.equal(spawnCeiling.code, "attempt-ceiling");
  const respawnCeiling = factory.respawn({ task: "MONO-1", provider: "claude", died_agent: "ag-dead-2" });
  assert.equal(respawnCeiling.outcome, "refused");
  if (respawnCeiling.outcome === "refused") assert.equal(respawnCeiling.code, "attempt-ceiling");

  // Wrong attempt number (3 instead of 5) refuses; { attempt: 5, gate: a5.gate.seq } succeeds.
  assert.throws(
    () => factory.needsHuman({ task: "MONO-1", reason: "attempt-ceiling", evidence: { attempt: 3, gate: a5.gate.seq } }),
    factoryErrorCode("invalid-needs-human"),
  );
  const nh = factory.needsHuman({ task: "MONO-1", reason: "attempt-ceiling", evidence: { attempt: 5, gate: a5.gate.seq } });
  assert.deepEqual(nh.evidence, { attempt: 5, gate: a5.gate.seq });

  // Reports remain non-colliding and report.ts formats epoch ordinals accurately.
  assert.equal(new Set([a1.reportPath, a2.reportPath, a3.reportPath, a4.reportPath, a5.reportPath]).size, 5);
  assert.ok(renderReport("MONO-1", 1, factory.ledger.events.slice(0, a2.gate.seq + 1)).includes("- Attempt: 1 of 2"));
  assert.ok(renderReport("MONO-1", 2, factory.ledger.events.slice(0, a2.gate.seq + 1)).includes("- Attempt: 2 of 2"));
  assert.ok(readFileSync(a3.reportPath, "utf8").includes("- Attempt: 3 (1 of 1 in epoch)"));
  assert.ok(readFileSync(a5.reportPath, "utf8").includes("- Attempt: 5 (3 of 3 in epoch)"));
  assert.ok(renderReport("MONO-1", 4, factory.ledger.events).includes("- Attempt: 4 (2 of 3 in epoch)"));

  // driver.mjs leadDecision uses epoch-scoped red gate count, never monotonic attempt >= 3.
  const afterOneEpoch2Red = factory.ledger.events.slice(0, a3.gate.seq + 1) as unknown as readonly Record<string, unknown>[];
  assert.equal(leadDecision(afterOneEpoch2Red, "MONO-1").act, "clear");
  const afterThreeEpoch2Red = factory.ledger.events.slice(0, a5.gate.seq + 1) as unknown as readonly Record<string, unknown>[];
  assert.deepEqual(leadDecision(afterThreeEpoch2Red, "MONO-1"), {
    act: "needs-human",
    reason: "attempt-ceiling",
    evidence: { attempt: 5, gate: a5.gate.seq },
  });
});

test("A1: stalled-life-signal and contract reference kind validate across v1/v2 ledgers, pre-claim, and Epoch 2+ resetPeer: false", (t) => {
  assert.equal(LEDGER_REFERENCE_KINDS.contract, "contract_set");
  assert.ok((NEEDS_HUMAN_REASONS as readonly string[]).includes("stalled-life-signal"));
  assert.ok((sharedTools.lead_needs_human.inputSchema.properties.reason as { enum: string[] }).enum.includes("stalled-life-signal"));
  assert.equal(needsHumanEvidenceIsValid({ contract: 1 }, "stalled-life-signal"), true);
  assert.equal(needsHumanEvidenceIsValid({ contract: 1 }), true);
  assert.equal(needsHumanEvidenceIsValid({ contract: 1, attempt: 1 }, "stalled-life-signal"), false);
  assert.equal(needsHumanEvidenceIsValid({ spawn: 1, respawn: 2 }, "stalled-life-signal"), false);

  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact } = makeWorkspace(dir);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });

  // Bootstrap a v2 ledger with schema fence + writer identity.
  const init = planLegacyIdentity("", { writerId: "writer-a1" });
  assert.equal(init.ok, true);
  writeFileSync(join(stateDir, "ledger.jsonl"), init.events.map((e) => `${JSON.stringify(e)}\n`).join(""));

  const factory = createFactory({ stateDir, writerId: "writer-a1" });
  // 1. Pre-claim at 0 Attempts on Epoch 1.
  const c1 = factory.setContract({ task: "STALL-1", workspace, gate: "true", artifact });
  const nh1 = factory.needsHuman({ task: "STALL-1", reason: "stalled-life-signal", evidence: { contract: c1.seq } });
  assert.equal(nh1.reason, "stalled-life-signal");
  assert.deepEqual(nh1.evidence, { contract: c1.seq });
  assert.equal(nh1.references?.contract, c1.event_id);
  assert.equal(nh1.epoch_id, c1.event_id);

  // 2. Epoch 2+ resetPeer: false (no new spawn_dispatched in Epoch 2).
  const c2 = factory.setContract({ task: "STALL-1", workspace, gate: "true", artifact, resetPeer: false });
  assert.throws(
    () => factory.needsHuman({ task: "STALL-1", reason: "stalled-life-signal", evidence: { contract: c1.seq } }),
    factoryErrorCode("invalid-needs-human"),
    "stale Epoch 1 contract seq must be rejected in Epoch 2",
  );
  const nh2 = factory.needsHuman({ task: "STALL-1", reason: "stalled-life-signal", evidence: { contract: c2.seq } });
  assert.equal(nh2.references?.contract, c2.event_id);
  assert.equal(nh2.epoch_id, c2.event_id);

  // 3. v2 ledger parsing and reference remapping pass cleanly.
  const raw = readFileSync(join(stateDir, "ledger.jsonl"), "utf8");
  const parsed = parseLedgerJsonl(raw);
  assert.equal(parsed.corrupt, undefined);
  assert.deepEqual(validateHistoryCausality(parsed.events!), []);
  const shifted = parsed.events!.map((e) => ({ ...e, seq: e.seq + 100 }));
  const remapped = remapLedgerReferences(nh2, parsed.events!, shifted);
  assert.equal(remapped.ok, true);
  if (remapped.ok && remapped.event.event === "needs_human") {
    assert.deepEqual(remapped.event.evidence, { contract: c2.seq + 100 });
    assert.equal(remapped.event.references?.contract, c2.event_id);
  }
  assert.equal(Ledger.open(join(stateDir, "ledger.jsonl")).events.length, parsed.events!.length);
});

test("A1: validateHistoryCausality validates monotonic multi-epoch histories, rejects non-monotonic forgeries, and preserves legacy duplicate attempt: 1 compatibility (T-27b1)", () => {
  const ts = "2026-12-01T00:00:00.000Z";
  const baseContract = { event: "contract_set", task: "T-27b1", workspace: "/tmp/ws", gate: "true", artifact: "out" } as const;

  // 1. Legacy pre-v0.45.0 pos-tax-android T-27b1 pattern: Epoch 1 (attempt 1 red, attempt 2 red) -> peer_asked -> contract_set -> Epoch 2 (attempt 1 green, accepted).
  const legacyEvents: LedgerEvent[] = [
    { seq: 1, ts, ...baseContract },
    { seq: 2, ts, event: "claim_reported", task: "T-27b1", attempt: 1, sha: "aaa" },
    { seq: 3, ts, event: "gate_finished", task: "T-27b1", attempt: 1, exit: 1, verdict: "red", note: "r1" },
    { seq: 4, ts, event: "report_written", task: "T-27b1", attempt: 1, path: "/tmp/r1.md" },
    { seq: 5, ts, event: "claim_reported", task: "T-27b1", attempt: 2, sha: "bbb" },
    { seq: 6, ts, event: "gate_finished", task: "T-27b1", attempt: 2, exit: 1, verdict: "red", note: "r2" },
    { seq: 7, ts, event: "report_written", task: "T-27b1", attempt: 2, path: "/tmp/r2.md" },
    { seq: 8, ts, event: "peer_asked", task: "T-27b1", kind: "clarify", summary: "ask", source: "agent_ask" },
    { seq: 9, ts, ...baseContract, gate: "npm test" },
    { seq: 10, ts, event: "claim_reported", task: "T-27b1", attempt: 1, sha: "ccc" },
    { seq: 11, ts, event: "gate_started", task: "T-27b1", attempt: 1, cmd: "npm test" },
    { seq: 12, ts, event: "gate_finished", task: "T-27b1", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: "ccc" },
    { seq: 13, ts, event: "report_written", task: "T-27b1", attempt: 1, path: "/tmp/r3.md" },
    { seq: 14, ts, event: "attempt_accepted", task: "T-27b1", attempt: 1, accepted_by: "lead" },
  ];
  assert.deepEqual(validateHistoryCausality(legacyEvents), []);

  // 2. Monotonic v0.45.0 multi-epoch with gate_queued + attempt-ceiling { attempt: 5, gate } + stalled-life-signal.
  const monotonicEvents: LedgerEvent[] = [
    { seq: 1, ts, ...baseContract, task: "T-MONO" },
    { seq: 2, ts, event: "needs_human", task: "T-MONO", reason: "stalled-life-signal", evidence: { contract: 1 } },
    { seq: 3, ts, event: "claim_reported", task: "T-MONO", attempt: 1, sha: "aaa" },
    { seq: 4, ts, event: "gate_finished", task: "T-MONO", attempt: 1, exit: 1, verdict: "red", note: "r1" },
    { seq: 5, ts, event: "report_written", task: "T-MONO", attempt: 1, path: "/tmp/r1.md" },
    { seq: 6, ts, event: "claim_reported", task: "T-MONO", attempt: 2, sha: "bbb" },
    { seq: 7, ts, event: "gate_finished", task: "T-MONO", attempt: 2, exit: 1, verdict: "red", note: "r2" },
    { seq: 8, ts, event: "report_written", task: "T-MONO", attempt: 2, path: "/tmp/r2.md" },
    { seq: 9, ts, ...baseContract, task: "T-MONO" },
    { seq: 10, ts, event: "gate_queued", task: "T-MONO", attempt: 3, sha: "ccc" },
    { seq: 11, ts, event: "claim_reported", task: "T-MONO", attempt: 3, sha: "ccc" },
    { seq: 12, ts, event: "gate_finished", task: "T-MONO", attempt: 3, exit: 1, verdict: "red", note: "r3" },
    { seq: 13, ts, event: "report_written", task: "T-MONO", attempt: 3, path: "/tmp/r3.md" },
    { seq: 14, ts, event: "claim_reported", task: "T-MONO", attempt: 4, sha: "ddd" },
    { seq: 15, ts, event: "gate_finished", task: "T-MONO", attempt: 4, exit: 1, verdict: "red", note: "r4" },
    { seq: 16, ts, event: "report_written", task: "T-MONO", attempt: 4, path: "/tmp/r4.md" },
    { seq: 17, ts, event: "claim_reported", task: "T-MONO", attempt: 5, sha: "eee" },
    { seq: 18, ts, event: "gate_finished", task: "T-MONO", attempt: 5, exit: 1, verdict: "red", note: "r5" },
    { seq: 19, ts, event: "report_written", task: "T-MONO", attempt: 5, path: "/tmp/r5.md" },
    { seq: 20, ts, event: "needs_human", task: "T-MONO", reason: "attempt-ceiling", evidence: { attempt: 5, gate: 18 } },
  ];
  assert.deepEqual(validateHistoryCausality(monotonicEvents), []);

  // 3. Rejects skipped attempt in Epoch 2, 4th attempt in Epoch 2, and stale contract in stalled-life-signal.
  const skippedEpoch2 = [
    ...monotonicEvents.slice(0, 9),
    { seq: 10, ts, event: "claim_reported", task: "T-MONO", attempt: 4, sha: "ccc" } as LedgerEvent,
  ];
  assert.ok(validateHistoryCausality(skippedEpoch2).some((r) => r.includes("Attempt counter")));

  const fourthInEpoch2 = [
    ...monotonicEvents,
    { seq: 21, ts, event: "claim_reported", task: "T-MONO", attempt: 6, sha: "fff" } as LedgerEvent,
  ];
  assert.ok(validateHistoryCausality(fourthInEpoch2).some((r) => r.includes("Attempt counter")));

  const staleContractStall = [
    ...monotonicEvents.slice(0, 9),
    { seq: 10, ts, event: "needs_human", task: "T-MONO", reason: "stalled-life-signal", evidence: { contract: 1 } } as LedgerEvent,
  ];
  assert.ok(validateHistoryCausality(staleContractStall).some((r) => r.includes("stalled-life-signal")));
});

test("A1: UsageAgentSource accepts createdAt and hydrateVaultProductsFromRuntime clears stale member project.json.supervisor", (t) => {
  const source: UsageAgentSource = {
    id: "peer-1",
    provider: "claude/sonnet",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  assert.equal(source.createdAt, "2026-12-01T00:00:00.000Z");

  const dir = makeTempDir();
  disposeDir(t, dir);
  const paseoHome = join(dir, "home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const runtimeConfig = join(paseoHome, "vault-runtime", "config");
  const repoA = join(dir, "repo-a");
  const repoB = join(dir, "repo-b");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  writeFileSync(join(repoA, "README.md"), "a\n");
  writeFileSync(join(repoB, "README.md"), "b\n");
  gitCommitAll(repoA);
  gitCommitAll(repoB);
  const projA = resolveProject(repoA);
  const projB = resolveProject(repoB);
  assert.ok(projA.ok && projB.ok);

  // Pre-seed stale supervisor on member project.json.
  writeProjectRegistration(stateDir, projA.slug, { root: projA.root, supervisor: "stale-sup-a" });
  writeProjectRegistration(stateDir, projB.slug, { root: projB.root, supervisor: "stale-sup-b" });

  mkdirSync(runtimeConfig, { recursive: true });
  writeFileSync(
    join(runtimeConfig, "products.json"),
    JSON.stringify({
      schemaVersion: 1,
      products: [
        {
          slug: "prod-a1",
          name: "Product A1",
          primarySlugHint: projA.slug,
          members: [
            {
              identity: { repoBasename: "repo-a", slugHint: projA.slug },
              role: "primary",
              dependsOnHints: [],
              contractPaths: [],
              contractPolicy: "read-only",
            },
            {
              identity: { repoBasename: "repo-b", slugHint: projB.slug },
              role: "secondary",
              dependsOnHints: [projA.slug],
              contractPaths: [],
              contractPolicy: "read-only",
            },
          ],
        },
      ],
    }),
  );

  const hydrated = hydrateVaultProductsFromRuntime(paseoHome, true);
  assert.deepEqual(hydrated.hydratedProducts, ["prod-a1"]);
  assert.equal(readProjectRegistration(stateDir, projA.slug)?.productSlug, "prod-a1");
  assert.equal(readProjectRegistration(stateDir, projA.slug)?.supervisor, undefined);
  assert.equal(readProjectRegistration(stateDir, projB.slug)?.productSlug, "prod-a1");
  assert.equal(readProjectRegistration(stateDir, projB.slug)?.supervisor, undefined);
});

test("A1: driver.mjs handleSubstrateDeath respawns on Epoch 2+ monotonic attempts >= 3 (e.g. attempt 3) when epoch attempt count < MAX_ATTEMPTS", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const { workspace, artifact, sha } = makeWorkspace(dir);
  const stateDir = join(dir, "state");
  const factory = createCoreFactory({ stateDir });

  // Epoch 1: attempts 1 and 2 finish red.
  factory.setContract({ task: "SUB-E2", workspace, gate: "false", artifact });
  factory.requestSpawn({ task: "SUB-E2", provider: "claude/sonnet", arity: 1 });
  await factory.claim({ task: "SUB-E2", sha, handoff: { outcome: "complete", scope: "s", verification: "v1", unknowns: "n" } });
  await factory.claim({ task: "SUB-E2", sha, handoff: { outcome: "complete", scope: "s", verification: "v2", unknowns: "n" } });

  // Epoch 2: re-contract, spawn, and attempt 3 finishes red (monotonic attempt 3 >= MAX_ATTEMPTS, but epochAttempts.size === 1 < 3).
  factory.setContract({ task: "SUB-E2", workspace, gate: "true", artifact, description: "Epoch 2" });
  factory.requestSpawn({ task: "SUB-E2", provider: "claude/sonnet", arity: 1 });
  factory.ledger.append({ event: "claim_reported", task: "SUB-E2", attempt: 3, sha, agent: "ag-e2-1" });
  factory.ledger.append({ event: "gate_finished", task: "SUB-E2", attempt: 3, exit: 1, verdict: "red", note: "e2 red", sha });
  factory.ledger.append({ event: "report_written", task: "SUB-E2", attempt: 3, path: join(stateDir, "report-SUB-E2-3.md") });

  const spoolRoot = spoolRootFor(stateDir);
  const spool = startSpool(stateDir, factory, { pollMs: 10 });
  t.after(() => spool.stop());

  let respawnedClaimed = false;
  const rpc = {
    connected: true,
    features: { creationLifecycle: true },
    async request(message: Record<string, unknown>) {
      if (message.type === "fetch_agent_request") {
        if (message.agentId === "ag-e2-1") {
          return { requestId: "r", agent: { id: "ag-e2-1", status: "error", lastError: "substrate crash" } };
        }
        return {
          requestId: "r",
          agent: respawnedClaimed
            ? { id: "ag-e2-2", status: "idle", attentionReason: "finished", pendingPermissions: [] }
            : { id: "ag-e2-2", status: "running", pendingPermissions: [] },
        };
      }
      if (message.type === "fetch_agent_timeline_request") {
        return { requestId: "r", entries: [{ seqEnd: 10 }] };
      }
      if (message.type === "agent.create.request") {
        if (!respawnedClaimed) {
          respawnedClaimed = true;
          factory.ledger.append({ event: "claim_reported", task: "SUB-E2", attempt: 4, sha, agent: "ag-e2-2" });
          factory.ledger.append({ event: "gate_finished", task: "SUB-E2", attempt: 4, exit: 0, verdict: "green", note: "ok", sha });
        }
        return { requestId: "r", agent: { id: "ag-e2-2" } };
      }
      return { requestId: "r" };
    },
    close() {},
  };

  const entry = { task: "SUB-E2", agentId: "ag-e2-1", workspace, provider: "claude/sonnet" };
  const terminals: { fate?: string; agentId?: string }[] = [];
  await observeTasks(rpc as never, [entry] as never, {
    pollMs: 10,
    stateDir,
    spoolRoot,
    provider: "claude/sonnet",
    log: () => {},
    onTerminal: (done: { terminal?: { fate?: string }; agentId?: string }) => {
      terminals.push({ fate: done.terminal?.fate, agentId: done.agentId });
    },
  });

  assert.ok(factory.ledger.events.some((e) => e.event === "respawn_dispatched" && e.task === "SUB-E2" && e.died_agent === "ag-e2-1"));
  assert.equal(entry.agentId, "ag-e2-2");
  assert.deepEqual(terminals, [{ fate: "finished", agentId: "ag-e2-2" }]);
});
