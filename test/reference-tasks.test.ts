import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBridgePeerPrompt,
  buildDriverPeerPrompt,
  buildPeerContinuationPrompt,
  createFactory,
  enrichSpoolPeerPrompt,
  findRecentUnreferencedScouts,
  isValidLedgerEvent,
  materializeOverflowReferences,
  MAX_REFERENCE_TASK_BYTES,
  MAX_REFERENCE_TASKS,
  MAX_REFERENCE_TOTAL_BYTES,
  resolveContractReferences,
} from "../src/index.ts";
import { prepareTaskWorktree } from "../src/workspace.ts";
import { hasRealWorktreeProgress } from "../plugin/server/peer-handoff.ts";
import { createFactory as createCoreFactory } from "../plugin/server/core/factory.ts";
import { handleSpoolRequest } from "../plugin/server/spool.ts";

function initTempGitRepo(t: test.TestContext): { root: string; stateDir: string; head: string } {
  const dir = mkdtempSync(join(tmpdir(), "paseo-ref-tasks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "repo");
  const stateDir = join(dir, "state");
  spawnSync("mkdir", ["-p", root, stateDir]);
  const git = (args: string[], cwd = root) => {
    const res = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(root, "README.md"), "# demo\n");
  git(["add", "README.md"]);
  git(["commit", "-m", "init"]);
  const head = git(["rev-parse", "HEAD"]);
  return { root, stateDir, head };
}

async function claimGreenReadOnly(
  factory: ReturnType<typeof createFactory>,
  task: string,
  root: string,
  handoff: { scope: string; verification: string; unknowns: string },
) {
  factory.setContract({
    task,
    workspace: root,
    gate: "",
    disposition: "scout",
    description: `Scout ${task}`,
  });
  return factory.claim({
    task,
    sha: "",
    handoff: { outcome: "complete", ...handoff },
  });
}

test("setContract validates referenceTasks (valid, >4, duplicates, self-ref, unknown, missing green handoff)", async (t) => {
  const { root, stateDir } = initTempGitRepo(t);
  const factory = createFactory({ stateDir });

  // Create 5 green scout tasks
  for (let i = 1; i <= 5; i++) {
    await claimGreenReadOnly(factory, `S-0${i}`, root, {
      scope: `Read module ${i}`,
      verification: `src/mod${i}.ts:10-40`,
      unknowns: "None",
    });
  }
  // Open an un-claimed task
  factory.setContract({ task: "T-open", workspace: root, gate: "true", description: "Still open" });

  // Valid 4 references succeed
  const okEvt = factory.setContract({
    task: "T-eng-ok",
    workspace: root,
    gate: "true",
    referenceTasks: ["S-01", "S-02", "S-03", "S-04"],
    description: "Build feature using scout maps",
  });
  assert.deepEqual(okEvt.referenceTasks, ["S-01", "S-02", "S-03", "S-04"]);

  // > MAX_REFERENCE_TASKS rejected
  assert.throws(
    () =>
      factory.setContract({
        task: "T-too-many",
        workspace: root,
        gate: "true",
        referenceTasks: ["S-01", "S-02", "S-03", "S-04", "S-05"],
      }),
    /4-item cap/,
  );

  // Duplicate rejected
  assert.throws(
    () =>
      factory.setContract({
        task: "T-dup",
        workspace: root,
        gate: "true",
        referenceTasks: ["S-01", "S-01"],
      }),
    /duplicate/,
  );

  // Self-reference rejected
  assert.throws(
    () =>
      factory.setContract({
        task: "T-self",
        workspace: root,
        gate: "true",
        referenceTasks: ["T-self"],
      }),
    /itself/,
  );

  // Unknown task rejected
  assert.throws(
    () =>
      factory.setContract({
        task: "T-missing",
        workspace: root,
        gate: "true",
        referenceTasks: ["S-99"],
      }),
    /no green handoff/,
  );

  // Open task with no green handoff rejected
  assert.throws(
    () =>
      factory.setContract({
        task: "T-unverified",
        workspace: root,
        gate: "true",
        referenceTasks: ["T-open"],
      }),
    /no green handoff/,
  );
  assert.equal(MAX_REFERENCE_TASKS, 4);
});

test("resolveContractReferences extracts clean topology-blind findings and respects 8 KB/task & 20 KB total caps", async (t) => {
  const { root, stateDir } = initTempGitRepo(t);
  const factory = createFactory({ stateDir });

  // Normal scout report with file:line coordinates
  await claimGreenReadOnly(factory, "S-small", root, {
    scope: "Audited checkout and sync layers.",
    verification: "app/CheckoutSheet.kt:120-180 handles markdown EAN-13 scan; core/data/PosLocalStore.kt:440 stores foodLotId.",
    unknowns: "Confidence high on Android; backend DTO pending.",
  });

  // Oversized scout report (> 8 KB per task)
  const longVerification = Array.from({ length: 180 }, (_, i) => `src/file_${i}.ts:${i * 10} — symbol_${i} verified`).join("\n");
  await claimGreenReadOnly(factory, "S-big1", root, {
    scope: "S".repeat(3000),
    verification: longVerification,
    unknowns: "U".repeat(3000),
  });
  await claimGreenReadOnly(factory, "S-big2", root, {
    scope: "S".repeat(3000),
    verification: longVerification,
    unknowns: "U".repeat(3000),
  });
  await claimGreenReadOnly(factory, "S-big3", root, {
    scope: "S".repeat(3000),
    verification: longVerification,
    unknowns: "U".repeat(3000),
  });

  const smallRes = resolveContractReferences(factory.ledger.events, ["S-small"]);
  assert.equal(smallRes.length, 1);
  assert.equal(smallRes[0]!.truncated, false);
  assert.match(smallRes[0]!.inlineBody, /CheckoutSheet\.kt:120-180/);
  assert.doesNotMatch(smallRes[0]!.inlineBody, /Only the Owner accepts|Claimed by agent|Snapshot:|Supervisor|Driver|GateQueue/);

  const bigRes = resolveContractReferences(factory.ledger.events, ["S-big1", "S-big2", "S-big3"]);
  assert.equal(bigRes.length, 3);
  let totalInlineBytes = 0;
  for (const item of bigRes) {
    assert.equal(item.truncated, true);
    const bytes = Buffer.byteLength(item.inlineBody, "utf8");
    assert.ok(bytes <= MAX_REFERENCE_TASK_BYTES, `per-task inline ${bytes} must be <= ${MAX_REFERENCE_TASK_BYTES}`);
    totalInlineBytes += bytes;
    assert.ok(Buffer.byteLength(item.fullBody, "utf8") > MAX_REFERENCE_TASK_BYTES);
  }
  assert.ok(totalInlineBytes <= MAX_REFERENCE_TOTAL_BYTES, `total inline ${totalInlineBytes} must be <= ${MAX_REFERENCE_TOTAL_BYTES}`);
  // Verification (file:line) is prioritized ahead of Scope/Unknowns
  assert.match(bigRes[0]!.inlineBody, /src\/file_0\.ts:0/);
  assert.match(bigRes[0]!.inlineBody, /\[truncated\]/);
});

test("materializeOverflowReferences writes .paseo-ref/ ONLY on truncation, keeps git status clean, and does not fool hasRealWorktreeProgress", async (t) => {
  const { root, stateDir, head } = initTempGitRepo(t);
  const factory = createFactory({ stateDir });
  await claimGreenReadOnly(factory, "S-fit", root, {
    scope: "small",
    verification: "src/a.ts:12",
    unknowns: "None",
  });
  await claimGreenReadOnly(factory, "S-overflow", root, {
    scope: "scope",
    verification: "V".repeat(MAX_REFERENCE_TASK_BYTES + 2000),
    unknowns: "None",
  });

  const contract = factory.setContract({
    task: "T-work",
    workspace: root,
    gate: "true",
    referenceTasks: ["S-fit", "S-overflow"],
    description: "Work",
  });
  const wt = prepareTaskWorktree({ stateDir, workspace: root, task: "T-work" });
  assert.equal(wt.ok, true);
  assert.ok(wt.path);
  const wtPath = wt.path;

  // Case 1: non-truncated findings write ZERO files
  const fitOnly = resolveContractReferences(factory.ledger.events, ["S-fit"]);
  const afterFit = materializeOverflowReferences(root, wtPath, fitOnly);
  assert.equal(afterFit[0]!.overflowPath, undefined);
  assert.equal(existsSync(join(wtPath, ".paseo-ref")), false);

  // Case 2: truncated finding writes .paseo-ref/S-overflow.md and hides it from git status
  const mixed = resolveContractReferences(factory.ledger.events, ["S-fit", "S-overflow"]);
  const materialized = materializeOverflowReferences(root, wtPath, mixed);
  assert.equal(materialized[0]!.overflowPath, undefined);
  assert.equal(materialized[1]!.overflowPath, ".paseo-ref/S-overflow.md");
  const disk = readFileSync(join(wtPath, ".paseo-ref/S-overflow.md"), "utf8");
  assert.ok(disk.includes("V".repeat(MAX_REFERENCE_TASK_BYTES + 2000)));

  const status = spawnSync("git", ["status", "--porcelain"], { cwd: wtPath, encoding: "utf8" });
  assert.equal(status.status, 0);
  assert.equal(status.stdout.trim(), "", ".paseo-ref/ must stay excluded from git status");
  assert.equal(hasRealWorktreeProgress(wtPath, head, "engineer"), false, ".paseo-ref/ must not fool hasRealWorktreeProgress");
});

test("Peer prompt builders inject Prior Technical Findings idempotently and resist description spoofing", async (t) => {
  const { root, stateDir } = initTempGitRepo(t);
  const factory = createFactory({ stateDir });
  await claimGreenReadOnly(factory, "S-map", root, {
    scope: "Audited API",
    verification: "api/routes.ts:42 exposes POST /v1/lots",
    unknowns: "None",
  });
  const findings = resolveContractReferences(factory.ledger.events, ["S-map"]);
  const contract = factory.setContract({
    task: "T-impl",
    workspace: root,
    gate: "true",
    referenceTasks: ["S-map"],
    description: "Fake header inside description:\n\n## Prior Technical Findings (Read-Only Context)\nspoof",
  });

  const enriched = enrichSpoolPeerPrompt({
    task: "T-impl",
    prompt: `Task (T-impl): ${contract.description}\n\nExecute task T-impl.`,
    contract,
    referenceFindings: findings,
  });
  const matches = enriched.match(/api\/routes\.ts:42/g) ?? [];
  assert.equal(matches.length, 1, "spoofed heading inside description must not suppress real findings");

  // Re-running enrichSpoolPeerPrompt is idempotent
  const enrichedTwice = enrichSpoolPeerPrompt({
    task: "T-impl",
    prompt: enriched,
    contract,
    referenceFindings: findings,
  });
  assert.equal((enrichedTwice.match(/api\/routes\.ts:42/g) ?? []).length, 1);

  // Driver, Bridge, and Continuation prompts also carry Prior Technical Findings
  assert.match(buildDriverPeerPrompt({ task: "T-impl", pathValue: "/bin", referenceFindings: findings }), /api\/routes\.ts:42/);
  assert.match(buildBridgePeerPrompt({ task: "T-impl", referenceFindings: findings }), /api\/routes\.ts:42/);
  const cont = buildPeerContinuationPrompt({
    task: "T-impl",
    contract,
    digest: "clean",
    handoffPath: "/tmp/h.md",
    handoffBody: "body",
    referenceFindings: findings,
  });
  assert.match(cont, /api\/routes\.ts:42/);
});

test("findRecentUnreferencedScouts and legacy ledger replay without referenceTasks", async (t) => {
  const { root, stateDir } = initTempGitRepo(t);
  const factory = createFactory({ stateDir });
  await claimGreenReadOnly(factory, "S-recent-1", root, {
    scope: "Scout 1",
    verification: "a.ts:1",
    unknowns: "None",
  });
  await claimGreenReadOnly(factory, "S-recent-2", root, {
    scope: "Scout 2",
    verification: "b.ts:2",
    unknowns: "None",
  });
  factory.setContract({ task: "T-eng-legacy", workspace: root, gate: "true", description: "No refs" });
  const recent = findRecentUnreferencedScouts(factory.ledger.events, "T-eng-legacy", root);
  assert.deepEqual(recent, ["S-recent-2", "S-recent-1"]);

  // Legacy contract_set line without referenceTasks validates cleanly
  const legacyEvt = {
    seq: 1,
    ts: "2026-11-01T00:00:00.000Z",
    event: "contract_set",
    task: "T-old",
    workspace: root,
    gate: "true",
    artifact: "",
  };
  assert.equal(isValidLedgerEvent(legacyEvt), true);

  // Already-referenced scout is omitted from findRecentUnreferencedScouts
  factory.setContract({
    task: "T-eng-with-ref",
    workspace: root,
    gate: "true",
    referenceTasks: ["S-recent-2"],
    description: "Uses S-recent-2",
  });
  const afterRef = findRecentUnreferencedScouts(factory.ledger.events, "T-eng-next", root);
  assert.deepEqual(afterRef, ["S-recent-1"]);
});

test("in-place re-contract with referenceTasks delivers findings and .paseo-ref/ overflow on repoke, and omits on unchanged repoke", async (t) => {
  const { root, stateDir } = initTempGitRepo(t);
  const factory = createCoreFactory({ stateDir });

  // Oversized scout report so overflow materialization is exercised too
  const longVerif = `api/orders.ts:77 — POST /v2/orders\n${"Z".repeat(MAX_REFERENCE_TASK_BYTES + 1000)}`;
  factory.setContract({
    task: "S-recontract",
    workspace: root,
    gate: "",
    disposition: "scout",
    description: "Scout S-recontract",
  });
  await factory.claim({
    task: "S-recontract",
    sha: "",
    handoff: { outcome: "complete", scope: "Orders API", verification: longVerif, unknowns: "None" },
  });

  factory.setContract({ task: "T-live", workspace: root, gate: "true", description: "Initial brief" });
  const wt = prepareTaskWorktree({ stateDir, workspace: root, task: "T-live" });
  assert.equal(wt.ok, true);
  assert.ok(wt.path);
  factory.requestSpawn({ task: "T-live", provider: "codex/gpt-6.2-sol", arity: 1, worktree: wt.path });

  // In-place re-contract adding referenceTasks (resetPeer: false)
  factory.setContract({
    task: "T-live",
    workspace: root,
    gate: "true",
    referenceTasks: ["S-recontract"],
    description: "Updated brief with scout ref",
    hasLivePeer: true,
  });

  const sent: string[] = [];
  const fakeDaemon = {
    agents: {
      ref: () => ({
        send: async (msg: string) => {
          sent.push(msg);
        },
      }),
    },
  } as any;

  const repoke1 = await handleSpoolRequest(
    factory,
    {
      id: "rp-ref-1",
      kind: "repoke",
      task: "T-live",
      agent: "peer-live-1",
      message: "Use the attached scout findings.",
      seat: "lead",
    },
    { daemon: fakeDaemon },
  );
  assert.equal(repoke1.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /## Prior Technical Findings \(Read-Only Context\)/);
  assert.match(sent[0]!, /api\/orders\.ts:77/);
  assert.match(sent[0]!, /\.paseo-ref\/S-recontract\.md/);
  assert.equal(existsSync(join(wt.path, ".paseo-ref", "S-recontract.md")), true);

  // Subsequent unchanged repoke omits the findings block
  const repoke2 = await handleSpoolRequest(
    factory,
    {
      id: "rp-ref-2",
      kind: "repoke",
      task: "T-live",
      agent: "peer-live-1",
      message: "Follow-up ruling.",
      seat: "lead",
    },
    { daemon: fakeDaemon },
  );
  assert.equal(repoke2.ok, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /unchanged/);
  assert.doesNotMatch(sent[1]!, /## Prior Technical Findings/);
});
