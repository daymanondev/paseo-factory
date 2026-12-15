import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import {
  readProductRegistration,
  writeProductRegistration,
} from "../plugin/server/core/products.ts";
import {
  projectStateDir,
  readProjectRegistration,
  writeProjectRegistration,
} from "../plugin/server/core/project.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { createProductService } from "../plugin/server/product-service.ts";
import { createFactoryRegistry } from "../plugin/server/projects.ts";
import { injectSessionEnv } from "../plugin/server/roles.ts";
import {
  resolveSupervisorBinding,
  selfHealAllProductMembers,
  selfHealProjectSupervisorIfStale,
  writeNormalizedProjectRegistration,
  type SeatBindingSelfHealEvent,
} from "../plugin/server/seat-binding.ts";
import { createSupervisorHandoffRuntime } from "../plugin/server/supervisor-handoff.ts";
import { createSurfaceHandlers } from "../plugin/server/surface-rpc.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

function makeRepo(parent: string, name: string): { root: string; slug: string } {
  const root = join(parent, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), `# ${name}\n`);
  gitCommitAll(root, `init ${name}`);
  const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim();
  void common;
  return { root, slug: name };
}

test("SeatBinding: cloned pos-tax-android-1f0d84 shape resolves canonical product.json.supervisor and self-heals stale project.json.supervisor atomically", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const slug = "pos-tax-android-1f0d84";
  const repoRoot = join(dir, "pos-tax-android");
  mkdirSync(repoRoot, { recursive: true });

  const staleSup = "a9cfab15-ebc1-4daa-ae1b-dc06e9c3e792";
  const canonicalSup = "ff8a453a-6d44-4ade-bfee-b8707d397bb1";
  const leadId = "09047787-2cdd-47cf-8e44-7ca72a3fa184";

  writeProjectRegistration(stateDir, slug, {
    root: repoRoot,
    name: "pos-tax-android",
    productSlug: "pos-tax",
    supervisor: staleSup,
    lead: leadId,
    workspaceId: "ws-android",
    deliveredTopologyRevision: 4,
  });

  writeProductRegistration(stateDir, {
    schemaVersion: 1,
    slug: "pos-tax",
    name: "POS Tax",
    primaryProject: slug,
    members: [
      {
        slug,
        role: "mobile",
        dependsOn: [],
        contractPaths: ["app/**"],
        contractPolicy: "read-only",
      },
    ],
    topologyRevision: 5,
    supervisor: canonicalSup,
    workspaceId: "ws-android",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  // 1. Even before self-heal, resolveSupervisorBinding NEVER trusts stale project.json.supervisor
  const before = resolveSupervisorBinding(stateDir, slug);
  assert.deepEqual(before, {
    supervisor: canonicalSup,
    source: "product",
    staleProjectSupervisor: staleSup,
  });

  // 2. selfHealProjectSupervisorIfStale clears ONLY supervisor while leaving every other field intact
  const events: SeatBindingSelfHealEvent[] = [];
  const logs: string[] = [];
  const healed = selfHealProjectSupervisorIfStale(stateDir, slug, {
    onSelfHeal: (e) => events.push(e),
    onLog: (m) => logs.push(m),
  });
  assert.equal(healed.healed, true);
  assert.equal(healed.clearedSupervisor, staleSup);
  assert.equal(healed.productSlug, "pos-tax");
  assert.deepEqual(healed.binding, {
    supervisor: canonicalSup,
    source: "product",
    staleProjectSupervisor: null,
  });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    event: "seat_binding_self_healed",
    slug,
    productSlug: "pos-tax",
    clearedProjectSupervisor: staleSup,
    canonicalSupervisor: canonicalSup,
  });
  assert.equal(logs.some((line) => line.includes("seat_binding_self_healed")), true);

  const afterReg = readProjectRegistration(stateDir, slug);
  assert.equal(afterReg?.supervisor, undefined);
  assert.equal(afterReg?.lead, leadId);
  assert.equal(afterReg?.productSlug, "pos-tax");
  assert.equal(afterReg?.deliveredTopologyRevision, 4);
  assert.equal(afterReg?.workspaceId, "ws-android");
  const rawJson = JSON.parse(readFileSync(join(projectStateDir(stateDir, slug), "project.json"), "utf8")) as Record<string, unknown>;
  assert.equal(rawJson.supervisor ?? null, null);

  // 3. Idempotent on second call
  const second = selfHealProjectSupervisorIfStale(stateDir, slug, { onSelfHeal: (e) => events.push(e) });
  assert.equal(second.healed, false);
  assert.equal(events.length, 1);

  // 4. Standalone project resolves from project.json.supervisor
  const soloSlug = "solo-repo-111111";
  writeNormalizedProjectRegistration(stateDir, soloSlug, {
    root: join(dir, "solo"),
    supervisor: "sup-solo-1",
    lead: "lead-solo-1",
  });
  assert.deepEqual(resolveSupervisorBinding(stateDir, soloSlug), {
    supervisor: "sup-solo-1",
    source: "project",
    staleProjectSupervisor: null,
  });

  // 5. writeNormalizedProjectRegistration blocks setting supervisor on a Product member
  writeNormalizedProjectRegistration(stateDir, slug, {
    root: repoRoot,
    supervisor: "attacker-stale-sup",
    lead: "new-lead-1",
  });
  assert.equal(readProjectRegistration(stateDir, slug)?.supervisor, undefined);
  assert.equal(readProjectRegistration(stateDir, slug)?.lead, "new-lead-1");
});

test("A2 leaks #1, #3, #4 + boot/project-load/ensure self-heal clear stale member project.json.supervisor", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const repoA = makeRepo(dir, "repo-a").root;
  const repoB = makeRepo(dir, "repo-b").root;
  const repoC = makeRepo(dir, "repo-c").root;

  const registry = createFactoryRegistry({ stateDir });
  t.after(() => registry.stop());

  const { resolveProject } = await import("../plugin/server/projects.ts");
  const pA = resolveProject(repoA);
  const pB = resolveProject(repoB);
  const pC = resolveProject(repoC);
  assert.ok(pA.ok && pB.ok && pC.ok);

  // Pre-seed standalone supervisors
  writeProjectRegistration(stateDir, pA.slug, { root: pA.root, supervisor: "sup-a-old", lead: "lead-a" });
  writeProjectRegistration(stateDir, pB.slug, { root: pB.root, supervisor: "sup-b-old", lead: "lead-b" });
  writeProjectRegistration(stateDir, pC.slug, { root: pC.root, supervisor: "sup-c-old", lead: "lead-c" });

  const archived: string[] = [];
  const sent: Array<{ id: string; text: string }> = [];
  const agents = [
    { id: "sup-a-old", provider: "pi/zcode/glm-5.3", title: "Supervisor", status: "idle" as const, labels: { seat: "supervisor", project: pA.slug }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-12-01T00:00:00.000Z", cwd: pA.root },
    { id: "sup-b-old", provider: "pi/zcode/glm-5.3", title: "Supervisor", status: "idle" as const, labels: { seat: "supervisor", project: pB.slug }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-12-01T00:00:00.000Z", cwd: pB.root },
    { id: "sup-c-old", provider: "pi/zcode/glm-5.3", title: "Supervisor", status: "idle" as const, labels: { seat: "supervisor", project: pC.slug }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-12-01T00:00:00.000Z", cwd: pC.root },
    { id: "lead-a", provider: "pi/zcode/glm-5.3", title: "Lead", status: "idle" as const, labels: { seat: "lead", project: pA.slug }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-12-01T00:00:00.000Z", cwd: pA.root },
  ];
  const fakeDaemon = {
    agents: {
      list: async () => ({ entries: agents.filter((a) => a.archivedAt === null).map((agent) => ({ agent })) }),
      create: async (input: { config: { provider: string }; labels?: Record<string, string>; cwd?: string; title?: string }) => {
        const id = `created-${agents.length + 1}`;
        agents.push({
          id,
          provider: input.config.provider,
          title: input.title ?? "Seat",
          status: "idle",
          labels: input.labels ?? {},
          archivedAt: null,
          requiresAttention: false,
          attentionReason: null,
          updatedAt: new Date().toISOString(),
          cwd: input.cwd ?? pA.root,
        } as never);
        return { id };
      },
      ref: (id: string) => ({
        send: async (text: string) => { sent.push({ id, text }); return { messageId: `m-${sent.length}` }; },
        archive: async () => { archived.push(id); const row = agents.find((a) => a.id === id); if (row) row.archivedAt = new Date().toISOString() as never; return { archivedAt: new Date().toISOString() }; },
        update: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: { listAvailable: async () => ({ providers: [{ provider: "pi", available: true }] }), listModels: async () => ({ models: [{ id: "zcode/glm-5.3" }] }) },
  };

  // Leak #4: createProduct + addProductMember + setProductPrimary clear member supervisors
  const productSvc = createProductService({
    stateDir,
    home,
    daemon: fakeDaemon as never,
    stopAgent: async () => ({ ok: true }),
    extractHandover: async () => "## 1. Owner Goals & Active Constraints\nx\n## 2. Open Questions & Pending Confirmations\nx\n## 3. Decisions Taken\nx\n## 4. Active Seat & Verification State\nx\n## 5. Next Action / Resume Cue\nx",
  });
  await productSvc.createProduct({
    slug: "prod-a2",
    name: "Product A2",
    primaryProject: pA.slug,
    members: [{ project: pA.slug }, { project: pB.slug }],
  });
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.supervisor, undefined);
  assert.equal(readProjectRegistration(stateDir, pB.slug)?.supervisor, undefined);

  await productSvc.addProductMember({ product: "prod-a2", project: pC.slug });
  assert.equal(readProjectRegistration(stateDir, pC.slug)?.supervisor, undefined);

  // Simulate stale supervisors injected onto member project.json files; setProductPrimary + listProducts heal them
  writeProjectRegistration(stateDir, pB.slug, { root: pB.root, supervisor: "stale-b" });
  await productSvc.setProductPrimary({ product: "prod-a2", project: pB.slug });
  assert.equal(readProjectRegistration(stateDir, pB.slug)?.supervisor, undefined);

  writeProjectRegistration(stateDir, pA.slug, { root: pA.root, supervisor: "stale-a" });
  await productSvc.listProducts();
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.supervisor, undefined);

  // Leak #1: supervisor-handoff clears member project supervisors
  writeProjectRegistration(stateDir, pB.slug, { root: pB.root, supervisor: "stale-b-handoff" });
  const supHandoff = createSupervisorHandoffRuntime({
    stateDir,
    daemon: () => fakeDaemon as never,
    timeoutMs: 1000,
    onLane: async (_s, job) => job(),
    onProductLane: async (_p, job) => job(),
    evidence: () => ({ digest: "", tasks: "", events: [] }),
    renderMail: () => "",
    markKickoffSent: () => {},
    retire: async (_s, a) => { await fakeDaemon.agents.ref(a.id).archive(); },
    log: () => {},
  });
  await supHandoff.request({ slug: pB.slug, seat: "supervisor", action: "replaceNow" });
  assert.equal(readProjectRegistration(stateDir, pB.slug)?.supervisor, undefined);
  const newProdSup = readProductRegistration(stateDir, "prod-a2")?.supervisor;
  assert.ok(newProdSup && newProdSup !== "sup-a-old");

  // Leak #3: roles.ts injectSessionEnv never trusts stale project.json.supervisor and heals non-history opens
  writeProjectRegistration(stateDir, pC.slug, { root: pC.root, supervisor: "stale-c-role" });
  const staleRes = injectSessionEnv(
    { agentId: "stale-c-role", cwd: pC.root, env: {}, purpose: "interactive" },
    stateDir,
    dir,
  );
  assert.equal(staleRes, undefined, "stale project.json.supervisor must never receive supervisor env");
  assert.equal(readProjectRegistration(stateDir, pC.slug)?.supervisor, undefined, "non-history session open self-heals stale supervisor");

  // FactoryRegistry.factoryForProject (projects.ts) + selfHealAllProductMembers (boot) + surface-rpc ensure/snapshot
  writeProjectRegistration(stateDir, pA.slug, { root: pA.root, supervisor: "stale-a-boot" });
  registry.evict(pA.slug);
  registry.factoryForProject(pA.slug);
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.supervisor, undefined, "factoryForProject self-heals stale supervisor");

  writeProjectRegistration(stateDir, pB.slug, { root: pB.root, supervisor: "stale-b-boot" });
  const bootHealed = selfHealAllProductMembers(stateDir);
  assert.equal(bootHealed.some((e) => e.slug === pB.slug), true);
  assert.equal(readProjectRegistration(stateDir, pB.slug)?.supervisor, undefined);

  const handlers = createSurfaceHandlers({
    factory: registry.root,
    registry,
    stateDir,
    home,
    daemon: fakeDaemon as never,
  });
  writeProjectRegistration(stateDir, pC.slug, { root: pC.root, supervisor: "stale-c-snap" });
  await handlers.snapshot({ projectRoot: pC.root });
  assert.equal(readProjectRegistration(stateDir, pC.slug)?.supervisor, undefined);
});

test("Post-ack deliveredTopologyRevision: holds until completed onLeadTurnEnded (both queued mail & Turn-1 handoff) and resets on rotate/retire/reset", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const repoA = makeRepo(dir, "topo-a").root;
  const repoB = makeRepo(dir, "topo-b").root;

  const registry = createFactoryRegistry({ stateDir });
  t.after(() => registry.stop());
  const { resolveProject } = await import("../plugin/server/projects.ts");
  const pA = resolveProject(repoA);
  const pB = resolveProject(repoB);
  assert.ok(pA.ok && pB.ok);

  writeProjectRegistration(stateDir, pA.slug, { root: pA.root, lead: "lead-topo-1", deliveredTopologyRevision: 1 });
  writeProjectRegistration(stateDir, pB.slug, { root: pB.root });
  writeProductRegistration(stateDir, {
    schemaVersion: 1,
    slug: "topo-prod",
    name: "Topo Prod",
    primaryProject: pA.slug,
    members: [
      { slug: pA.slug, role: "api", dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
      { slug: pB.slug, role: "web", dependsOn: [pA.slug], contractPaths: [], contractPolicy: "read-only" },
    ],
    topologyRevision: 2,
    supervisor: "sup-topo-1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  writeProjectRegistration(stateDir, pA.slug, { root: pA.root, productSlug: "topo-prod", deliveredTopologyRevision: 1 });
  writeProjectRegistration(stateDir, pB.slug, { root: pB.root, productSlug: "topo-prod" });

  const sent: Array<{ id: string; text: string }> = [];
  const agents = [
    { id: "lead-topo-1", provider: "pi/zcode/glm-5.3", title: "Lead", status: "idle" as const, labels: { seat: "lead", project: pA.slug }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-12-01T00:00:00.000Z", cwd: pA.root, lastUserMessageAt: "2026-12-01T00:00:00.000Z" },
    { id: "sup-topo-1", provider: "pi/zcode/glm-5.3", title: "Supervisor", status: "idle" as const, labels: { seat: "supervisor", project: pA.slug, product: "topo-prod" }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: "2026-12-01T00:00:00.000Z", cwd: pA.root, lastUserMessageAt: "2026-12-01T00:00:00.000Z" },
  ];
  const fakeDaemon = {
    agents: {
      list: async () => ({ entries: agents.filter((a) => a.archivedAt === null).map((agent) => ({ agent })) }),
      create: async (input: { config: { provider: string }; labels?: Record<string, string>; cwd?: string; title?: string }) => {
        const id = `lead-created-${agents.length + 1}`;
        agents.push({
          id,
          provider: input.config.provider,
          title: input.title ?? "Lead",
          status: "idle",
          labels: input.labels ?? {},
          archivedAt: null,
          requiresAttention: false,
          attentionReason: null,
          updatedAt: new Date().toISOString(),
          cwd: input.cwd ?? pA.root,
          lastUserMessageAt: null,
        } as never);
        return { id };
      },
      ref: (id: string) => ({
        send: async (text: string) => { sent.push({ id, text }); return { messageId: `m-${sent.length}` }; },
        archive: async () => { const row = agents.find((a) => a.id === id); if (row) row.archivedAt = new Date().toISOString() as never; return { archivedAt: new Date().toISOString() }; },
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: { listAvailable: async () => ({ providers: [{ provider: "pi", available: true }] }), listModels: async () => ({ models: [{ id: "zcode/glm-5.3" }] }) },
  };

  let surface!: ReturnType<typeof createSurfaceHandlers>;
  const leadMail = createLeadMailRuntime({
    factory: registry.root,
    registry,
    stateDir,
    home,
    daemon: fakeDaemon as never,
    ensureLead: (input) => surface.leadEnsure(input),
    retireLead: (input) => surface.leadRotate(input),
  });
  t.after(() => leadMail.stop());
  surface = createSurfaceHandlers({
    factory: registry.root,
    registry,
    stateDir,
    home,
    daemon: fakeDaemon as never,
    onLeadRetired: (i) => leadMail.settleLeadRotation(i.slug),
    onSeatKickoffSent: (i) => leadMail.markKickoffSent(i.agentId),
    isSeatStarted: (a) => leadMail.isSeatStarted(a),
    markPluginArchive: (i) => leadMail.markPluginArchive(i.agentId),
    clearPluginArchive: (i) => leadMail.clearPluginArchive(i.agentId),
    resetProjectMailbox: (s) => leadMail.resetProjectMailbox(s),
    rotateProjectMailbox: (s) => leadMail.rotateProjectMailbox(s),
    rotateProductSupervisorMailbox: (p) => leadMail.rotateProductSupervisorMailbox(p),
  });

  // 1. Dispatch mail -> send fires with topologyDeltaHeader rev=2, but deliveredTopologyRevision stays 1 BEFORE ack!
  await leadMail.enqueueLeadMail(pA.slug, { from: "supervisor", kind: "directive", text: "Check contract" });
  await leadMail.pumpProjectLead(pA.slug);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /\[Product Topology Update rev=2\]/);
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.deliveredTopologyRevision, 1, "must not advance before turn completion/ack");

  // 2. Failed turn -> requeues mail, deliveredTopologyRevision STILL 1
  await leadMail.onLeadTurnEnded({ agentId: "lead-topo-1", outcome: { kind: "failed" }, timeline: [] });
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.deliveredTopologyRevision, 1, "failed turn must not advance deliveredTopologyRevision");

  // 3. Re-pump retries with rev=2 again, then completed turn advances deliveredTopologyRevision to 2!
  await leadMail.pumpProjectLead(pA.slug);
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.text, /\[Product Topology Update rev=2\]/);
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.deliveredTopologyRevision, 1);
  await leadMail.onLeadTurnEnded({ agentId: "lead-topo-1", outcome: { kind: "completed" }, timeline: [] });
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.deliveredTopologyRevision, 2);

  // 4. leadRotate clears deliveredTopologyRevision
  const rotated = await surface.leadRotate({ projectRoot: pA.root });
  assert.equal(rotated.ok, true);
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.deliveredTopologyRevision, undefined);

  // 5. Turn-1 pendingHandoff with NO queued mail (state.queued.length === 0):
  //    deliveredTopologyRevision stays unset on .send(), advances ONLY after completed turn!
  writeProjectRegistration(stateDir, pA.slug, {
    root: pA.root,
    productSlug: "topo-prod",
    lead: "lead-turn1-handoff",
  });
  agents.push({
    id: "lead-turn1-handoff",
    provider: "pi/zcode/glm-5.3",
    title: "Lead",
    status: "idle",
    labels: { seat: "lead", project: pA.slug },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    updatedAt: new Date().toISOString(),
    cwd: pA.root,
    lastUserMessageAt: null,
  } as never);
  writeFileSync(
    join(projectStateDir(stateDir, pA.slug), "lead-handoff.md"),
    "<!-- paseo-factory-handoff lead=lead-topo-1 writtenAt=2026-12-01T00:00:00.000Z -->\n## 1. Current Wave\nKeep going\n## 2. Open Questions\nReady to ship\n",
  );
  await leadMail.pumpProjectLead(pA.slug);
  assert.equal(sent.length, 3);
  assert.equal(sent[2]!.id, "lead-turn1-handoff");
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.deliveredTopologyRevision, undefined, "Turn-1 handoff must not advance before completion");
  await leadMail.onLeadTurnEnded({ agentId: "lead-turn1-handoff", outcome: { kind: "canceled" }, timeline: [] });
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.deliveredTopologyRevision, undefined, "canceled Turn-1 must not advance");
  await leadMail.pumpProjectLead(pA.slug);
  assert.equal(sent.length, 4);
  await leadMail.onLeadTurnEnded({ agentId: "lead-turn1-handoff", outcome: { kind: "completed" }, timeline: [] });
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.deliveredTopologyRevision, 2, "completed Turn-1 advances deliveredTopologyRevision");

  // 6. projectRotate clears deliveredTopologyRevision
  const projRot = await surface.projectRotate({ projectRoot: pA.root });
  assert.equal(projRot.ok, true);
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.deliveredTopologyRevision, undefined);

  // 7. projectReset (keepSeats: true) clears deliveredTopologyRevision
  writeProjectRegistration(stateDir, pA.slug, { root: pA.root, productSlug: "topo-prod", deliveredTopologyRevision: 2 });
  const projReset = await surface.projectReset({ projectRoot: pA.root, keepSeats: true });
  assert.equal(projReset.ok, true);
  assert.equal(readProjectRegistration(stateDir, pA.slug)?.deliveredTopologyRevision, undefined);
});
