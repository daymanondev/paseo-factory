import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CorrelationRegistry } from "../plugin/server/core/correlations.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { readLeadMailbox } from "../plugin/server/core/mailbox.ts";
import { readDispatchDeps } from "../plugin/server/core/product-dispatch-deps.ts";
import { productMailboxPath, readProductRegistration } from "../plugin/server/core/products.ts";
import { ensureProjectRegistered, readProjectRegistration, writeProjectRegistration } from "../plugin/server/core/project.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { createProductService } from "../plugin/server/product-service.ts";
import { createFactoryRegistry } from "../plugin/server/projects.ts";
import { injectRoleOnCreate } from "../plugin/server/roles.ts";
import type { AgentCreateRequest } from "../plugin/server/roles.ts";
import { createSurfaceHandlers } from "../plugin/server/surface-rpc.ts";
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { disposeDir, gitCommitAll, makeTempDir, writeLanes } from "./helpers.ts";

function initRepo(dir: string, name: string): string {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), `# ${name}\n`);
  gitCommitAll(root);
  return realpathSync(root);
}

function makeSnapshot(overrides: Partial<SurfaceAgentSnapshot>): SurfaceAgentSnapshot {
  return {
    id: overrides.id ?? "agent-1",
    provider: overrides.provider ?? "pi/zcode/glm-5.3",
    model: overrides.model ?? "glm-5.3",
    cwd: overrides.cwd ?? "/tmp",
    status: overrides.status ?? "idle",
    archivedAt: overrides.archivedAt ?? null,
    requiresAttention: overrides.requiresAttention ?? false,
    attentionReason: overrides.attentionReason ?? null,
    labels: overrides.labels ?? {},
    updatedAt: overrides.updatedAt ?? "2026-12-15T00:00:00.000Z",
    lastUserMessageAt: overrides.lastUserMessageAt ?? null,
    parentAgentId: overrides.parentAgentId ?? null,
    title: overrides.title ?? "Agent",
    lastError: overrides.lastError ?? null,
    ...(overrides.workspaceId !== undefined ? { workspaceId: overrides.workspaceId } : {}),
  };
}

function writePaseoWorkspacesJson(home: string, entries: Array<{ workspaceId: string; cwd: string; archivedAt?: string | null }>): void {
  const dir = join(home, "projects");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "workspaces.json"),
    JSON.stringify(
      entries.map((entry) => ({
        workspaceId: entry.workspaceId,
        cwd: entry.cwd,
        worktreeRoot: entry.cwd,
        archivedAt: entry.archivedAt ?? null,
      })),
    ),
  );
}

function makeProductWorkspaceHarness(t: TestContext, options?: { writeWorkspacesJson?: boolean }) {
  const dir = makeTempDir("prod-lead-ws-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const home = join(dir, "home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeLanes(stateDir, { supervisor: "pi/zcode/glm-5.3", lead: "pi/zcode/glm-5.3", worker: "pi/zcode/glm-5.3" });

  const primaryRoot = initRepo(dir, "pos-tax-android");
  const memberRoot = initRepo(dir, "pos-tax-ios");
  const regPrimary = ensureProjectRegistered(stateDir, primaryRoot);
  const regMember = ensureProjectRegistered(stateDir, memberRoot);
  assert.ok(regPrimary.ok);
  assert.ok(regMember.ok);

  if (options?.writeWorkspacesJson === true) {
    writePaseoWorkspacesJson(home, [
      { workspaceId: "wks_primary", cwd: primaryRoot },
      { workspaceId: "wks_member", cwd: memberRoot },
    ]);
  }

  const agents: SurfaceAgentSnapshot[] = [
    makeSnapshot({
      id: "sup-prod-1",
      title: "Supervisor",
      cwd: primaryRoot,
      workspaceId: "wks_primary",
      labels: { seat: "supervisor", project: regPrimary.slug, product: "pos-tax" },
    }),
  ];
  const createdInWs: Array<{ workspaceId: string; title: string; labels: Record<string, string>; cwd: string }> = [];
  const openedWorkspaces: string[] = [];
  const archivedWorkspaces: string[] = [];
  const archivedAgents: string[] = [];
  const sent: Array<{ agentId: string; text: string }> = [];
  let seq = 0;

  const wsCwdMap = new Map<string, string>([
    ["wks_primary", primaryRoot],
    ["wks_member", memberRoot],
  ]);

  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async () => ({
        entries: agents.filter((a) => a.archivedAt === null).map((agent) => ({ agent })),
      }),
      create: async (input) => {
        seq += 1;
        const id = `agent-${seq}`;
        agents.push(
          makeSnapshot({
            id,
            provider: input.config.provider,
            cwd: input.cwd,
            title: input.title,
            labels: input.labels,
          }),
        );
        return { id };
      },
      ref: (id) => ({
        send: async (text) => {
          sent.push({ agentId: id, text });
        },
        archive: async () => {
          archivedAgents.push(id);
          const found = agents.find((a) => a.id === id);
          const archivedAt = new Date().toISOString();
          if (found) found.archivedAt = archivedAt;
          return { archivedAt };
        },
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    workspaces: {
      open: async ({ cwd }) => {
        openedWorkspaces.push(cwd);
        const norm = realpathSync(cwd);
        const id = norm === primaryRoot ? "wks_primary" : "wks_member";
        const projectId = norm === primaryRoot ? "prj_primary" : "prj_member";
        return { id, projectId };
      },
      create: async () => ({ id: "wks-unused", projectId: null }),
      archive: async (wsId) => {
        archivedWorkspaces.push(wsId);
        return { archivedAt: new Date().toISOString() };
      },
      ref: (workspaceId) => ({
        agents: {
          create: async (input) => {
            seq += 1;
            const id = `agent-${seq}`;
            const cwd = wsCwdMap.get(workspaceId) ?? primaryRoot;
            createdInWs.push({ workspaceId, title: input.title, labels: input.labels, cwd });
            agents.push(
              makeSnapshot({
                id,
                provider: input.config.provider,
                cwd,
                workspaceId,
                title: input.title,
                labels: input.labels,
              }),
            );
            return { id };
          },
        },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "pi", available: true }] }),
      listModels: async () => ({ models: [{ id: "zcode/glm-5.3", label: "GLM 5.3" }] }),
    },
  };

  const factory = createFactory({ stateDir });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  t.after(() => registry.stop());

  let leadMail!: ReturnType<typeof createLeadMailRuntime>;
  const productService = createProductService({
    stateDir,
    home,
    daemon: () => daemon,
    stopAgent: async () => ({ ok: true }),
    pumpProductSupervisor: (slug) => leadMail.pumpProductSupervisor(slug),
    pumpProjectLead: (slug) => leadMail.pumpProjectLead(slug),
  });

  const handlers = createSurfaceHandlers({
    factory,
    registry,
    stateDir,
    home,
    daemon,
    productService,
    stopAgent: async () => ({ ok: true }),
    pumpSupervisorMailbox: (slug) => leadMail.pumpProjectSupervisor(slug),
    pumpProductSupervisorMailbox: (slug) => leadMail.pumpProductSupervisor(slug),
  });

  leadMail = createLeadMailRuntime({
    factory,
    registry,
    stateDir,
    home,
    daemon,
    ensureLead: (input) => handlers.leadEnsure(input),
    retireLead: (input) => handlers.leadRotate(input),
    productService: productService as never,
  });
  t.after(() => leadMail.stop());

  return {
    dir,
    stateDir,
    home,
    primaryRoot,
    memberRoot,
    regPrimary,
    regMember,
    agents,
    createdInWs,
    openedWorkspaces,
    archivedWorkspaces,
    archivedAgents,
    sent,
    daemon,
    productService,
    handlers,
    leadMail,
  };
}

test("1 & 2. non-Primary Member Project Lead opens in memberRoot workspace while Primary Lead still co-locates in wks_primary", async (t) => {
  const fx = makeProductWorkspaceHarness(t, { writeWorkspacesJson: true });
  writeProjectRegistration(fx.stateDir, fx.regPrimary.slug, {
    root: fx.primaryRoot,
    supervisor: "sup-prod-1",
    workspaceId: "wks_primary",
  });
  await fx.productService.createProduct({
    name: "POS tax",
    slug: "pos-tax",
    primaryProject: fx.regPrimary.slug,
    members: [
      { project: fx.regPrimary.slug, role: "android" },
      { project: fx.regMember.slug, role: "ios" },
    ],
  });

  // 1. Non-Primary member Lead MUST NOT co-locate inside Primary's wks_primary
  const memberLead = await fx.handlers.leadEnsure({ projectRoot: fx.memberRoot });
  assert.ok(memberLead.ok, memberLead.ok ? "" : memberLead.error);
  assert.equal(memberLead.created, true);
  assert.ok(fx.openedWorkspaces.includes(fx.memberRoot), "workspaces.open({ cwd: memberRoot }) was called");
  assert.equal(
    fx.createdInWs.some((c) => c.labels.project === fx.regMember.slug && c.workspaceId === "wks_primary"),
    false,
    "non-Primary member Lead was NOT created inside Primary's wks_primary",
  );
  const memberCreated = fx.createdInWs.find((c) => c.labels.project === fx.regMember.slug);
  assert.equal(memberCreated?.workspaceId, "wks_member");
  assert.equal(readProjectRegistration(fx.stateDir, fx.regMember.slug)?.workspaceId, "wks_member");

  // 2. Primary Project Lead still co-locates inside wks_primary (ADR 0017 §5)
  const openedBeforePrimary = fx.openedWorkspaces.length;
  const primaryLead = await fx.handlers.leadEnsure({ projectRoot: fx.primaryRoot });
  assert.ok(primaryLead.ok, primaryLead.ok ? "" : primaryLead.error);
  assert.equal(primaryLead.created, true);
  const primaryCreated = fx.createdInWs.find((c) => c.labels.project === fx.regPrimary.slug);
  assert.equal(primaryCreated?.workspaceId, "wks_primary");
  assert.equal(fx.openedWorkspaces.slice(openedBeforePrimary).includes(fx.primaryRoot), true); // backfills paseoProjectId only
  assert.equal(readProjectRegistration(fx.stateDir, fx.regPrimary.slug)?.workspaceId, "wks_primary");
});

test("2b. Primary Project Lead co-locates in wks_primary even when sibling member has poisoned wks_primary on disk", async (t) => {
  const fx = makeProductWorkspaceHarness(t, { writeWorkspacesJson: true });
  writeProjectRegistration(fx.stateDir, fx.regPrimary.slug, {
    root: fx.primaryRoot,
    supervisor: "sup-prod-1",
    workspaceId: "wks_primary",
    paseoProjectId: "prj_primary",
  });
  await fx.productService.createProduct({
    name: "POS tax",
    slug: "pos-tax",
    primaryProject: fx.regPrimary.slug,
    members: [
      { project: fx.regPrimary.slug, role: "android" },
      { project: fx.regMember.slug, role: "ios" },
    ],
  });
  // Poison member's registration with wks_primary
  writeProjectRegistration(fx.stateDir, fx.regMember.slug, {
    root: fx.memberRoot,
    workspaceId: "wks_primary",
  });

  const primaryLead = await fx.handlers.leadEnsure({ projectRoot: fx.primaryRoot });
  assert.ok(primaryLead.ok, primaryLead.ok ? "" : primaryLead.error);
  assert.deepEqual(fx.openedWorkspaces, [], "no second workspace opened for Primary");
  assert.equal(fx.createdInWs[0]?.workspaceId, "wks_primary");
});

test("3. Poisoned workspaceId self-heals on leadEnsure (in Product) and supervisorStart (after standalone detachment)", async (t) => {
  const fx = makeProductWorkspaceHarness(t, { writeWorkspacesJson: true });
  writeProjectRegistration(fx.stateDir, fx.regPrimary.slug, {
    root: fx.primaryRoot,
    supervisor: "sup-prod-1",
    workspaceId: "wks_primary",
  });
  await fx.productService.createProduct({
    name: "POS tax",
    slug: "pos-tax",
    primaryProject: fx.regPrimary.slug,
    members: [
      { project: fx.regPrimary.slug, role: "android" },
      { project: fx.regMember.slug, role: "ios" },
    ],
  });
  writeProjectRegistration(fx.stateDir, fx.regMember.slug, {
    root: fx.memberRoot,
    workspaceId: "wks_primary",
  });

  // In Product: leadEnsure ignores poisoned wks_primary, opens wks_member, and heals project.json
  const leadRes = await fx.handlers.leadEnsure({ projectRoot: fx.memberRoot });
  assert.ok(leadRes.ok, leadRes.ok ? "" : leadRes.error);
  assert.equal(fx.createdInWs.find((c) => c.labels.project === fx.regMember.slug)?.workspaceId, "wks_member");
  assert.equal(readProjectRegistration(fx.stateDir, fx.regMember.slug)?.workspaceId, "wks_member");

  // Re-poison after standalone detachment (removeProductMember clears it, so test manual legacy poison too)
  await fx.productService.removeProductMember({ product: "pos-tax", project: fx.regMember.slug });
  writeProjectRegistration(fx.stateDir, fx.regMember.slug, {
    root: fx.memberRoot,
    workspaceId: "wks_primary",
  });

  const supRes = await fx.handlers.supervisorStart({ projectRoot: fx.memberRoot });
  assert.ok(supRes.ok, supRes.ok ? "" : supRes.error);
  const supCreated = fx.createdInWs.find((c) => c.labels.seat === "supervisor" && c.labels.project === fx.regMember.slug);
  assert.equal(supCreated?.workspaceId, "wks_member");
  assert.equal(readProjectRegistration(fx.stateDir, fx.regMember.slug)?.workspaceId, "wks_member");
});

test("4. projectDelete on member with poisoned wks_primary does NOT archive wks_primary", async (t) => {
  const fx = makeProductWorkspaceHarness(t, { writeWorkspacesJson: true });
  writeProjectRegistration(fx.stateDir, fx.regPrimary.slug, {
    root: fx.primaryRoot,
    supervisor: "sup-prod-1",
    workspaceId: "wks_primary",
  });
  writeProjectRegistration(fx.stateDir, fx.regMember.slug, {
    root: fx.memberRoot,
    workspaceId: "wks_primary",
  });

  const delRes = await fx.handlers.projectDelete({ projectRoot: fx.memberRoot });
  assert.ok(delRes.ok, delRes.ok ? "" : delRes.error);
  assert.equal(fx.archivedWorkspaces.includes("wks_primary"), false, "Primary workspace was NOT archived");
});

test("5. removeProductMember clears poisoned workspaceId matching product or primary workspaceId", async (t) => {
  const fx = makeProductWorkspaceHarness(t, { writeWorkspacesJson: false });
  writeProjectRegistration(fx.stateDir, fx.regPrimary.slug, {
    root: fx.primaryRoot,
    supervisor: "sup-prod-1",
    workspaceId: "wks_primary",
  });
  await fx.productService.createProduct({
    name: "POS tax",
    slug: "pos-tax",
    primaryProject: fx.regPrimary.slug,
    members: [
      { project: fx.regPrimary.slug, role: "android" },
      { project: fx.regMember.slug, role: "ios" },
    ],
  });
  writeProjectRegistration(fx.stateDir, fx.regMember.slug, {
    root: fx.memberRoot,
    workspaceId: "wks_primary",
  });

  await fx.productService.removeProductMember({ product: "pos-tax", project: fx.regMember.slug });
  const afterRemove = readProjectRegistration(fx.stateDir, fx.regMember.slug);
  assert.equal(afterRemove?.productSlug, undefined);
  assert.equal(afterRemove?.workspaceId, undefined, "poisoned workspaceId cleared upon removal");
  assert.equal(readProductRegistration(fx.stateDir, "pos-tax")?.members.length, 1);
});

test("6. injectRoleOnCreate for role=lead respects labels.project over mismatched config.cwd", async (t) => {
  const dir = makeTempDir("inject-lead-label-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const home = join(dir, "home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeLanes(stateDir, { lead: "pi/zcode/glm-5.3" });

  const primaryRoot = initRepo(dir, "pos-tax-android");
  const memberRoot = initRepo(dir, "pos-tax-ios");
  const regPrimary = ensureProjectRegistered(stateDir, primaryRoot);
  const regMember = ensureProjectRegistered(stateDir, memberRoot);
  assert.ok(regPrimary.ok);
  assert.ok(regMember.ok);

  const req: AgentCreateRequest & { labels?: Record<string, string> } = {
    config: {
      provider: "pi/zcode/glm-5.3",
      cwd: primaryRoot,
      title: "Lead",
    },
    labels: { seat: "lead", project: regMember.slug },
  };
  const injected = injectRoleOnCreate(req, stateDir, home);
  assert.ok(injected !== undefined);
  assert.equal(injected.config.cwd, memberRoot);
  assert.equal(injected.env?.PASEO_FACTORY_PROJECT, regMember.slug);
  assert.equal(injected.env?.PASEO_FACTORY_PROJECT_ROOT, memberRoot);

  const corId = injected.env?.PASEO_FACTORY_CORRELATION;
  assert.ok(corId);
  const corr = new CorrelationRegistry(stateDir).resolve(corId);
  assert.equal(corr?.projectSlug, regMember.slug);
  assert.equal(corr?.projectRoot, memberRoot);
});

test("7. onUpstreamBlocked omits [WaitFor Blocked] when waitFor has no dependents, and emits only dependent IDs when present", async (t) => {
  const fx = makeProductWorkspaceHarness(t, { writeWorkspacesJson: true });
  writeProjectRegistration(fx.stateDir, fx.regPrimary.slug, {
    root: fx.primaryRoot,
    supervisor: "sup-prod-1",
    workspaceId: "wks_primary",
  });
  await fx.productService.createProduct({
    name: "POS tax",
    slug: "pos-tax",
    primaryProject: fx.regPrimary.slug,
    members: [
      { project: fx.regPrimary.slug, role: "android" },
      { project: fx.regMember.slug, role: "ios" },
    ],
  });

  // Root dispatch with no dependents
  await fx.leadMail.dispatchLead({
    id: "r1",
    kind: "lead_dispatch",
    project: fx.regMember.slug,
    from: "supervisor",
    dispatchId: "dsp_ios_root",
    message: "Init iOS",
    seat: "supervisor",
  });
  const sentBefore = fx.sent.length;
  const blockedIds = await fx.productService.onUpstreamBlocked("pos-tax", fx.regMember.slug, "needs_human", "dsp_ios_root");
  assert.deepEqual(blockedIds, ["dsp_ios_root"]);
  assert.equal(readDispatchDeps(fx.stateDir, "pos-tax").dispatches.dsp_ios_root?.status, "blocked");
  const supWaitForMails1 = fx.sent.slice(sentBefore).filter((m) => m.agentId === "sup-prod-1" && m.text.includes("[WaitFor Blocked]"));
  assert.equal(supWaitForMails1.length, 0, "root dispatch with zero dependents does NOT emit [WaitFor Blocked]");
  assert.equal(
    readLeadMailbox(productMailboxPath(fx.stateDir, "pos-tax")).supervisorQueued.some((m) => m.text.includes("[WaitFor Blocked]")),
    false,
  );

  // Upstream dispatch WITH a waiting dependent dispatch
  await fx.leadMail.dispatchLead({
    id: "r2",
    kind: "lead_dispatch",
    project: fx.regPrimary.slug,
    from: "supervisor",
    dispatchId: "dsp_android_up",
    message: "Update contract",
    seat: "supervisor",
  });
  await fx.leadMail.dispatchLead({
    id: "r3",
    kind: "lead_dispatch",
    project: fx.regMember.slug,
    from: "supervisor",
    dispatchId: "dsp_ios_down",
    waitFor: ["dsp_android_up"],
    message: "Consume contract",
    seat: "supervisor",
  });

  const sentBeforeDep = fx.sent.length;
  const blockedWithDep = await fx.productService.onUpstreamBlocked("pos-tax", fx.regPrimary.slug, "attempt-ceiling", "dsp_android_up");
  assert.deepEqual(blockedWithDep, ["dsp_android_up", "dsp_ios_down"]);
  const waitForMsg =
    fx.sent.slice(sentBeforeDep).find((m) => m.agentId === "sup-prod-1" && m.text.includes("[WaitFor Blocked]"))?.text ??
    readLeadMailbox(productMailboxPath(fx.stateDir, "pos-tax")).supervisorQueued.find((m) => m.text.includes("[WaitFor Blocked]"))?.text;
  assert.ok(waitForMsg, "downstream waiting dispatch DOES trigger [WaitFor Blocked]");
  assert.match(waitForMsg, /dsp_ios_down/);
  assert.doesNotMatch(waitForMsg, /dsp_android_up/);
});
