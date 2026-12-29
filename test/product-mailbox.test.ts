import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLeadMailbox } from "../plugin/server/core/mailbox.ts";
import { ensureProjectRegistered, projectStateDir, readProjectRegistration, writeProjectRegistration } from "../plugin/server/core/project.ts";
import { readDispatchDeps } from "../plugin/server/core/product-dispatch-deps.ts";
import { productHandoffPath, productHandoffProgressPath, productMailboxPath, readProductRegistration } from "../plugin/server/core/products.ts";
import { setProjectStoreReleaseSettings } from "../plugin/server/core/project-settings.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { createProductService } from "../plugin/server/product-service.ts";
import { factoryRegistryFor } from "../plugin/server/projects.ts";
import { factoryEnvFor, injectRoleOnCreate, injectSessionEnv, resolveEffectiveSupervisorStoreReleaseCapability } from "../plugin/server/roles.ts";
import type { SpoolLeadDispatchRequest, SpoolSupervisorDispatchRequest, SpoolSupervisorReportRequest } from "../plugin/server/spool.ts";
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
  const base = mkdtempSync(join(tmpdir(), "paseo-product-mailbox-"));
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
    provider: overrides.provider ?? "claude-code",
    model: overrides.model ?? "sonnet",
    cwd: overrides.cwd ?? "/tmp",
    status: overrides.status ?? "idle",
    archivedAt: overrides.archivedAt ?? null,
    requiresAttention: overrides.requiresAttention ?? false,
    attentionReason: overrides.attentionReason ?? null,
    labels: overrides.labels ?? {},
    updatedAt: overrides.updatedAt ?? "2026-01-01T00:00:00.000Z",
    lastUserMessageAt: overrides.lastUserMessageAt ?? null,
    parentAgentId: overrides.parentAgentId ?? null,
    title: overrides.title ?? "Agent",
    lastError: overrides.lastError ?? null,
  };
}

function makeMailboxDaemon(
  agents: SurfaceAgentSnapshot[],
  sent: Array<{ agentId: string; prompt: string }>,
  opts?: { extractionReply?: string },
): SurfaceDaemonApi {
  let seq = 1;
  return {
    agents: {
      list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
      create: async (req) => {
        const created = makeAgent({
          id: `sup-successor-${seq++}`,
          provider: req.config.provider ?? "pi",
          model: "zcode/glm-5.3",
          cwd: "/tmp",
          labels: req.labels ?? {},
          status: "idle",
        });
        agents.push(created);
        return created as unknown as { id: string };
      },
      ref: (id: string) => ({
        send: async (prompt: string) => {
          sent.push({ agentId: id, prompt });
          const target = agents.find((a) => a.id === id);
          if (target) target.lastUserMessageAt = new Date().toISOString();
        },
        archive: async () => {
          const found = agents.find((a) => a.id === id);
          if (found) found.archivedAt = new Date().toISOString();
          return { archivedAt: new Date().toISOString() };
        },
        timeline: {
          refetch: async () => ({
            entries: [
              {
                type: "assistant_message",
                text:
                  opts?.extractionReply ??
                  "## 1. Owner Goals & Active Constraints\nShip v1\n## 2. Open Questions & Pending Confirmations\nNone\n## 3. Decisions Taken\nREST\n## 4. Active Seat & Verification State\nReady\n## 5. Next Action / Resume Cue\nContinue",
              },
            ],
          }),
        },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "pi", available: true }, { provider: "claude-code", available: true }] }),
      listModels: async () => ({ models: [{ id: "zcode/glm-5.3", label: "GLM 5.3" }, { id: "sonnet", label: "Sonnet" }] }),
    },
  };
}

test("Product Supervisor mailbox routing, daemon-restart recovery, and Project-only Lead rotation", async (t) => {
  const { base, stateDir, home } = makeTempEnv(t);
  const backendRoot = initGitRepo(join(base, "backend"), { "openapi.yaml": "openapi: 3.0.0\n" });
  const mobileRoot = initGitRepo(join(base, "mobile"), { "src/client.ts": "export const c = 1;\n" });
  const backend = ensureProjectRegistered(stateDir, backendRoot);
  const mobile = ensureProjectRegistered(stateDir, mobileRoot);
  assert.equal(backend.ok && mobile.ok, true);
  if (!backend.ok || !mobile.ok) return;

  writeProjectRegistration(stateDir, backend.slug, { root: backendRoot, supervisor: "sup-prod", lead: "lead-backend" });
  writeProjectRegistration(stateDir, mobile.slug, { root: mobileRoot, lead: "lead-mobile" });

  const agents = [
    makeAgent({
      id: "sup-prod",
      provider: "pi",
      cwd: backendRoot,
      status: "idle",
      labels: { seat: "supervisor", project: backend.slug, product: "acme" },
    }),
    makeAgent({
      id: "lead-backend",
      provider: "claude-code",
      cwd: backendRoot,
      status: "idle",
      labels: { seat: "lead", project: backend.slug },
    }),
    makeAgent({
      id: "lead-mobile",
      provider: "claude-code",
      cwd: mobileRoot,
      status: "idle",
      labels: { seat: "lead", project: mobile.slug },
    }),
  ];
  const sent: Array<{ agentId: string; prompt: string }> = [];
  const daemon = makeMailboxDaemon(agents, sent);
  const registry = factoryRegistryFor(stateDir);
  const rootFactory = registry.factoryForProject(backend.slug);

  let runtimeRef: ReturnType<typeof createLeadMailRuntime> | undefined;
  const svc = createProductService({
    stateDir,
    home,
    daemon,
    pumpProductSupervisor: async (slug) => runtimeRef?.pumpProductSupervisor(slug),
    pumpProjectLead: async (slug) => runtimeRef?.pumpProjectLead(slug),
  });
  await svc.createProduct({
    slug: "acme",
    name: "Acme",
    primaryProject: backend.slug,
    members: [{ project: backend.slug, contractPaths: ["openapi.yaml"] }, { project: mobile.slug, dependsOn: [backend.slug], contractPaths: ["src/**"] }],
  });

  runtimeRef = createLeadMailRuntime({
    factory: rootFactory,
    stateDir,
    home,
    registry,
    daemon,
    productService: svc,
    stopAgent: async () => ({ ok: true, output: "" }),
    ensureLead: async ({ projectRoot }) => {
      const targetSlug = projectRoot === backendRoot ? backend.slug : mobile.slug;
      const id = targetSlug === backend.slug ? "lead-backend" : "lead-mobile";
      return { ok: true, agentId: id, created: false, projectRoot, slug: targetSlug };
    },
    retireLead: async () => ({ ok: true, agentId: "lead-backend" }),
  });
  t.after(() => runtimeRef.stop());

  // Dispatch targeting non-primary member routes to <productDir>/supervisor-mailbox.jsonl and delivers to sup-prod
  const supDispatch = await runtimeRef.dispatchSupervisor({
    id: "req-owner-1",
    kind: "supervisor_dispatch",
    project: mobile.slug,
    message: "Coordinate mobile + backend",
  });
  assert.equal(supDispatch.ok, true);
  if (supDispatch.ok) assert.equal(supDispatch.supervisorAgentId, "sup-prod");
  assert.ok(sent.some((s) => s.agentId === "sup-prod" && s.prompt.includes("Coordinate mobile + backend")));
  assert.ok(sent.some((s) => s.agentId === "sup-prod" && s.prompt.includes("Product Topology")));

  // Startup recovery requeues un-acked in-flight mail from <productDir>/supervisor-mailbox.jsonl
  const pMailBeforeRecovery = readLeadMailbox(productMailboxPath(stateDir, "acme"));
  assert.ok(pMailBeforeRecovery.supervisorInFlight !== null);
  runtimeRef.startupRecovery();
  const pMailAfterRecovery = readLeadMailbox(productMailboxPath(stateDir, "acme"));
  assert.equal(pMailAfterRecovery.supervisorInFlight, null);
  assert.ok(pMailAfterRecovery.supervisorQueued.length >= 1);

  // Settle Supervisor turn
  await runtimeRef.pumpAll();
  await runtimeRef.onLeadTurnEnded({ agentId: "sup-prod", outcome: { kind: "completed" }, timeline: [] });
  assert.equal(readLeadMailbox(productMailboxPath(stateDir, "acme")).supervisorInFlight, null);
  assert.equal(readLeadMailbox(productMailboxPath(stateDir, "acme")).supervisorQueued.length, 0);

  // Project-level rotateProjectMailbox(mobile.slug) must NOT clear or delete Product Supervisor state
  await runtimeRef.handoff({
    slug: "acme",
    seat: "supervisor",
    action: "replaceNow",
    reason: "owner",
  });
  assert.equal(existsSync(productHandoffPath(stateDir, "acme")), true);
  runtimeRef.rotateProjectMailbox(mobile.slug);
  assert.equal(existsSync(productHandoffPath(stateDir, "acme")), true);
  assert.notEqual(readProductRegistration(stateDir, "acme")?.supervisor, undefined);

  // Explicit rotateProductSupervisorMailbox clears Product Supervisor handoff & mailbox
  runtimeRef.rotateProductSupervisorMailbox("acme");
  assert.equal(existsSync(productHandoffPath(stateDir, "acme")), false);
  assert.equal(existsSync(productHandoffProgressPath(stateDir, "acme")), false);
});

test("Cross-repo waitFor queue, Contract Handoff Digest release, fail-closed block/cancel, and lazy topologyRevision delta", async (t) => {
  const { base, stateDir, home } = makeTempEnv(t);
  const backendRoot = initGitRepo(join(base, "backend"), { "openapi.yaml": "openapi: 3.0.0\n", "README.md": "b\n" });
  const mobileRoot = initGitRepo(join(base, "mobile"), { "src/api.ts": "export const v = 1;\n" });
  const backend = ensureProjectRegistered(stateDir, backendRoot);
  const mobile = ensureProjectRegistered(stateDir, mobileRoot);
  assert.equal(backend.ok && mobile.ok, true);
  if (!backend.ok || !mobile.ok) return;

  writeProjectRegistration(stateDir, backend.slug, { root: backendRoot, supervisor: "sup-prod", lead: "lead-backend" });
  writeProjectRegistration(stateDir, mobile.slug, { root: mobileRoot, lead: "lead-mobile" });

  const agents = [
    makeAgent({ id: "sup-prod", provider: "pi", cwd: backendRoot, status: "idle", labels: { seat: "supervisor", project: backend.slug, product: "acme" } }),
    makeAgent({ id: "lead-backend", provider: "claude-code", cwd: backendRoot, status: "idle", labels: { seat: "lead", project: backend.slug } }),
    makeAgent({ id: "lead-mobile", provider: "claude-code", cwd: mobileRoot, status: "idle", labels: { seat: "lead", project: mobile.slug } }),
  ];
  const sent: Array<{ agentId: string; prompt: string }> = [];
  const daemon = makeMailboxDaemon(agents, sent);
  const registry = factoryRegistryFor(stateDir);
  const rootFactory = registry.factoryForProject(backend.slug);

  let runtimeRef: ReturnType<typeof createLeadMailRuntime> | undefined;
  const svc = createProductService({
    stateDir,
    home,
    daemon,
    pumpProductSupervisor: async (slug) => runtimeRef?.pumpProductSupervisor(slug),
    pumpProjectLead: async (slug) => runtimeRef?.pumpProjectLead(slug),
  });
  await svc.createProduct({
    slug: "acme",
    name: "Acme",
    primaryProject: backend.slug,
    members: [
      { project: backend.slug, role: "backend", contractPaths: ["openapi.yaml"] },
      { project: mobile.slug, role: "mobile", dependsOn: [backend.slug], contractPaths: ["src/**"] },
    ],
  });

  runtimeRef = createLeadMailRuntime({
    factory: rootFactory,
    stateDir,
    home,
    registry,
    daemon,
    productService: svc,
    stopAgent: async () => ({ ok: true, output: "" }),
    ensureLead: async ({ projectRoot }) => {
      const targetSlug = projectRoot === backendRoot ? backend.slug : mobile.slug;
      const id = targetSlug === backend.slug ? "lead-backend" : "lead-mobile";
      return { ok: true, agentId: id, created: false, projectRoot, slug: targetSlug };
    },
    retireLead: async () => ({ ok: true, agentId: "lead-backend" }),
  });
  t.after(() => runtimeRef.stop());

  // 1. Upstream dispatch executes immediately and stamps deliveredTopologyRevision = 1 on Turn 1
  const upstreamReply = await runtimeRef.dispatchSupervisor({
    id: "sp-up-1",
    kind: "supervisor_dispatch",
    seat: "supervisor",
    project: backend.slug,
    message: "@code schema Add GET /v2/users to openapi.yaml\n@review consumer Verify the consumer contract",
    dispatchId: "disp-api-1",
  } as SpoolSupervisorDispatchRequest);
  assert.equal(upstreamReply.ok, true);
  assert.equal(readProjectRegistration(stateDir, backend.slug)?.deliveredTopologyRevision ?? null, null);

  // Settle Turn 1 for backend Lead -> deliveredTopologyRevision advances post-ack, then Turn 2 with unchanged topology -> 0 bytes of topology delta
  await runtimeRef.onLeadTurnEnded({ agentId: "lead-backend", outcome: { kind: "completed" }, timeline: [] });
  assert.equal(readProjectRegistration(stateDir, backend.slug)?.deliveredTopologyRevision, 1);
  const sentBeforeTurn2 = sent.length;
  await runtimeRef.dispatchLead({
    id: "lead-up-2",
    kind: "lead_dispatch",
    project: backend.slug,
    from: "supervisor",
    message: "Also check pagination",
  } as SpoolLeadDispatchRequest);
  const turn2Prompts = sent.slice(sentBeforeTurn2).filter((s) => s.agentId === "lead-backend");
  assert.equal(turn2Prompts.length, 1);
  assert.equal(turn2Prompts[0]!.prompt.includes("[Product Topology Update"), false);
  await runtimeRef.onLeadTurnEnded({ agentId: "lead-backend", outcome: { kind: "completed" }, timeline: [] });

  // Bump topologyRevision to 2 via setProductMemberContract -> next backend Lead delivery gets [Product Topology Update rev=2] once
  await svc.setProductMemberContract({ product: "acme", project: backend.slug, contractPaths: ["openapi.yaml", "docs/api/**"] });
  assert.equal(readProductRegistration(stateDir, "acme")?.topologyRevision, 2);
  const sentBeforeTurn3 = sent.length;
  await runtimeRef.dispatchLead({
    id: "lead-up-3",
    kind: "lead_dispatch",
    project: backend.slug,
    from: "supervisor",
    message: "Proceed after contract update",
  } as SpoolLeadDispatchRequest);
  const turn3Prompts = sent.slice(sentBeforeTurn3).filter((s) => s.agentId === "lead-backend");
  assert.equal(turn3Prompts.length, 1);
  assert.equal(turn3Prompts[0]!.prompt.includes("[Product Topology Update rev=2]"), true);
  assert.equal(readProjectRegistration(stateDir, backend.slug)?.deliveredTopologyRevision, 1);
  await runtimeRef.onLeadTurnEnded({ agentId: "lead-backend", outcome: { kind: "completed" }, timeline: [] });
  assert.equal(readProjectRegistration(stateDir, backend.slug)?.deliveredTopologyRevision, 2);

  // 2. Dependent dispatch holds waiting (NOT sent to mobile Lead yet)
  const downstreamReply = await runtimeRef.dispatchSupervisor({
    id: "sp-down-1",
    kind: "supervisor_dispatch",
    seat: "supervisor",
    project: mobile.slug,
    message: "Regenerate mobile client against GET /v2/users",
    dispatchId: "disp-mob-1",
    waitFor: ["disp-api-1"],
  } as SpoolSupervisorDispatchRequest);
  assert.equal(downstreamReply.ok, true);
  assert.equal(sent.some((s) => s.agentId === "lead-mobile"), false);
  assert.equal(readDispatchDeps(stateDir, "acme").dispatches["disp-mob-1"]?.status, "waiting");

  for (const outcome of [undefined,"progress","complete"] as const) {
    const result = await runtimeRef.reportSupervisor({
      id: "interim-"+outcome, kind:"supervisor_report", project:backend.slug, seat:"lead",
      submitter:"lead-backend", message:"Unverified", dispatchId:"disp-api-1", outcome,
    } as SpoolSupervisorReportRequest);
    assert.equal(result.ok, outcome!=="complete");
    assert.equal(readDispatchDeps(stateDir,"acme").dispatches["disp-api-1"]?.status,"dispatched");
    assert.equal(readDispatchDeps(stateDir,"acme").dispatches["disp-mob-1"]?.status,"waiting");
  }
  // 3. Clean completion report from Backend Lead settles disp-api-1, delivers Contract Handoff Digest to Mobile Lead
  writeFileSync(join(backendRoot, "openapi.yaml"), "openapi: 3.1.0\n");
  execFileSync("git", ["add", "."], { cwd: backendRoot });
  execFileSync("git", ["commit", "-q", "-m", "v2"], { cwd: backendRoot });

  const sha=execFileSync("git",["rev-parse","HEAD"],{cwd:backendRoot,encoding:"utf8"}).trim();
  const task="api-schema";
  rootFactory.setContract({task,workspace:backendRoot,gate:"true",gateTier:"checkpoint"});
  const contractSeq=rootFactory.contractFor(task)!.seq;
  rootFactory.ledger.append({event:"claim_reported",task,attempt:1,sha,handoff:{outcome:"complete",scope:"schema",verification:"Validated OpenAPI",unknowns:"none"}});
  rootFactory.ledger.append({event:"gate_finished",task,attempt:1,exit:0,verdict:"green",note:"ok",sha});
  rootFactory.ledger.append({event:"report_written",task,attempt:1,path:"report.md"});
  await rootFactory.accept({task,attempt:1,accepted_by:"lead"});
  const revision=readDispatchDeps(stateDir,"acme").dispatches["disp-api-1"]!.mailId;
  const partial=await runtimeRef.reportSupervisor({
    id:"schema-only",kind:"supervisor_report",project:backend.slug,seat:"lead",submitter:"lead-backend",
    message:"Schema implemented",outcome:"progress",dispatchId:"disp-api-1",revision,
    proofs:[{id:"schema",task,contractSeq,attempt:1,sha,verification:"Verified the new endpoint"}]
  });
  assert(partial.ok,JSON.stringify(partial));
  const premature=await runtimeRef.reportSupervisor({
    id:"premature",kind:"supervisor_report",project:backend.slug,seat:"lead",submitter:"lead-backend",
    message:"Premature",outcome:"complete",dispatchId:"disp-api-1",revision
  });
  assert(!premature.ok && premature.message.includes("consumer"));
  assert.equal(readDispatchDeps(stateDir,"acme").dispatches["disp-mob-1"]?.status,"waiting");
  const reportOk = await runtimeRef.reportSupervisor({
    id: "rep-api-1",
    kind: "supervisor_report",
    project: backend.slug,
    message: "Added GET /v2/users",
    dispatchId: "disp-api-1",
    seat:"lead", submitter:"lead-backend",
    revision: readDispatchDeps(stateDir, "acme").dispatches["disp-api-1"]!.mailId,
    proofs: [{ id: "consumer", verification: "Inspected the updated contract and confirmed the expected schema." }],
    outcome: "complete",
  } as SpoolSupervisorReportRequest);
  assert.equal(reportOk.ok, true);
  assert.equal(readDispatchDeps(stateDir, "acme").dispatches["disp-api-1"]?.status, "satisfied");
  assert.equal(readDispatchDeps(stateDir, "acme").dispatches["disp-mob-1"]?.status, "dispatched");
  const mobileMail = sent.find((s) => s.agentId === "lead-mobile");
  assert.ok(mobileMail);
  assert.equal(mobileMail.prompt.includes("Contract Handoff Digest"), true);
  assert.equal(mobileMail.prompt.includes("openapi.yaml"), true);
  assert.equal(mobileMail.prompt.includes("Regenerate mobile client against GET /v2/users"), true);

  // 4. Fail-closed test: new upstream disp-api-2 + waiting disp-mob-2; unresolved needs-human on task touched since dispatch blocks disp-mob-2
  await runtimeRef.onLeadTurnEnded({ agentId: "lead-backend", outcome: { kind: "completed" }, timeline: [] });
  await runtimeRef.onLeadTurnEnded({ agentId: "sup-prod", outcome: { kind: "completed" }, timeline: [] });
  await runtimeRef.onLeadTurnEnded({ agentId: "sup-prod", outcome: { kind: "completed" }, timeline: [] });

  await runtimeRef.dispatchSupervisor({
    id: "sp-up-2",
    kind: "supervisor_dispatch",
    seat: "supervisor",
    project: backend.slug,
    message: "Implement auth endpoint",
    dispatchId: "disp-api-2",
  } as SpoolSupervisorDispatchRequest);
  await runtimeRef.dispatchSupervisor({
    id: "sp-down-2",
    kind: "supervisor_dispatch",
    seat: "supervisor",
    project: mobile.slug,
    message: "Integrate auth endpoint",
    dispatchId: "disp-mob-2",
    waitFor: ["disp-api-2"],
  } as SpoolSupervisorDispatchRequest);

  await new Promise((r) => setTimeout(r, 5));
  rootFactory.ledger.append({
    event: "contract_set",
    task: "auth-task",
    workspace: backendRoot,
    gate: "npm test",
    artifact: "auth",
    description: "auth",
    disposition: "engineer",
  });
  rootFactory.ledger.append({
    event: "needs_human",
    task: "auth-task",
    reason: "attempt-ceiling",
    evidence: { attempt: 1, gate: 2 },
  });

  const sentCountBeforeFailReport = sent.length;
  await runtimeRef.reportSupervisor({
    id: "rep-api-2", seat:"lead", submitter:"lead-backend",
    kind: "supervisor_report",
    project: backend.slug,
    message: "Completed partial auth work",
    dispatchId: "disp-api-2",
    outcome: "complete",
  } as SpoolSupervisorReportRequest);

  // Fail-closed: unresolved needs-human on auth-task forces disp-mob-2 to terminal "blocked" and wakes Product Supervisor
  assert.equal(readDispatchDeps(stateDir, "acme").dispatches["disp-mob-2"]?.status, "blocked");
  const mobilePromptsAfterFail = sent.slice(sentCountBeforeFailReport).filter((s) => s.agentId === "lead-mobile");
  assert.equal(mobilePromptsAfterFail.length, 0);
  const supPromptsAfterFail = sent.slice(sentCountBeforeFailReport).filter((s) => s.agentId === "sup-prod");
  assert.equal(supPromptsAfterFail.some((s) => s.prompt.includes("[WaitFor Blocked]")), true);

  // 5. notifyPeer needs_human also cascades upstream block fail-closed, and svc.cancelDispatch cascades canceled
  await runtimeRef.onLeadTurnEnded({ agentId: "sup-prod", outcome: { kind: "completed" }, timeline: [] });
  await runtimeRef.dispatchSupervisor({
    id: "sp-up-3",
    kind: "supervisor_dispatch",
    seat: "supervisor",
    project: backend.slug,
    message: "Payment endpoint",
    dispatchId: "disp-api-3",
  } as SpoolSupervisorDispatchRequest);
  await runtimeRef.dispatchSupervisor({
    id: "sp-down-3",
    kind: "supervisor_dispatch",
    seat: "supervisor",
    project: mobile.slug,
    message: "Payment UI",
    dispatchId: "disp-mob-3",
    waitFor: ["disp-api-3"],
  } as SpoolSupervisorDispatchRequest);
  await svc.cancelDispatch({ product: "acme", dispatchId: "disp-api-3", reason: "Owner reprioritized" });
  assert.equal(readDispatchDeps(stateDir, "acme").dispatches["disp-mob-3"]?.status, "canceled");
});

test("Roles & Store Release aggregation: PASEO_FACTORY_PRODUCT, primary redirect, SLP-blind linkedProjects, and aggregated StoreRelease", async (t) => {
  const { base, stateDir, home } = makeTempEnv(t);
  const apiRoot = initGitRepo(join(base, "api-server"), { "package.json": "{\"name\":\"api\"}\n" });
  const mobileRoot = initGitRepo(join(base, "mobile-app"), {
    "package.json": "{\"name\":\"mobile\",\"dependencies\":{\"expo\":\"^52.0.0\",\"react-native\":\"0.76.0\"}}\n",
    "app.json": "{\"expo\":{\"name\":\"Mobile\",\"ios\":{\"bundleIdentifier\":\"com.example.mobile\"},\"android\":{\"package\":\"com.example.mobile\"}}}\n",
  });
  const api = ensureProjectRegistered(stateDir, apiRoot);
  const mobile = ensureProjectRegistered(stateDir, mobileRoot);
  assert.equal(api.ok && mobile.ok, true);
  if (!api.ok || !mobile.ok) return;

  setProjectStoreReleaseSettings(stateDir, mobile.slug, { mode: "on-request" });
  const svc = createProductService({ stateDir, home });
  await svc.createProduct({
    slug: "full-stack",
    name: "Full Stack",
    primaryProject: api.slug,
    members: [
      { project: api.slug, role: "backend", contractPaths: ["openapi.yaml"] },
      { project: mobile.slug, role: "mobile", dependsOn: [api.slug], contractPaths: ["src/**"] },
    ],
  });

  // Aggregated StoreRelease capability across Product members even when Primary is non-mobile!
  const supCap = resolveEffectiveSupervisorStoreReleaseCapability(stateDir, api.slug, apiRoot);
  assert.equal(supCap.supervisorTier, "full");

  // factoryEnvFor injects PASEO_FACTORY_PRODUCT only on Supervisor inside Product
  const supEnv = factoryEnvFor("supervisor", { stateDir, project: { slug: api.slug, root: apiRoot }, userHome: home });
  const leadEnv = factoryEnvFor("lead", { stateDir, project: { slug: api.slug, root: apiRoot }, userHome: home });
  const peerEnv = factoryEnvFor("agent", { stateDir, project: { slug: mobile.slug, root: mobileRoot }, task: "t1", userHome: home });
  assert.equal(supEnv.PASEO_FACTORY_PRODUCT, "full-stack");
  assert.equal(leadEnv.PASEO_FACTORY_PRODUCT, undefined);
  assert.equal(peerEnv.PASEO_FACTORY_PRODUCT, undefined);

  // injectSessionEnv redirects native Supervisor open on secondary member `mobile` back to `primaryProject` (`api`)
  const openedOnMember = injectSessionEnv(
    { agentId: "sup-native-1", provider: "factory-supervisor", cwd: mobileRoot, env: {} as Record<string, string> },
    stateDir,
    home,
    { liveRoleContract: true },
  );
  assert.ok(openedOnMember);
  assert.equal(openedOnMember.env?.PASEO_FACTORY_PROJECT, api.slug);
  assert.equal(openedOnMember.env?.PASEO_FACTORY_PRODUCT, "full-stack");
  assert.equal(readProductRegistration(stateDir, "full-stack")?.supervisor, "sup-native-1");
  assert.equal(readProjectRegistration(stateDir, mobile.slug)?.supervisor, undefined);

  // SLP-blind Peer contract carries linkedProjects sibling manifest without Product Supervisor / waitFor strings
  const worktreePath = join(stateDir, "projects", mobile.slug, "worktrees", "task-1");
  mkdirSync(worktreePath, { recursive: true });
  const peerCreated = injectRoleOnCreate(
    {
      config: {
        provider: "claude-code",
        cwd: worktreePath,
        systemPrompt: "base",
      },
      title: "Peer",
      labels: { seat: "agent", project: mobile.slug, task: "task-1" },
    },
    stateDir,
    home,
  );
  assert.ok(peerCreated?.config.systemPrompt);
  assert.equal(peerCreated.config.systemPrompt.includes(api.slug), true);
  assert.equal(peerCreated.config.systemPrompt.includes("openapi.yaml"), true);
  assert.equal(peerCreated.config.systemPrompt.includes("waitFor"), false);

  // Supervisor contract carries Product Topology + Store Release capability aggregated from mobile member
  const supCreated = injectRoleOnCreate(
    {
      config: {
        provider: "claude-code",
        cwd: apiRoot,
        systemPrompt: "base",
      },
      title: "Supervisor",
      labels: { seat: "supervisor", project: api.slug },
    },
    stateDir,
    home,
  );
  assert.ok(supCreated?.config.systemPrompt);
  assert.equal(supCreated.config.systemPrompt.includes("full-stack"), true);
  assert.equal(supCreated.config.systemPrompt.includes("supervisor_dispatch_lead"), true);
  assert.equal(supCreated.config.systemPrompt.includes("supervisor_record_store_note"), true);
});
