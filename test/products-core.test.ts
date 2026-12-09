import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_CONTRACT_HANDOFF_DIGEST_BYTES,
  MAX_CONTRACT_HANDOFF_HEADER_BYTES,
  MAX_TERMINAL_PRODUCT_DISPATCHES,
  attachDispatchMailId,
  buildContractHandoffDigest,
  cascadeUpstreamFailure,
  classifySetupActionScope,
  classifySetupActionTier,
  deleteProductRegistration,
  detectDispatchCycle,
  enqueueLeadMail,
  findProductByProject,
  formatContractHandoffDigest,
  formatContractHandoffHeader,
  formatSetupActionLabel,
  isProtectedFactoryStatePath,
  listProductRegistrations,
  loadLanes,
  productLanesPath,
  productMailboxPath,
  projectLanesPath,
  queueOrReadyProductDispatch,
  readDispatchDeps,
  readLeadMailbox,
  readProductRegistration,
  readProjectRegistration,
  resolveProductMember,
  resolveProductRegistration,
  resolveSupervisorMailboxPath,
  saveLanes,
  settleProductDispatches,
  validateFactorySetupInput,
  withProductIngressLock,
  writeDispatchDeps,
  writeProductRegistration,
  writeProjectRegistration,
} from "../src/index.ts";
import { applyLaneProfile, resetProjectLanes, saveLaneProfile } from "../src/lanes.ts";
import { buildSeatKickoffPacket } from "../src/preflight.ts";
import { isPaseoFactoryToolName } from "../src/choke.ts";
import { catalog } from "../src/mcp/catalog.ts";
import { FACTORY_VIEW_VERSION, FactoryOverviewViewSchema, FactoryViewSchema, PanelViewSchema, ScopedLaneRefSchema } from "../plugin/shared/view.ts";
import { SetupProposalActionSchema, productCreate, productList } from "../plugin/shared/rpc.ts";
import { disposeDir, factoryErrorCode, gitCommitAll, makeTempDir } from "./helpers.ts";

function makeMemberRepo(baseDir: string, name: string): string {
  const repoDir = join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), `# ${name}\n`);
  gitCommitAll(repoDir);
  return repoDir;
}

test("Product CRUD, single-Product membership invariant, Primary validation, and 3-color DFS cycle detection", (t) => {
  const dir = makeTempDir("products-core-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const repoA = makeMemberRepo(dir, "backend");
  const repoB = makeMemberRepo(dir, "web");
  const repoC = makeMemberRepo(dir, "mobile");

  writeProjectRegistration(stateDir, "backend-1", { root: repoA, name: "backend" });
  writeProjectRegistration(stateDir, "web-1", { root: repoB, name: "web" });
  writeProjectRegistration(stateDir, "mobile-1", { root: repoC, name: "mobile" });

  // Cycle detection: self-dependency & 2/3-node cycles refuse
  assert.throws(
    () =>
      writeProductRegistration(stateDir, {
        schemaVersion: 1,
        slug: "pos-tax",
        name: "POS Tax",
        primaryProject: "backend-1",
        members: [
          { slug: "backend-1", role: "backend", dependsOn: ["backend-1"], contractPaths: ["api/"], contractPolicy: "read-only" },
        ],
        topologyRevision: 1,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
      }),
    factoryErrorCode("product-dependency-cycle"),
  );

  assert.throws(
    () =>
      writeProductRegistration(stateDir, {
        schemaVersion: 1,
        slug: "pos-tax",
        name: "POS Tax",
        primaryProject: "backend-1",
        members: [
          { slug: "backend-1", role: "backend", dependsOn: ["mobile-1"], contractPaths: ["api/"], contractPolicy: "read-only" },
          { slug: "web-1", role: "web", dependsOn: ["backend-1"], contractPaths: [], contractPolicy: "read-only" },
          { slug: "mobile-1", role: "mobile", dependsOn: ["web-1"], contractPaths: [], contractPolicy: "read-only" },
        ],
        topologyRevision: 1,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
      }),
    factoryErrorCode("product-dependency-cycle"),
  );

  // Invalid primaryProject refuses
  assert.throws(
    () =>
      writeProductRegistration(stateDir, {
        schemaVersion: 1,
        slug: "pos-tax",
        name: "POS Tax",
        primaryProject: "web-1",
        members: [
          { slug: "backend-1", role: "backend", dependsOn: [], contractPaths: ["api/"], contractPolicy: "read-only" },
        ],
        topologyRevision: 1,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
      }),
    factoryErrorCode("invalid-primary-project"),
  );

  // Valid acyclic DAG persists atomically
  const created = writeProductRegistration(stateDir, {
    schemaVersion: 1,
    slug: "pos-tax",
    name: "POS Tax",
    primaryProject: "backend-1",
    members: [
      { slug: "backend-1", role: "backend", dependsOn: [], contractPaths: ["openapi/", "db/migrations"], contractPolicy: "read-only" },
      { slug: "web-1", role: "web", dependsOn: ["backend-1"], contractPaths: [], contractPolicy: "read-only" },
      { slug: "mobile-1", role: "mobile", dependsOn: ["backend-1"], contractPaths: [], contractPolicy: "read-only" },
    ],
    topologyRevision: 1,
    supervisor: "sup-agent-1",
    workspaceId: "ws-1",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
  });
  writeProjectRegistration(stateDir, "backend-1", { root: repoA, productSlug: "pos-tax", deliveredTopologyRevision: 1 });
  writeProjectRegistration(stateDir, "web-1", { root: repoB, productSlug: "pos-tax" });
  writeProjectRegistration(stateDir, "mobile-1", { root: repoC, productSlug: "pos-tax" });

  assert.equal(readProductRegistration(stateDir, "pos-tax")?.slug, "pos-tax");
  assert.equal(listProductRegistrations(stateDir).length, 1);
  assert.equal(findProductByProject(stateDir, "web-1")?.slug, "pos-tax");
  assert.equal(resolveProductRegistration(stateDir, "POS Tax")?.slug, "pos-tax");
  assert.equal(resolveProductMember(stateDir, created, "mobile")?.slug, "mobile-1");

  // Single-Product membership invariant: web-1 cannot join another Product
  assert.throws(
    () =>
      writeProductRegistration(stateDir, {
        schemaVersion: 1,
        slug: "other-prod",
        name: "Other",
        primaryProject: "web-1",
        members: [{ slug: "web-1", dependsOn: [], contractPaths: [], contractPolicy: "read-only" }],
        topologyRevision: 1,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
      }),
    factoryErrorCode("project-already-in-product"),
  );

  // ProjectRegistration null merge law clears productSlug & deliveredTopologyRevision
  writeProjectRegistration(stateDir, "backend-1", { root: repoA, productSlug: null, deliveredTopologyRevision: null });
  const clearedReg = readProjectRegistration(stateDir, "backend-1");
  assert.equal(clearedReg?.productSlug, undefined);
  assert.equal(clearedReg?.deliveredTopologyRevision, undefined);

  assert.equal(deleteProductRegistration(stateDir, "pos-tax"), true);
  assert.equal(readProductRegistration(stateDir, "pos-tax"), undefined);
});

test("withProductIngressLock serializes per Product, allows re-entry, and isolates distinct Products", async () => {
  const events: string[] = [];
  const tick = (ms = 8) => new Promise((r) => setTimeout(r, ms));

  const a1 = withProductIngressLock("/state", "prod-a", async () => {
    events.push("a1:start");
    await tick(15);
    const inner = await withProductIngressLock("/state", "prod-a", async () => "reentrant");
    assert.equal(inner, "reentrant");
    events.push("a1:end");
    return 1;
  });
  const a2 = withProductIngressLock("/state", "prod-a", async () => {
    events.push("a2:start");
    events.push("a2:end");
    return 2;
  });
  const b1 = withProductIngressLock("/state", "prod-b", async () => {
    events.push("b1:start");
    events.push("b1:end");
    return 3;
  });

  const res = await Promise.all([a1, a2, b1]);
  assert.deepEqual(res, [1, 2, 3]);
  assert.equal(events.indexOf("a1:end") < events.indexOf("a2:start"), true);
  assert.equal(events.indexOf("b1:end") < events.indexOf("a1:end"), true);
});

test("Product Supervisor lanes.json precedence, applyLaneProfile, resetProjectLanes, and mailbox routing", (t) => {
  const dir = makeTempDir("product-lanes-mail-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const repoA = makeMemberRepo(dir, "be");
  const repoB = makeMemberRepo(dir, "fe");

  writeProjectRegistration(stateDir, "be-1", { root: repoA, productSlug: "suite" });
  writeProjectRegistration(stateDir, "fe-1", { root: repoB, productSlug: "suite" });
  writeProductRegistration(stateDir, {
    schemaVersion: 1,
    slug: "suite",
    name: "Suite",
    primaryProject: "be-1",
    members: [
      { slug: "be-1", dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
      { slug: "fe-1", dependsOn: ["be-1"], contractPaths: [], contractPolicy: "read-only" },
    ],
    topologyRevision: 1,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
  });

  // Stale per-project supervisor lane is ignored when in a Product
  mkdirSync(join(stateDir, "projects", "fe-1"), { recursive: true });
  writeFileSync(projectLanesPath(stateDir, "fe-1"), JSON.stringify({ supervisor: "claude/stale", lead: "pi/zcode/glm-5.3" }));

  const savedSup = saveLanes(stateDir, { supervisor: "claude/sonnet-4", lead: "codex/gpt-5" }, "be-1");
  assert.equal(savedSup.ok, true);
  assert.equal(existsSync(productLanesPath(stateDir, "suite")), true);
  const prodLanesRaw = JSON.parse(readFileSync(productLanesPath(stateDir, "suite"), "utf8")) as Record<string, string>;
  assert.equal(prodLanesRaw.supervisor, "claude/sonnet-4");
  assert.equal(prodLanesRaw.lead, undefined);

  // Member B inherits shared Product supervisor lane while keeping its own lead lane
  const feLanes = loadLanes(stateDir, "fe-1");
  assert.equal(feLanes.ok, true);
  if (feLanes.ok) {
    assert.equal(feLanes.lanes.supervisor, "claude/sonnet-4");
    assert.equal(feLanes.lanes.lead, "pi/zcode/glm-5.3");
  }

  // applyLaneProfile writes supervisor to productDir and non-supervisor to projectDir
  saveLaneProfile(stateDir, {
    id: "fast",
    name: "Fast",
    lanes: {
      supervisor: "claude/opus-4",
      lead: "codex/o3",
      worker: "pi/zcode/glm-5.3",
      watch: "pi/zcode/glm-5.3",
      freshEyes: "pi/zcode/glm-5.3",
    },
  });
  const applied = applyLaneProfile(stateDir, "fast", "fe-1");
  assert.equal(applied.lanes.supervisor, "claude/opus-4");
  const beAfterProfile = loadLanes(stateDir, "be-1");
  assert.equal(beAfterProfile.ok && beAfterProfile.lanes.supervisor, "claude/opus-4");

  // resetProjectLanes removes project lanes.json without mutating productDir/lanes.json
  const reset = resetProjectLanes(stateDir, "fe-1");
  assert.equal(reset.removed, true);
  assert.equal(reset.lanes.supervisor, "claude/opus-4");
  assert.equal(existsSync(productLanesPath(stateDir, "suite")), true);

  // Mailbox routing + new metadata fields
  const resolvedSupPath = resolveSupervisorMailboxPath(stateDir, "fe-1");
  assert.equal(resolvedSupPath, productMailboxPath(stateDir, "suite"));
  enqueueLeadMail(resolvedSupPath, {
    to: "supervisor",
    from: "lead",
    kind: "report",
    fromProject: "be-1",
    dispatchId: "dsp_1",
    topologyRevision: 2,
    contractDigestSummary: "Added /tax-code",
    text: "Wave done",
  });
  const folded = readLeadMailbox(resolvedSupPath);
  assert.equal(folded.supervisorQueued.length, 1);
  assert.equal(folded.supervisorQueued[0]?.fromProject, "be-1");
  assert.equal(folded.supervisorQueued[0]?.dispatchId, "dsp_1");
  assert.equal(folded.supervisorQueued[0]?.topologyRevision, 2);
  assert.equal(folded.supervisorQueued[0]?.contractDigestSummary, "Added /tax-code");
});

test("dispatch-deps.json waitFor queuing, Contract Handoff Digest <= 2048B/4096B, cycle detection, fail-closed cascades & pruning", (t) => {
  const dir = makeTempDir("product-dispatch-deps-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");

  const d1 = queueOrReadyProductDispatch(stateDir, "suite", {
    dispatchId: "dsp_be",
    targetProject: "be-1",
    message: "Add taxCode to API",
    baseHeadSha: "1111111",
  });
  assert.equal(d1.outcome, "ready");

  const d2 = queueOrReadyProductDispatch(stateDir, "suite", {
    dispatchId: "dsp_web",
    targetProject: "web-1",
    message: "Render taxCode in web",
    waitFor: ["dsp_be"],
  });
  assert.equal(d2.outcome, "waiting");
  if (d2.outcome === "waiting") assert.deepEqual(d2.blockedOn, ["dsp_be"]);

  // Idempotent repeat succeeds; mismatched duplicate throws
  const d2Repeat = queueOrReadyProductDispatch(stateDir, "suite", {
    dispatchId: "dsp_web",
    targetProject: "web-1",
    message: "Render taxCode in web",
    waitFor: ["dsp_be"],
  });
  assert.equal(d2Repeat.idempotent, true);
  assert.throws(
    () =>
      queueOrReadyProductDispatch(stateDir, "suite", {
        dispatchId: "dsp_web",
        targetProject: "mobile-1",
        message: "Different",
      }),
    factoryErrorCode("duplicate-dispatch-id"),
  );

  // Cycle check refuses self & transitive cycle
  const depsFile = readDispatchDeps(stateDir, "suite");
  assert.throws(() => detectDispatchCycle(depsFile.dispatches, "dsp_be", ["dsp_web"]), factoryErrorCode("dispatch-cycle"));
  assert.throws(() => detectDispatchCycle(depsFile.dispatches, "dsp_self", ["dsp_self"]), factoryErrorCode("dispatch-cycle"));

  attachDispatchMailId(stateDir, "suite", "dsp_be", "mail-be-1");

  // Oversized digest is strictly bounded <= 2048 B, header <= 4096 B
  const hugeDigest = buildContractHandoffDigest({
    fromProject: "be-1",
    headSha: "abcdef1234567890",
    contractFiles: Array.from({ length: 40 }, (_, i) => `src/contracts/very-long-contract-file-name-${i}.ts`),
    summary: "X".repeat(4000),
    breakingChanges: ["Breaking A", "Breaking B"],
    exports: ["TaxCodeDTO"],
    migrationNotes: ["Run codegen"],
  });
  const formattedDigest = formatContractHandoffDigest(hugeDigest);
  assert.ok(Buffer.byteLength(formattedDigest, "utf8") <= MAX_CONTRACT_HANDOFF_DIGEST_BYTES);
  const formattedHeader = formatContractHandoffHeader([hugeDigest, hugeDigest, hugeDigest]);
  assert.ok(Buffer.byteLength(formattedHeader, "utf8") <= MAX_CONTRACT_HANDOFF_HEADER_BYTES);

  // Settle upstream -> releases waiting downstream with digestHeader
  const settled = settleProductDispatches(stateDir, "suite", {
    projectSlug: "be-1",
    dispatchId: "dsp_be",
    digest: hugeDigest,
  });
  assert.deepEqual(settled.settledIds, ["dsp_be"]);
  assert.equal(settled.released.length, 1);
  assert.equal(settled.released[0]?.node.dispatchId, "dsp_web");
  assert.match(settled.released[0]?.digestHeader ?? "", /## Contract Handoff Digest \(be-1@abcdef1\)/);

  // Fail-closed cascade: upstream blocked cascades across transitive waiting nodes
  const u1 = queueOrReadyProductDispatch(stateDir, "suite", {
    dispatchId: "dsp_up",
    targetProject: "be-1",
    message: "Step 1",
  });
  assert.equal(u1.outcome, "ready");
  queueOrReadyProductDispatch(stateDir, "suite", {
    dispatchId: "dsp_mid",
    targetProject: "web-1",
    message: "Step 2",
    waitFor: ["dsp_up"],
  });
  queueOrReadyProductDispatch(stateDir, "suite", {
    dispatchId: "dsp_leaf",
    targetProject: "mobile-1",
    message: "Step 3",
    waitFor: ["dsp_mid"],
  });

  const cascaded = cascadeUpstreamFailure(stateDir, "suite", {
    status: "blocked",
    dispatchId: "dsp_up",
    reason: "needs_human on schema",
  });
  assert.deepEqual(cascaded.directIds, ["dsp_up"]);
  assert.deepEqual(cascaded.cascadedIds.sort(), ["dsp_leaf", "dsp_mid"]);
  assert.throws(
    () =>
      queueOrReadyProductDispatch(stateDir, "suite", {
        dispatchId: "dsp_after_fail",
        targetProject: "mobile-1",
        message: "Late",
        waitFor: ["dsp_leaf"],
      }),
    factoryErrorCode("waitfor-upstream-failed"),
  );

  // Bounded pruning keeps <= 200 terminal entries
  const bigDispatches: Record<string, any> = {};
  for (let i = 0; i < 230; i += 1) {
    bigDispatches[`dsp_old_${String(i).padStart(3, "0")}`] = {
      dispatchId: `dsp_old_${String(i).padStart(3, "0")}`,
      targetProject: "be-1",
      message: "old",
      waitFor: [],
      status: "satisfied",
      createdAt: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
      satisfiedAt: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
    };
  }
  const written = writeDispatchDeps(stateDir, "suite", { schemaVersion: 1, dispatches: bigDispatches });
  assert.equal(Object.keys(written.dispatches).length, MAX_TERMINAL_PRODUCT_DISPATCHES);
});

test("Factory setup set_product_member_contract, choke.ts tool/path fences, preflight topology & shared view/rpc schemas", (t) => {
  const dir = makeTempDir("product-schemas-");
  disposeDir(t, dir);

  const validated = validateFactorySetupInput(
    [
      {
        kind: "set_product_member_contract",
        project: "backend-1",
        role: "backend",
        dependsOn: [],
        contractPaths: ["./openapi/", "src/dto/"],
        contractPolicy: "read-only",
      },
    ],
    "Expose backend OpenAPI contract to web & mobile",
  );
  assert.equal(validated.tier, 2);
  assert.equal(classifySetupActionTier(validated.actions[0]!), 2);
  assert.equal(classifySetupActionScope(validated.actions[0]!), "product-scoped");
  assert.match(formatSetupActionLabel(validated.actions[0]!), /backend-1/);

  // Rejects secret patterns in contractPaths
  assert.throws(
    () =>
      validateFactorySetupInput(
        [{ kind: "set_product_member_contract", project: "backend-1", contractPaths: [".env.local"] }],
        "Bad secret path",
      ),
    factoryErrorCode("invalid-contract-paths"),
  );

  // Choke tool & state path guards
  assert.equal(isPaseoFactoryToolName("linked_list_files"), true);
  assert.equal(isPaseoFactoryToolName("linked_read_file"), true);
  assert.equal(isPaseoFactoryToolName("mcp__paseo_factory__linked_read_file"), true);
  assert.equal(isProtectedFactoryStatePath("/state/products/suite/product.json", "/state"), true);

  // Catalog roles include linked_* for supervisor, lead, agent, NOT unbound
  for (const role of ["supervisor", "lead", "agent"] as const) {
    assert.equal(catalog.roles[role].includes("linked_list_files"), true);
    assert.equal(catalog.roles[role].includes("linked_read_file"), true);
  }
  assert.equal(catalog.roles.unbound.includes("linked_list_files"), false);
  assert.equal(catalog.roles.unbound.includes("linked_read_file"), false);

  // Preflight packet renders Product Topology for supervisor and Linked Projects for lead
  const repoA = makeMemberRepo(dir, "repoA");
  const supPacket = buildSeatKickoffPacket({
    role: "supervisor",
    projectSlug: "repoA-1",
    projectRoot: repoA,
    ledgerEvents: [],
    productTopology: {
      slug: "suite",
      name: "Suite",
      primaryProject: "repoA-1",
      topologyRevision: 3,
      members: [
        { slug: "repoA-1", role: "backend", dependsOn: [], root: repoA, headSha: "1234567", contractPaths: ["api/"], isPrimary: true },
        { slug: "repoB-1", role: "web", dependsOn: ["repoA-1"], root: "/w/web", headSha: "7654321", contractPaths: [] },
      ],
    },
  });
  assert.match(supPacket, /## Product Topology \(suite · rev 3\)/);
  assert.match(supPacket, /linked_list_files/);

  const leadPacket = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: "repoB-1",
    projectRoot: repoA,
    ledgerEvents: [],
    productTopology: {
      slug: "suite",
      name: "Suite",
      primaryProject: "repoA-1",
      topologyRevision: 3,
      members: [
        { slug: "repoA-1", role: "backend", dependsOn: [], root: repoA, headSha: "1234567", contractPaths: ["api/"], isPrimary: true },
        { slug: "repoB-1", role: "web", dependsOn: ["repoA-1"], root: "/w/web", headSha: "7654321", contractPaths: [] },
      ],
    },
  });
  assert.match(leadPacket, /## Linked Projects \(Read-Only Contracts — suite · rev 3\)/);
  assert.match(leadPacket, /Sibling repoA-1/);

  // View & RPC schema sanity checks
  assert.equal(FACTORY_VIEW_VERSION, 5);
  assert.equal(ScopedLaneRefSchema.parse({ provider: "claude", model: "sonnet", scope: "project", sharedByProduct: true }).sharedByProduct, true);
  assert.equal(
    SetupProposalActionSchema.parse({ kind: "set_product_member_contract", project: "repoA-1", contractPaths: ["api/"] }).kind,
    "set_product_member_contract",
  );
  assert.equal(productList.name, "factory.product.list");
  assert.equal(productCreate.name, "factory.product.create");
  assert.ok(PanelViewSchema.shape.product);
  assert.ok(FactoryOverviewViewSchema.shape.products);
  assert.ok(FactoryViewSchema.shape.products);
});
