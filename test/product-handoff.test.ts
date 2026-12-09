import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveLanes, loadLanes } from "../plugin/server/core/lanes.ts";
import { enqueueLeadMail, readLeadMailbox } from "../plugin/server/core/mailbox.ts";
import { ensureProjectRegistered, projectStateDir, readProjectRegistration, writeProjectRegistration } from "../plugin/server/core/project.ts";
import { queueOrReadyProductDispatch, readDispatchDeps } from "../plugin/server/core/product-dispatch-deps.ts";
import { productHandoffPath, productLanesPath, productMailboxPath, readProductRegistration } from "../plugin/server/core/products.ts";
import { classifySetupActionScope, readSetupProposal, type SetupProposalRecord } from "../plugin/server/core/factory-setup.ts";
import { buildProductPanelContext, createProductService } from "../plugin/server/product-service.ts";
import { applySetupProposalSteps, executeFactorySetup, inspectFactoryForProduct } from "../plugin/server/factory-setup-runner.ts";
import { handleProjectDeleteProductCoordination, handleProjectResetProductCoordination } from "../plugin/server/project-reset.ts";
import { createStateHub } from "../plugin/server/state-hub.ts";
import { foldView } from "../plugin/server/view.ts";
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";

function initGitRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function makeTempEnv(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "paseo-product-handoff-"));
  const stateDir = join(base, "state");
  const home = join(base, "home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, stateDir, home };
}

function makeAgent(overrides: Partial<SurfaceAgentSnapshot>): SurfaceAgentSnapshot {
  return {
    id: overrides.id ?? "agent-1",
    provider: overrides.provider ?? "pi",
    model: overrides.model ?? "zcode/glm-5.3",
    cwd: overrides.cwd ?? "/tmp",
    status: overrides.status ?? "idle",
    archivedAt: overrides.archivedAt ?? null,
    requiresAttention: overrides.requiresAttention ?? false,
    attentionReason: overrides.attentionReason ?? null,
    labels: overrides.labels ?? {},
    updatedAt: overrides.updatedAt ?? "2026-01-01T00:00:00.000Z",
    lastUserMessageAt: overrides.lastUserMessageAt ?? "2026-01-01T00:00:00.000Z",
    parentAgentId: overrides.parentAgentId ?? null,
    title: overrides.title ?? "Agent",
    lastError: overrides.lastError ?? null,
  };
}

function makeDaemon(agents: SurfaceAgentSnapshot[], opts?: { onArchive?: (id: string) => void; onSend?: (id: string, text: string) => void }): SurfaceDaemonApi {
  return {
    agents: {
      list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
      create: async () => {
        throw new Error("not expected");
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          opts?.onSend?.(id, text);
        },
        archive: async () => {
          opts?.onArchive?.(id);
          const found = agents.find((a) => a.id === id);
          if (found) found.archivedAt = new Date().toISOString();
          return { archivedAt: new Date().toISOString() };
        },
        timeline: {
          refetch: async () => ({ entries: [{ type: "assistant_message", text: "Recent Supervisor progress" }] }),
        },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "pi", available: true }] }),
      listModels: async () => ({ models: [{ id: "zcode/glm-5.3", label: "GLM 5.3" }] }),
    },
  };
}

test("Extract & Absorb: fail-closed supervisor-busy check makes zero mutations", async (t) => {
  const { base, stateDir, home } = makeTempEnv(t);
  const backendRoot = initGitRepo(join(base, "backend"), { "README.md": "backend\n" });
  const mobileRoot = initGitRepo(join(base, "mobile"), { "README.md": "mobile\n" });
  const backend = ensureProjectRegistered(stateDir, backendRoot);
  const mobile = ensureProjectRegistered(stateDir, mobileRoot);
  assert.equal(backend.ok, true);
  assert.equal(mobile.ok, true);

  writeProjectRegistration(stateDir, backend.slug, { root: backendRoot, supervisor: "sup-backend", lead: "lead-backend", workspaceId: "ws-b" });
  writeProjectRegistration(stateDir, mobile.slug, { root: mobileRoot, supervisor: "sup-mobile", lead: "lead-mobile", workspaceId: "ws-m" });
  enqueueLeadMail(join(projectStateDir(stateDir, mobile.slug), "mailbox.jsonl"), {
    to: "supervisor",
    from: "lead",
    kind: "report",
    text: "pending mobile report",
  });

  const archived: string[] = [];
  const agents = [
    makeAgent({ id: "sup-backend", cwd: backendRoot, status: "idle", labels: { seat: "supervisor", project: backend.slug } }),
    makeAgent({ id: "sup-mobile", cwd: mobileRoot, status: "running", labels: { seat: "supervisor", project: mobile.slug } }),
  ];

  const svc = createProductService({
    stateDir,
    home,
    daemon: makeDaemon(agents, { onArchive: (id) => archived.push(id) }),
    stopAgent: async () => ({ ok: true, output: "" }),
  });

  await assert.rejects(
    () =>
      svc.createProduct({
        name: "My App",
        primaryProject: backend.slug,
        members: [{ project: backend.slug }, { project: mobile.slug }],
      }),
    (err: Error & { code?: string }) => err.code === "supervisor-busy",
  );

  assert.equal(readProductRegistration(stateDir, "my-app"), undefined);
  assert.deepEqual(archived, []);
  assert.equal(readProjectRegistration(stateDir, backend.slug)?.supervisor, "sup-backend");
  assert.equal(readProjectRegistration(stateDir, mobile.slug)?.supervisor, "sup-mobile");
  assert.equal(readProjectRegistration(stateDir, mobile.slug)?.productSlug, undefined);
  assert.equal(readLeadMailbox(join(projectStateDir(stateDir, mobile.slug), "mailbox.jsonl")).supervisorQueued.length, 1);

  // Also fail-closed on permission-blocked Primary Supervisor
  agents[0]!.status = "idle";
  agents[0]!.requiresAttention = true;
  agents[0]!.attentionReason = "permission";
  agents[1]!.status = "idle";

  await assert.rejects(
    () =>
      svc.createProduct({
        name: "My App",
        primaryProject: backend.slug,
        members: [{ project: backend.slug }, { project: mobile.slug }],
      }),
    (err: Error & { code?: string }) => err.code === "supervisor-busy",
  );
  assert.equal(readProductRegistration(stateDir, "my-app"), undefined);
});

test("Extract & Absorb: migrates mail (dedup, acked on member), lanes, handover + Substitute fallback, archives absorbed Supervisors only", async (t) => {
  const { base, stateDir, home } = makeTempEnv(t);
  const backendRoot = initGitRepo(join(base, "backend"), { "openapi.yaml": "openapi: 3.0.0\n" });
  const mobileRoot = initGitRepo(join(base, "mobile"), { "src/api.ts": "export const x = 1;\n" });
  const webRoot = initGitRepo(join(base, "web"), { "src/web.ts": "export const y = 2;\n" });

  const backend = ensureProjectRegistered(stateDir, backendRoot);
  const mobile = ensureProjectRegistered(stateDir, mobileRoot);
  const web = ensureProjectRegistered(stateDir, webRoot);
  assert.equal(backend.ok && mobile.ok && web.ok, true);
  if (!backend.ok || !mobile.ok || !web.ok) return;

  writeProjectRegistration(stateDir, backend.slug, {
    root: backendRoot,
    supervisor: "sup-backend",
    lead: "lead-backend",
    workspaceId: "ws-primary",
    rotationState: "normal",
    releasedSupervisors: [{ agentId: "rel-sup-1", waitingOnLead: "lead-backend", releasedAt: "2026-01-01T00:00:00.000Z" }],
  });
  writeProjectRegistration(stateDir, mobile.slug, {
    root: mobileRoot,
    supervisor: "sup-mobile",
    lead: "lead-mobile",
    workspaceId: "ws-mobile",
    rotationState: "normal",
  });
  writeProjectRegistration(stateDir, web.slug, {
    root: webRoot,
    supervisor: "sup-web-missing", // absent from live daemon -> triggers Substitute handover fallback
    lead: "lead-web",
    workspaceId: "ws-web",
  });

  saveLanes(stateDir, { supervisor: "pi/zcode/glm-5.3", lead: "claude-code/sonnet", worker: "codex/gpt-5" }, backend.slug);
  mkdirSync(projectStateDir(stateDir, web.slug), { recursive: true });
  writeFileSync(
    join(projectStateDir(stateDir, web.slug), "ledger.jsonl"),
    `${JSON.stringify({
      seq: 1,
      ts: "2026-01-01T00:00:00.000Z",
      event: "contract_set",
      task: "web-task-1",
      workspace: webRoot,
      gate: "npm test",
      description: "Build web shell",
      disposition: "engineer",
    })}\n`,
    { flag: "a" },
  );

  // Queue supervisor mail on primary and absorbed members (with an intentional duplicate requestId)
  enqueueLeadMail(join(projectStateDir(stateDir, backend.slug), "mailbox.jsonl"), {
    requestId: "dup-req-1",
    to: "supervisor",
    from: "lead",
    kind: "report",
    text: "primary queued report",
  });
  enqueueLeadMail(join(projectStateDir(stateDir, mobile.slug), "mailbox.jsonl"), {
    requestId: "dup-req-1",
    to: "supervisor",
    from: "lead",
    kind: "report",
    text: "primary queued report",
  });
  enqueueLeadMail(join(projectStateDir(stateDir, mobile.slug), "mailbox.jsonl"), {
    requestId: "mobile-req-2",
    to: "supervisor",
    from: "lead",
    kind: "report",
    text: "mobile ready to absorb",
  });
  enqueueLeadMail(join(projectStateDir(stateDir, web.slug), "mailbox.jsonl"), {
    requestId: "web-req-3",
    to: "supervisor",
    from: "owner",
    kind: "directive",
    text: "web pending directive",
  });

  const stopped: string[] = [];
  const archived: string[] = [];
  const markedArchive: string[] = [];
  const pumpedProducts: string[] = [];

  const agents = [
    makeAgent({ id: "sup-backend", provider: "pi", cwd: backendRoot, status: "idle", labels: { seat: "supervisor", project: backend.slug } }),
    makeAgent({ id: "lead-backend", provider: "claude-code", cwd: backendRoot, status: "idle", labels: { seat: "lead", project: backend.slug } }),
    makeAgent({ id: "sup-mobile", provider: "pi", cwd: mobileRoot, status: "idle", labels: { seat: "supervisor", project: mobile.slug } }),
    makeAgent({ id: "lead-mobile", provider: "claude-code", cwd: mobileRoot, status: "idle", labels: { seat: "lead", project: mobile.slug } }),
    makeAgent({ id: "lead-web", provider: "claude-code", cwd: webRoot, status: "idle", labels: { seat: "lead", project: web.slug } }),
  ];

  const svc = createProductService({
    stateDir,
    home,
    daemon: makeDaemon(agents, { onArchive: (id) => archived.push(id) }),
    stopAgent: async (id) => {
      stopped.push(id);
      return { ok: true, output: "" };
    },
    markPluginArchive: (id) => markedArchive.push(id),
    pumpProductSupervisor: async (productSlug) => {
      pumpedProducts.push(productSlug);
    },
    extractHandover: async (_agent, memberSlug) =>
      memberSlug === mobile.slug
        ? "## 1. Owner Goals & Active Constraints\nMobile absorbed cleanly.\n## 2. Next Action\nSync OpenAPI DTOs."
        : null,
  });

  const created = await svc.createProduct({
    name: "Acme Platform",
    primaryProject: backend.slug,
    members: [
      { project: backend.slug, role: "backend", contractPaths: ["openapi.yaml"] },
      { project: mobile.slug, role: "mobile", dependsOn: [backend.slug], contractPaths: ["src/**"] },
    ],
  });

  assert.equal(created.product.slug, "acme-platform");
  assert.equal(created.product.primaryProject, backend.slug);
  assert.equal(created.product.topologyRevision, 1);
  assert.equal(Boolean(created.supervisorNeedsHandoff), false); // primary Supervisor is `pi` (dynamic tools)

  // Only absorbed non-primary Supervisor stopped & archived; Primary Supervisor + Leads untouched!
  assert.deepEqual(markedArchive, ["sup-mobile"]);
  assert.deepEqual(stopped, ["sup-mobile"]);
  assert.deepEqual(archived, ["sup-mobile"]);
  assert.equal(agents.find((a) => a.id === "sup-backend")?.archivedAt, null);
  assert.equal(agents.find((a) => a.id === "lead-backend")?.archivedAt, null);
  assert.equal(agents.find((a) => a.id === "lead-mobile")?.archivedAt, null);

  // product.json holds supervisor, workspaceId, releasedSupervisors; member project.json cleared supervisor & kept lead/rotationState
  const reg = readProductRegistration(stateDir, "acme-platform");
  assert.ok(reg);
  assert.equal(reg.supervisor, "sup-backend");
  assert.equal(reg.workspaceId, "ws-primary");
  assert.equal(reg.releasedSupervisors?.some((r) => r.agentId === "rel-sup-1"), true);
  assert.equal(readProjectRegistration(stateDir, backend.slug)?.supervisor, undefined);
  assert.equal(readProjectRegistration(stateDir, backend.slug)?.lead, "lead-backend");
  assert.equal(readProjectRegistration(stateDir, backend.slug)?.workspaceId, "ws-primary");
  assert.equal(readProjectRegistration(stateDir, mobile.slug)?.supervisor, undefined);
  assert.equal(readProjectRegistration(stateDir, mobile.slug)?.lead, "lead-mobile");

  // Lanes migrated to <productDir>/lanes.json
  assert.equal(existsSync(productLanesPath(stateDir, "acme-platform")), true);
  const loadedProductLanes = loadLanes(stateDir, backend.slug);
  assert.equal(loadedProductLanes.ok, true);
  if (loadedProductLanes.ok) {
    assert.equal(loadedProductLanes.lanes.supervisor, "pi/zcode/glm-5.3");
  }

  // Mailbox migrated cleanly with dedup (`dup-req-1` once), `fromProject`, plus `[Product Updated]`, AND acked on member mailboxes
  const pMail = readLeadMailbox(productMailboxPath(stateDir, "acme-platform"));
  assert.equal(pMail.supervisorQueued.filter((m) => m.requestId === "dup-req-1").length, 1);
  assert.equal(pMail.supervisorQueued.some((m) => m.requestId === "mobile-req-2" && m.fromProject === mobile.slug), true);
  assert.equal(pMail.supervisorQueued.some((m) => m.text.includes("[Product Updated]")), true);
  assert.equal(readLeadMailbox(join(projectStateDir(stateDir, backend.slug), "mailbox.jsonl")).supervisorQueued.length, 0);
  assert.equal(readLeadMailbox(join(projectStateDir(stateDir, mobile.slug), "mailbox.jsonl")).supervisorQueued.length, 0);
  assert.ok(pumpedProducts.includes("acme-platform"));

  // Absorbing 3rd member whose Supervisor is missing falls back to <=4096B Substitute handover from Ledger + pending mail
  const added = await svc.addProductMember({
    product: "acme-platform",
    project: web.slug,
    role: "web",
    dependsOn: [backend.slug],
    contractPaths: ["src/**"],
  });
  assert.equal(added.product.topologyRevision, 2);
  const handoffText = readFileSync(productHandoffPath(stateDir, "acme-platform"), "utf8");
  assert.ok(Buffer.byteLength(handoffText, "utf8") <= 4096);
  assert.ok(handoffText.includes("Mobile absorbed cleanly") || handoffText.includes("Plugin-built handover"));
  const pMailAfter = readLeadMailbox(productMailboxPath(stateDir, "acme-platform"));
  assert.equal(pMailAfter.supervisorQueued.some((m) => m.requestId === "web-req-3" && m.fromProject === web.slug), true);
});

test("Lifecycle: claude-code Product Supervisor triggers quiet-point handoff; remove/delete/reset coordination", async (t) => {
  const { base, stateDir, home } = makeTempEnv(t);
  const aRoot = initGitRepo(join(base, "repo-a"), { "a.ts": "1\n" });
  const bRoot = initGitRepo(join(base, "repo-b"), { "b.ts": "2\n" });
  const a = ensureProjectRegistered(stateDir, aRoot);
  const b = ensureProjectRegistered(stateDir, bRoot);
  assert.equal(a.ok && b.ok, true);
  if (!a.ok || !b.ok) return;

  writeProjectRegistration(stateDir, a.slug, { root: aRoot, supervisor: "sup-claude", lead: "lead-claude" });
  const handoffCalls: unknown[] = [];
  const svc = createProductService({
    stateDir,
    home,
    daemon: makeDaemon([
      makeAgent({ id: "sup-claude", provider: "claude-code", cwd: aRoot, status: "idle", labels: { seat: "supervisor", project: a.slug } }),
      makeAgent({ id: "lead-claude", provider: "claude-code", cwd: aRoot, status: "idle", labels: { seat: "lead", project: a.slug } }),
    ]),
    handoff: async (req) => {
      handoffCalls.push(req);
      return { ok: true, progress: null };
    },
  });

  const created = await svc.createProduct({
    name: "Claude Suite",
    primaryProject: a.slug,
    members: [{ project: a.slug }, { project: b.slug }],
  });
  assert.equal(created.supervisorNeedsHandoff, true);
  assert.equal(handoffCalls.length, 1); // started non-dynamic Lead gets quiet-point handoff; started Supervisor sets supervisorNeedsHandoff=true

  // Queue a dependent waitFor dispatch from a -> b, then simulate Project reset on a
  queueOrReadyProductDispatch(stateDir, "claude-suite", {
    dispatchId: "disp-a",
    targetProject: a.slug,
    message: "build a",
    now: "2026-01-01T00:00:00.000Z",
  });
  queueOrReadyProductDispatch(stateDir, "claude-suite", {
    dispatchId: "disp-b",
    targetProject: b.slug,
    message: "use a",
    waitFor: ["disp-a"],
    now: "2026-01-01T00:00:01.000Z",
  });

  const resetRes = await handleProjectResetProductCoordination({ stateDir, productService: svc }, a.slug);
  assert.equal(resetRes.inProduct, true);
  assert.equal(resetRes.supervisorPreserved, true);
  assert.ok(resetRes.canceledIds.includes("disp-b"));
  assert.equal(readProjectRegistration(stateDir, a.slug)?.productSlug, "claude-suite");
  assert.equal(readDispatchDeps(stateDir, "claude-suite").dispatches["disp-b"]?.status, "canceled");

  // Delete Primary member `a` -> auto-promotes `b`, Product remains alive; then delete `b` -> dissolves Product
  const delA = await handleProjectDeleteProductCoordination({ stateDir, productService: svc }, a.slug);
  assert.deepEqual(delA, { inProduct: true, productSlug: "claude-suite", dissolved: false, promotedPrimary: b.slug });
  assert.equal(readProductRegistration(stateDir, "claude-suite")?.primaryProject, b.slug);

  const delB = await handleProjectDeleteProductCoordination({ stateDir, productService: svc }, b.slug);
  assert.deepEqual(delB, { inProduct: true, productSlug: "claude-suite", dissolved: true });
  assert.equal(readProductRegistration(stateDir, "claude-suite"), undefined);
});

test("Setup runner (set_product_member_contract + inspectFactoryForProduct), StateHub products/, and Panel/View", async (t) => {
  const { base, stateDir, home } = makeTempEnv(t);
  const aRoot = initGitRepo(join(base, "repo-a"), { "openapi.yaml": "v1\n" });
  const bRoot = initGitRepo(join(base, "repo-b"), { "src/app.ts": "export {};\n" });
  const otherRoot = initGitRepo(join(base, "repo-other"), { "README.md": "other\n" });
  const a = ensureProjectRegistered(stateDir, aRoot);
  const b = ensureProjectRegistered(stateDir, bRoot);
  const other = ensureProjectRegistered(stateDir, otherRoot);
  assert.equal(a.ok && b.ok && other.ok, true);
  if (!a.ok || !b.ok || !other.ok) return;

  const svc = createProductService({ stateDir, home, daemon: makeDaemon([]) });
  await svc.createProduct({
    name: "Setup Product",
    primaryProject: a.slug,
    members: [{ project: a.slug, dependsOn: [] }, { project: b.slug }],
  });

  // Cycle refusal in executeFactorySetup for set_product_member_contract (including multi-step cycle)
  const cycleRes = await executeFactorySetup(
    { stateDir, home, productService: svc },
    { slug: b.slug, root: bRoot },
    {
      actions: [
        {
          kind: "set_product_member_contract",
          project: a.slug,
          dependsOn: [b.slug],
        },
        {
          kind: "set_product_member_contract",
          project: b.slug,
          dependsOn: [a.slug],
        },
      ],
      reason: "Attempt cycle",
    },
  );
  const selfCycleRes = await executeFactorySetup(
    { stateDir, home, productService: svc },
    { slug: a.slug, root: aRoot },
    {
      actions: [{ kind: "set_product_member_contract", project: a.slug, dependsOn: [a.slug] }],
      reason: "Attempt self cycle",
    },
  );
  assert.equal(cycleRes.ok, false);
  assert.equal(selfCycleRes.ok, false);

  // Valid set_product_member_contract -> Tier 2 SetupProposal (product-scoped), apply -> bumps topologyRevision
  const proposal = await executeFactorySetup(
    { stateDir, home, productService: svc },
    { slug: b.slug, root: bRoot },
    {
      actions: [
        {
          kind: "set_product_member_contract",
          project: a.slug,
          role: "api",
          contractPaths: ["openapi.yaml"],
        },
      ],
      reason: "Declare backend API contract",
    },
  );
  assert.equal(proposal.ok, true);
  if (!proposal.ok || proposal.tier !== 2) throw new Error("expected tier 2 proposal");
  const persistedProposal = readSetupProposal(stateDir, b.slug);
  assert.ok(persistedProposal);
  assert.equal(classifySetupActionScope(persistedProposal.actions[0]!), "product-scoped");
  const applied = await applySetupProposalSteps(
    { stateDir, home, productService: svc },
    { slug: b.slug, root: bRoot },
    persistedProposal,
  );
  assert.equal(applied.ok, true);
  assert.equal(readProductRegistration(stateDir, "setup-product")?.topologyRevision, 2);

  // Also test inspectFactoryForProduct across whole product
  const inspected = await inspectFactoryForProduct({ stateDir, home }, "setup-product");
  assert.ok(inspected);
  assert.equal(inspected.members.length, 2);

  // StateHub product dir event delivers to both member subscribers and global subscriber, NOT unrelated subscriber
  const hub = createStateHub({ stateDir, coalesceMs: 5 });
  t.after(() => hub.stop());
  const ac = new AbortController();
  t.after(() => ac.abort());

  const seenA: string[][] = [];
  const seenB: string[][] = [];
  const seenOther: string[][] = [];
  const seenGlobal: string[][] = [];
  hub.subscribe({ projectRoot: aRoot }, { signal: ac.signal, push: async (e) => { seenA.push(e.reasons); } });
  hub.subscribe({ projectRoot: bRoot }, { signal: ac.signal, push: async (e) => { seenB.push(e.reasons); } });
  hub.subscribe({ projectRoot: otherRoot }, { signal: ac.signal, push: async (e) => { seenOther.push(e.reasons); } });
  hub.subscribe({}, { signal: ac.signal, push: async (e) => { seenGlobal.push(e.reasons); } });

  hub.emit("product.contract.updated", { projectRoot: join(stateDir, "products", "setup-product", "product.json") });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(seenA.length, 1);
  assert.equal(seenB.length, 1);
  assert.equal(seenGlobal.length, 1);
  assert.equal(seenOther.length, 0);

  // Panel + View project panel.product, sharedByProduct: true on supervisor lane, and product-scoped proposal step
  const productReg = readProductRegistration(stateDir, "setup-product");
  assert.ok(productReg);
  const productSummary = await svc.getProductSummary("setup-product");
  assert.ok(productSummary);
  const setupProposalRecord: SetupProposalRecord = persistedProposal;
  const panelContext = buildProductPanelContext(stateDir, b.slug);

  const view = foldView({
    stateDir,
    generatedAt: "2026-01-01T00:00:00.000Z",
    lanes: {
      supervisor: "pi/zcode/glm-5.3",
      lead: "claude-code/sonnet",
      worker: "codex/gpt-5",
      watch: "pi/zcode/glm-5.3",
      freshEyes: "pi/zcode/glm-5.3",
    },
    events: [],
    daemon: {
      agents: [],
      providers: [{ provider: "pi", available: true, models: [{ id: "zcode/glm-5.3", label: "GLM 5.3" }] }],
      supervisor: null,
      lead: null,
      daemonError: null,
    },
    companions: { plugins: null, updates: null },
    project: { slug: b.slug, root: bRoot },
    vault: {
      configured: false,
      repo: null,
      branch: "main",
      nodeId: "node-1",
      hasPassphrase: false,
      cloneExists: false,
      lastHydratedAt: null,
      lastHydrateMode: null,
      lastPushedAt: null,
      sharedSecrets: { ascKey: false, ascCredentials: false, gplayServiceAccount: false, eyeConfig: false },
      hydratedApps: [],
      ghInstalled: false,
      ghAuthenticated: false,
      ghUser: null,
      suggestedRepo: null,
      error: null,
    },
    panel: {
      project: { slug: b.slug, root: bRoot },
      registered: true,
      folder: bRoot,
      git: { gitRepo: true, hasCommits: true },
      missingPrerequisites: [],
      openDesign: null,
      rotationState: "normal",
      handoffRequestedAt: null,
      heldSupervisorMailCount: 0,
      supervisorCandidates: [],
      setupProposal: setupProposalRecord,
      product: panelContext,
      now: Date.now(),
    },
    products: [productSummary],
    activeProduct: productSummary,
  });

  assert.equal(view.panel.product?.slug, "setup-product");
  assert.equal(view.panel.seats?.supervisor.lane.sharedByProduct, true);
  assert.equal(view.panel.seats?.lead.lane.sharedByProduct, undefined);
  assert.equal(view.products?.length, 1);
  assert.equal(view.activeProduct?.slug, "setup-product");
  const proposalItem = view.panel.needsYou.find((i) => i.kind === "setup-proposal");
  assert.equal(proposalItem?.setupProposal?.actions[0]?.scope, "product-scoped");
});
