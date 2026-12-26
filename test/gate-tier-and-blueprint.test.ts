import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHECKPOINT_DEBT_HINT_THRESHOLD,
  countWritableWavesSinceCheckpoint,
  detectBootstrapPhase,
  isValidLedgerEvent,
  resolveProject,
  type KickoffProductTopology,
  type LedgerEvent,
} from "../src/index.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import {
  REPO_DOCS_PROFILE,
  REPO_MANIFEST_PATH,
  renderBootstrapDocs,
  stampRepoManifestProvenance,
  type RepoManifest,
} from "../src/docs-alignment.ts";
import { buildSeatKickoffPacket, resolveProjectBlueprintPath, writeProjectNotebook } from "../src/preflight.ts";
import { LEAD_WAVE_LAWS } from "../src/roles-contract.ts";
import { writeProjectRegistration } from "../plugin/server/projects.ts";
import { handleSpoolRequest, parseSpoolRequest } from "../plugin/server/spool.ts";
import { renderLedgerLine } from "../plugin/server/view.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

function initRepo(dir: string, name = "repo"): { repo: string; baseSha: string } {
  const repo = join(dir, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# demo\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  return { repo, baseSha };
}

function makeValidBrief(outcome = "Ship bounded slice."): string {
  return [
    `1. Bounded Outcome: ${outcome}`,
    "2. Contract Boundary & Regression Invariants: Keep README intact.",
    "3. Excluded / Deferred: Later waves.",
    "4. Verification: true.",
  ].join("\n");
}

function makeFakeDaemon() {
  return {
    agents: {
      list: async () => ({ entries: [] }),
      create: async () => {
        throw new Error("create not expected");
      },
      ref: () => ({
        send: async () => {},
        archive: async () => {},
        cancel: async () => {},
        timeline: async () => [],
      }),
    },
  };
}

test("setContract and ledger validation enforce gateTier ('wave' | 'checkpoint') and preserve legacy replay", async (t) => {
  const dir = makeTempDir("gate-tier-contract-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const { repo, baseSha } = initRepo(dir);
  const factory = createFactory({ stateDir });

  const waveEvt = factory.setContract({
    task: "T-wave",
    workspace: repo,
    gate: "true",
    gateTier: "wave",
    description: makeValidBrief(),
  });
  assert.equal(waveEvt.gateTier, "wave");
  assert.equal(isValidLedgerEvent(waveEvt), true);

  const cpEvt = factory.setContract({
    task: "T-cp",
    workspace: repo,
    gate: "true",
    gateTier: "checkpoint",
    description: makeValidBrief(),
  });
  assert.equal(cpEvt.gateTier, "checkpoint");
  assert.equal(isValidLedgerEvent(cpEvt), true);

  const omittedEvt = factory.setContract({
    task: "T-omitted",
    workspace: repo,
    gate: "true",
    description: makeValidBrief(),
  });
  assert.equal(omittedEvt.gateTier, undefined);
  assert.equal(isValidLedgerEvent(omittedEvt), true);

  // Legacy contract_set event without gateTier validates cleanly
  assert.equal(
    isValidLedgerEvent({
      seq: 1,
      ts: "2026-12-24T00:00:00.000Z",
      event: "contract_set",
      task: "T-legacy",
      workspace: repo,
      gate: "true",
      artifact: "",
      base: baseSha,
    } as LedgerEvent),
    true,
  );

  // Invalid gateTier refused in both ledger validation and setContract
  assert.equal(
    isValidLedgerEvent({
      ...waveEvt,
      gateTier: "full",
    } as unknown as LedgerEvent),
    false,
  );
  assert.throws(
    () =>
      factory.setContract({
        task: "T-bad-tier",
        workspace: repo,
        gate: "true",
        gateTier: "full" as "wave",
      }),
    /gateTier must be "wave" or "checkpoint"/,
  );

  // Gate-less read-only disposition cannot set gateTier
  assert.throws(
    () =>
      factory.setContract({
        task: "T-ro-tier",
        workspace: repo,
        gate: "",
        disposition: "scout",
        gateTier: "wave",
      }),
    /cannot set gateTier/,
  );

  // Read-only disposition WITH an explicit shell gate may set gateTier
  const roWithGate = factory.setContract({
    task: "T-ro-gate-tier",
    workspace: repo,
    gate: "true",
    disposition: "reviewer",
    gateTier: "checkpoint",
  });
  assert.equal(roWithGate.gateTier, "checkpoint");
});

test("countWritableWavesSinceCheckpoint skips read-only and pending-conflict retries, filters workspace, and resets on checkpoint", () => {
  const ts = "2026-12-24T00:00:00.000Z";
  const events: LedgerEvent[] = [
    { seq: 1, ts, event: "contract_set", task: "S-01", workspace: "/repo", gate: "", artifact: "", disposition: "scout" },
    { seq: 2, ts, event: "attempt_accepted", task: "S-01", attempt: 1, accepted_by: "system" },
    { seq: 3, ts, event: "contract_set", task: "T-01", workspace: "/repo", gate: "true", artifact: "", gateTier: "wave" },
    { seq: 4, ts, event: "attempt_accepted", task: "T-01", attempt: 1, landing: "pending-conflict", accepted_by: "lead" },
    { seq: 5, ts, event: "attempt_accepted", task: "T-01", attempt: 1, landing: "landed", accepted_by: "lead" },
    { seq: 6, ts, event: "attempt_accepted", task: "T-01", attempt: 1, landing: "landed", accepted_by: "lead" },
    { seq: 7, ts, event: "contract_set", task: "T-other", workspace: "/other", gate: "true", artifact: "", gateTier: "wave" },
    { seq: 8, ts, event: "attempt_accepted", task: "T-other", attempt: 1, landing: "landed", accepted_by: "lead" },
    { seq: 9, ts, event: "contract_set", task: "T-02", workspace: "/repo", gate: "true", artifact: "", disposition: "designer" },
    { seq: 10, ts, event: "attempt_accepted", task: "T-02", attempt: 1, landing: "landed", accepted_by: "lead" },
    { seq: 11, ts, event: "contract_set", task: "T-cp", workspace: "/repo", gate: "true", artifact: "", gateTier: "checkpoint" },
    { seq: 12, ts, event: "attempt_accepted", task: "T-cp", attempt: 1, landing: "landed", accepted_by: "lead" },
    { seq: 13, ts, event: "contract_set", task: "T-03", workspace: "/repo", gate: "true", artifact: "" },
    { seq: 14, ts, event: "attempt_accepted", task: "T-03", attempt: 1, landing: "landed", accepted_by: "lead" },
  ] as LedgerEvent[];

  assert.deepEqual(countWritableWavesSinceCheckpoint(events.slice(0, 10), "/repo"), {
    wavesSinceCheckpoint: 2,
  });
  assert.deepEqual(countWritableWavesSinceCheckpoint(events.slice(0, 12), "/repo"), {
    wavesSinceCheckpoint: 0,
    lastCheckpointTask: "T-cp",
  });
  assert.deepEqual(countWritableWavesSinceCheckpoint(events, "/repo"), {
    wavesSinceCheckpoint: 1,
    lastCheckpointTask: "T-cp",
  });
  assert.deepEqual(countWritableWavesSinceCheckpoint(events, "/other"), {
    wavesSinceCheckpoint: 1,
  });
});

test("spool validates gateTier, emits Checkpoint Debt hint at threshold on accept/contract, resets on checkpoint, and renderLedgerLine shows tier tag", async (t) => {
  const dir = makeTempDir("gate-tier-spool-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const { repo, baseSha } = initRepo(dir);
  const resolved = resolveProject(repo);
  assert.ok(resolved.ok);
  writeProjectRegistration(stateDir, resolved.slug, { root: repo, lead: "lead-1" });

  // parseSpoolRequest rejects invalid gateTier and preserves valid values
  assert.equal(
    parseSpoolRequest({
      id: "bad-1",
      kind: "contract",
      task: "T-bad",
      workspace: repo,
      gate: "true",
      gateTier: "nightly",
      submitter: "lead",
    }),
    undefined,
  );
  const validated = parseSpoolRequest({
    id: "ok-1",
    kind: "contract",
    task: "T-ok",
    workspace: repo,
    gate: "true",
    gateTier: "checkpoint",
    submitter: "lead",
  });
  assert.equal(validated?.kind === "contract" ? validated.gateTier : undefined, "checkpoint");

  const factory = createFactory({ stateDir });
  const daemon = makeFakeDaemon();
  const deps = { daemon: () => daemon as never };

  // Land CHECKPOINT_DEBT_HINT_THRESHOLD writable wave tasks
  for (let i = 1; i <= CHECKPOINT_DEBT_HINT_THRESHOLD; i += 1) {
    const task = `T-0${i}`;
    const cRes = await handleSpoolRequest(
      factory,
      {
        id: `c-${i}`,
        kind: "contract",
        task,
        workspace: repo,
        gate: "true",
        gateTier: "wave",
        description: makeValidBrief(`Wave ${i}`),
        base: baseSha,
        seat: "lead",
        submitter: "lead",
      },
      deps,
    );
    assert.equal(cRes.ok, true, cRes.ok ? "" : `${cRes.code}: ${cRes.message}`);
    assert.match(cRes.summary, /· wave gate/);
    assert.match(cRes.summary, new RegExp(`in ${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.equal(cRes.summary.includes("consecutive writable waves landed"), false);

    const claim = await factory.claim({
      task,
      sha: baseSha,
      handoff: {
        outcome: "complete",
        scope: "README.md",
        verification: "true -> exit 0",
        unknowns: "none",
      },
    });
    assert.equal(claim.verdict, "green");

    const accRes = await handleSpoolRequest(
      factory,
      {
        id: `a-${i}`,
        kind: "accept",
        task,
        attempt: claim.attempt,
        by: "lead",
        seat: "lead",
        submitter: "lead",
      },
      deps,
    );
    assert.equal(accRes.ok, true, accRes.ok ? "" : `${accRes.code}: ${accRes.message}`);
    if (i < CHECKPOINT_DEBT_HINT_THRESHOLD) {
      assert.equal(accRes.summary.includes("consecutive writable waves landed"), false);
    } else {
      assert.match(
        accRes.summary,
        /4 consecutive writable waves landed since the last `checkpoint` gate/,
      );
    }
  }

  // Next wave contract also shows the non-blocking hint; a checkpoint contract suppresses it
  const nextWave = await handleSpoolRequest(
    factory,
    {
      id: "c-next-wave",
      kind: "contract",
      task: "T-05-wave",
      workspace: repo,
      gate: "true",
      gateTier: "wave",
      description: makeValidBrief("Wave 5"),
      base: baseSha,
      seat: "lead",
      submitter: "lead",
    },
    deps,
  );
  assert.equal(nextWave.ok, true);
  assert.match(nextWave.summary, /4 consecutive writable waves landed since the last `checkpoint` gate/);

  const cpContract = await handleSpoolRequest(
    factory,
    {
      id: "c-cp",
      kind: "contract",
      task: "T-06-cp",
      workspace: repo,
      gate: "true",
      gateTier: "checkpoint",
      description: makeValidBrief("Milestone checkpoint"),
      base: baseSha,
      seat: "lead",
      submitter: "lead",
    },
    deps,
  );
  assert.equal(cpContract.ok, true);
  assert.match(cpContract.summary, /· checkpoint gate/);
  assert.equal(cpContract.summary.includes("consecutive writable waves landed"), false);

  const cpClaim = await factory.claim({
    task: "T-06-cp",
    sha: baseSha,
    handoff: {
      outcome: "complete",
      scope: "README.md",
      verification: "true -> exit 0",
      unknowns: "none",
    },
  });
  const cpAccept = await handleSpoolRequest(
    factory,
    {
      id: "a-cp",
      kind: "accept",
      task: "T-06-cp",
      attempt: cpClaim.attempt,
      by: "lead",
      seat: "lead",
      submitter: "lead",
    },
    deps,
  );
  assert.equal(cpAccept.ok, true);
  assert.equal(cpAccept.summary.includes("consecutive writable waves landed"), false);

  // renderLedgerLine shows [wave] / [checkpoint] when present and preserves legacy format when omitted
  const ts = "2026-12-24T00:00:00.000Z";
  assert.equal(
    renderLedgerLine({ seq: 1, ts, event: "contract_set", task: "T-1", workspace: repo, gate: "npm test", artifact: "" }),
    'contract gate="npm test" artifact=',
  );
  assert.equal(
    renderLedgerLine({ seq: 2, ts, event: "contract_set", task: "T-2", workspace: repo, gate: "npm test", artifact: "", gateTier: "wave" }),
    'contract [wave] gate="npm test" artifact=',
  );
  assert.equal(
    renderLedgerLine({ seq: 3, ts, event: "contract_set", task: "T-3", workspace: repo, gate: "npm test", artifact: "", gateTier: "checkpoint" }),
    'contract [checkpoint] gate="npm test" artifact=',
  );
});

test("detectBootstrapPhase and buildSeatKickoffPacket handle greenfield, port, blueprint doc, read-only scout, and mature repos", (t) => {
  const dir = makeTempDir("bootstrap-phase-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const { repo, baseSha } = initRepo(dir, "greenfield");

  const topology: KickoffProductTopology = {
    slug: "pos-product",
    name: "POS Product",
    primaryProject: "pos-api",
    topologyRevision: 1,
    members: [
      { slug: "pos-api", role: "backend", dependsOn: [], root: "/w/pos-api", headSha: baseSha, contractPaths: ["openapi.yaml"], isPrimary: true },
      { slug: "pos-app", role: "mobile", dependsOn: ["pos-api"], root: repo, headSha: baseSha, contractPaths: [] },
    ],
  };

  // 1. Greenfield empty repo (only README.md -> 0 source files)
  assert.deepEqual(
    detectBootstrapPhase({ projectRoot: repo, ledgerEvents: [], hasLinkedSiblings: false }),
    { active: true, mode: "greenfield", hasBlueprintDoc: false, sourceFileCount: 0 },
  );
  const leadGreenfield = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: "greenfield-1",
    projectRoot: repo,
    ledgerEvents: [],
    stateDir,
    omitSystemPromptDuplicates: true,
  });
  assert.match(leadGreenfield, /## Bootstrap \/ Blueprint Phase \(0->1 Greenfield\)/);
  assert.match(leadGreenfield, /Phase 0a \(Blueprint First\)/);
  assert.match(leadGreenfield, /docs\/BLUEPRINT\.md/);

  // Supervisor kickoff never includes Bootstrap / Blueprint Phase
  const supGreenfield = buildSeatKickoffPacket({
    role: "supervisor",
    projectSlug: "greenfield-1",
    projectRoot: repo,
    ledgerEvents: [],
    stateDir,
    omitSystemPromptDuplicates: true,
  });
  assert.doesNotMatch(supGreenfield, /Bootstrap \/ Blueprint Phase/);

  // 2. Read-only accepted scout does NOT disable bootstrap phase
  const ts = "2026-12-24T00:00:00.000Z";
  const scoutEvents: LedgerEvent[] = [
    { seq: 1, ts, event: "contract_set", task: "S-01", workspace: repo, gate: "", artifact: "", disposition: "scout" },
    { seq: 2, ts, event: "attempt_accepted", task: "S-01", attempt: 1, accepted_by: "system" },
  ] as LedgerEvent[];
  assert.equal(
    detectBootstrapPhase({ projectRoot: repo, ledgerEvents: scoutEvents, hasLinkedSiblings: false }).active,
    true,
  );

  // 3. Port repo with 20 source files and linked siblings -> active port mode
  mkdirSync(join(repo, "src"), { recursive: true });
  for (let i = 1; i <= 20; i += 1) {
    writeFileSync(join(repo, "src", `f${i}.ts`), `export const v${i} = ${i};\n`);
  }
  execFileSync("git", ["add", "src"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "add 20 files"], { cwd: repo });

  assert.deepEqual(
    detectBootstrapPhase({ projectRoot: repo, ledgerEvents: [], hasLinkedSiblings: false }),
    { active: false, mode: "none", hasBlueprintDoc: false, sourceFileCount: 20 },
  );
  assert.deepEqual(
    detectBootstrapPhase({ projectRoot: repo, ledgerEvents: [], hasLinkedSiblings: true }),
    { active: true, mode: "port", hasBlueprintDoc: false, sourceFileCount: 20 },
  );
  const leadPort = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: "pos-app",
    projectRoot: repo,
    ledgerEvents: [],
    stateDir,
    omitSystemPromptDuplicates: true,
    productTopology: topology,
  });
  assert.match(leadPort, /## Bootstrap \/ Blueprint Phase \(0->1 Cross-Platform Port\)/);
  assert.match(leadPort, /linked_list_files/);

  // 4. Writable accepted wave turns off bootstrap phase
  const writableAcceptedEvents: LedgerEvent[] = [
    { seq: 1, ts, event: "contract_set", task: "T-01", workspace: repo, gate: "true", artifact: "", gateTier: "checkpoint" },
    { seq: 2, ts, event: "attempt_accepted", task: "T-01", attempt: 1, landing: "landed", accepted_by: "lead" },
  ] as LedgerEvent[];
  assert.equal(
    detectBootstrapPhase({ projectRoot: repo, ledgerEvents: writableAcceptedEvents, hasLinkedSiblings: true }).active,
    false,
  );

  // 5. docs/BLUEPRINT.md turns off Phase 0 and emits pointer line
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "docs", "BLUEPRINT.md"), "# Blueprint\n");
  assert.deepEqual(
    detectBootstrapPhase({ projectRoot: repo, ledgerEvents: [], hasLinkedSiblings: true }),
    { active: false, mode: "none", hasBlueprintDoc: true, sourceFileCount: 20 },
  );
  const leadWithBlueprint = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: "pos-app",
    projectRoot: repo,
    ledgerEvents: [],
    stateDir,
    omitSystemPromptDuplicates: true,
    productTopology: topology,
  });
  assert.doesNotMatch(leadWithBlueprint, /## Bootstrap \/ Blueprint Phase/);
  assert.match(leadWithBlueprint, /- Architecture blueprint: `docs\/BLUEPRINT\.md`/);

  // 6. Mature repo (> 40 source files even with linked siblings) -> inactive
  const { repo: matureRepo } = initRepo(dir, "mature");
  mkdirSync(join(matureRepo, "src"), { recursive: true });
  for (let i = 1; i <= 41; i += 1) {
    writeFileSync(join(matureRepo, "src", `m${i}.ts`), `export const m${i} = ${i};\n`);
  }
  execFileSync("git", ["add", "src"], { cwd: matureRepo });
  execFileSync("git", ["commit", "-m", "add 41 files"], { cwd: matureRepo });
  assert.deepEqual(
    detectBootstrapPhase({ projectRoot: matureRepo, ledgerEvents: [], hasLinkedSiblings: true }),
    { active: false, mode: "none", hasBlueprintDoc: false, sourceFileCount: 41 },
  );

  // 7. Non-git directory fails closed; unborn 0-commit git repo activates greenfield mode
  const nonGitDir = join(dir, "non-git");
  mkdirSync(nonGitDir, { recursive: true });
  assert.deepEqual(
    detectBootstrapPhase({ projectRoot: nonGitDir, ledgerEvents: [], hasLinkedSiblings: false }),
    { active: false, mode: "none", hasBlueprintDoc: false, sourceFileCount: 0 },
  );
  const unbornGitDir = join(dir, "unborn-git");
  mkdirSync(unbornGitDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: unbornGitDir });
  assert.deepEqual(
    detectBootstrapPhase({ projectRoot: unbornGitDir, ledgerEvents: [], hasLinkedSiblings: false }),
    { active: true, mode: "greenfield", hasBlueprintDoc: false, sourceFileCount: 0 },
  );
});

test("factory CLI rejects invalid --gate-tier and bridge.mjs validates/forwards gateTier", () => {
  const res = spawnSync(
    process.execPath,
    ["plugin/bin/factory.mjs", "contract", "--task", "T-1", "--workspace", process.cwd(), "--gate", "true", "--gate-tier", "bogus"],
    { encoding: "utf8" },
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}\n${res.stderr}`, /--gate-tier must be "wave" or "checkpoint"/);

  const bridgeSrc = readFileSync(join(process.cwd(), "plugin/bin/bridge.mjs"), "utf8");
  assert.match(bridgeSrc, /lead_set_contract: `gateTier` must be "wave" or "checkpoint"/);
  assert.match(bridgeSrc, /\.\.\.\(gateTier === undefined \? \{\} : \{ gateTier \}\)/);
});

test("aligned manifest architecture docs act as Blueprint, bootstrap stays Phase 0, and legacy notebooks surface 2-tier gate hints", (t) => {
  const dir = makeTempDir("blueprint-manifest-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");

  // 1. Aligned ARCHITECTURE.md and CONTEXT.md act as Blueprint without docs/BLUEPRINT.md
  for (const arch of ["ARCHITECTURE.md", "CONTEXT.md"] as const) {
    const slug = `aligned-${arch === "ARCHITECTURE.md" ? "arch" : "ctx"}`;
    const { repo } = initRepo(dir, slug);
    writeFileSync(join(repo, "AGENTS.md"), "# Repo Rules\n- Run `npm test`.\n");
    writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
    writeFileSync(join(repo, arch), `# ${arch}\nModule boundaries.\n`);
    mkdirSync(join(repo, ".paseo-factory"), { recursive: true });
    const manifest: RepoManifest = {
      schemaVersion: 1,
      docsProfile: REPO_DOCS_PROFILE,
      mode: "aligned",
      alignedAt: "2026-12-26T00:00:00.000Z",
      docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md", architecture: arch },
      verification: {
        fastSlice: "node --test test/fast.test.ts",
        fullGate: "npm run check",
        sequentialFlag: "--test-concurrency=1",
      },
      defaults: {},
      docsDigest: "0".repeat(64),
    };
    const stamped = stampRepoManifestProvenance(manifest, repo, manifest.alignedAt);
    writeFileSync(join(repo, REPO_MANIFEST_PATH), JSON.stringify(stamped, null, 2) + "\n");

    assert.equal(resolveProjectBlueprintPath(repo), arch);
    assert.deepEqual(
      detectBootstrapPhase({ projectRoot: repo, ledgerEvents: [], hasLinkedSiblings: false }),
      { active: false, mode: "none", hasBlueprintDoc: true, sourceFileCount: 0 },
    );

    const packetNoNb = buildSeatKickoffPacket({
      role: "lead",
      projectSlug: slug,
      projectRoot: repo,
      ledgerEvents: [],
      stateDir,
      omitSystemPromptDuplicates: true,
    });
    assert.doesNotMatch(packetNoNb, /## Bootstrap \/ Blueprint Phase/);
    assert.match(packetNoNb, new RegExp(`- Architecture blueprint: \`${arch.replace(".", "\\.")}\``));

    // Legacy single-gate notebook.md surfaces 2-tier manifest hint without Turn-1 fallback label
    writeProjectNotebook(
      stateDir,
      "# Notebook\n## 1. Verification & Run Recipe\n- Run `npm run check`\n## 2. Recurrence Guard\n| Cause | Effect |\n|---|---|\n",
      slug,
      repo,
    );
    const packetLegacyNb = buildSeatKickoffPacket({
      role: "lead",
      projectSlug: slug,
      projectRoot: repo,
      ledgerEvents: [],
      stateDir,
      omitSystemPromptDuplicates: true,
    });
    assert.equal(packetLegacyNb.includes("Repo manifest verification (Turn-1 fallback)"), false);
    assert.match(packetLegacyNb, /- Repo manifest 2-tier gates \(notebook precedence;/);
    assert.match(packetLegacyNb, /fastSlice=`node --test test\/fast\.test\.ts`/);
    assert.match(packetLegacyNb, /fullGate=`npm run check`/);

    // Notebook already documenting Fast Slice omits the extra 2-tier hint
    writeProjectNotebook(
      stateDir,
      "# Notebook\n## 1. Verification & Run Recipe\n- **Fast Slice**: `node --test test/fast.test.ts`\n- **Full Gate**: `npm run check`\n## 2. Recurrence Guard\n| Cause | Effect |\n|---|---|\n",
      slug,
      repo,
    );
    const packetTwoTierNb = buildSeatKickoffPacket({
      role: "lead",
      projectSlug: slug,
      projectRoot: repo,
      ledgerEvents: [],
      stateDir,
      omitSystemPromptDuplicates: true,
    });
    assert.equal(packetTwoTierNb.includes("Repo manifest 2-tier gates"), false);
  }

  // 2. Greenfield bootstrap manifest (no docs.architecture) stays in Phase 0
  const { repo: bootRepo } = initRepo(dir, "boot-only");
  const boot = renderBootstrapDocs(bootRepo, "boot-only");
  for (const [rel, content] of Object.entries(boot.files)) {
    mkdirSync(join(bootRepo, rel, ".."), { recursive: true });
    writeFileSync(join(bootRepo, rel), content, "utf8");
  }
  assert.equal(resolveProjectBlueprintPath(bootRepo), undefined);
  assert.deepEqual(
    detectBootstrapPhase({ projectRoot: bootRepo, ledgerEvents: [], hasLinkedSiblings: false }),
    { active: true, mode: "greenfield", hasBlueprintDoc: false, sourceFileCount: 0 },
  );

  // 3. Lead Scout-First Context Discipline names all three blueprint paths
  assert.match(LEAD_WAVE_LAWS[0] ?? "", /ARCHITECTURE\.md/);
  assert.match(LEAD_WAVE_LAWS[0] ?? "", /CONTEXT\.md/);
  assert.match(LEAD_WAVE_LAWS[0] ?? "", /docs\/BLUEPRINT\.md/);
});
