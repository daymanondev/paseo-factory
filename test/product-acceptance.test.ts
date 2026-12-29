import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CorrelationRegistry } from "../plugin/server/core/correlations.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { readLeadMailbox } from "../plugin/server/core/mailbox.ts";
import { readDispatchDeps } from "../plugin/server/core/product-dispatch-deps.ts";
import { productMailboxPath, readProductRegistration } from "../plugin/server/core/products.ts";
import { ensureProjectRegistered, readProjectRegistration, writeProjectRegistration } from "../plugin/server/core/project.ts";
import { setProjectStoreReleaseSettings } from "../plugin/server/core/project-settings.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { createProductService } from "../plugin/server/product-service.ts";
import { createFactoryRegistry } from "../plugin/server/projects.ts";
import { startSpool } from "../plugin/server/spool.ts";
import { createSurfaceHandlers } from "../plugin/server/surface-rpc.ts";
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

const BRIDGE_BIN = resolve(import.meta.dirname, "../plugin/bin/bridge.mjs");

function initGitRepo(dir: string, name: string, files: Record<string, string> = {}): string {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), `# ${name}\n`);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  gitCommitAll(root);
  return realpathSync(root);
}

function makeAgentSnapshot(overrides: Partial<SurfaceAgentSnapshot>): SurfaceAgentSnapshot {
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
    updatedAt: overrides.updatedAt ?? "2026-12-09T00:00:00.000Z",
    lastUserMessageAt: overrides.lastUserMessageAt ?? null,
    parentAgentId: overrides.parentAgentId ?? null,
    title: overrides.title ?? "Agent",
    lastError: overrides.lastError ?? null,
  };
}

async function runMcpSession(options: {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  requests: Array<Record<string, unknown>>;
}): Promise<Array<Record<string, unknown>>> {
  const child = spawn(process.execPath, [BRIDGE_BIN, ...(options.args ?? [])], {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const expectedResponses = options.requests.filter((r) => r.id !== undefined).length;
  const responses: Array<Record<string, unknown>> = [];
  let stdoutBuf = Buffer.alloc(0);
  let stderrStr = "";

  child.stderr.on("data", (chunk: Buffer) => {
    stderrStr += chunk.toString("utf8");
  });

  return await new Promise((resolvePromise, rejectPromise) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(
        new Error(
          `MCP session timed out. Got ${responses.length}/${expectedResponses} responses. stderr=${stderrStr}`,
        ),
      );
    }, 15_000);

    const tryParseMessages = () => {
      while (stdoutBuf.length > 0) {
        const nlIndex = stdoutBuf.indexOf("\n");
        if (nlIndex === -1) return;
        const line = stdoutBuf.subarray(0, nlIndex).toString("utf8").trim();
        stdoutBuf = stdoutBuf.subarray(nlIndex + 1);
        if (line === "") continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.id !== undefined) {
          responses.push(parsed);
        }
        if (responses.length >= expectedResponses) {
          clearTimeout(timeout);
          child.stdin.end();
          child.kill("SIGTERM");
          resolvePromise(responses);
          return;
        }
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
      tryParseMessages();
    });
    child.on("error", (err) => {
      clearTimeout(timeout);
      rejectPromise(err);
    });
    child.on("close", () => {
      if (responses.length >= expectedResponses) return;
      clearTimeout(timeout);
      rejectPromise(
        new Error(
          `Bridge closed after ${responses.length}/${expectedResponses} responses. stderr=${stderrStr}`,
        ),
      );
    });

    for (const req of options.requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
  });
}

function makeProductRuntimeFixture(
  t: TestContext,
  options: {
    supervisorProvider?: string;
    createMobileMember?: boolean;
  } = {},
) {
  const dir = makeTempDir("product-acceptance-");
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  mkdirSync(stateDir, { recursive: true });

  const outsideDir = join(dir, "outside");
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "secret.txt"), "OUTSIDE_SECRET_DO_NOT_LEAK\n");

  const repoBe = initGitRepo(dir, "pos-tax-be", {
    "contracts/openapi.yaml": "openapi: 3.1.0\npaths:\n  /tax-codes:\n    get:\n      summary: List tax codes\n",
    "src/internal/db.ts": "export const internalSecret = 'db';\n",
  });
  symlinkSync(join(outsideDir, "secret.txt"), join(repoBe, "contracts", "escape-link.txt"));
  gitCommitAll(repoBe, "commit contract symlink");

  const repoWeb = initGitRepo(dir, "pos-tax-web", {
    "src/app.tsx": "export const App = () => null;\n",
  });
  const repoMob = initGitRepo(dir, "pos-tax-mobile", {
    "package.json": JSON.stringify({ name: "pos-tax-mobile", dependencies: { expo: "^52.0.0", "react-native": "0.76.0" } }) + "\n",
    "app.json": JSON.stringify({ expo: { name: "PosTax", ios: { bundleIdentifier: "com.acme.postax" }, android: { package: "com.acme.postax" } } }) + "\n",
    "src/mobile.ts": "export const mobile = true;\n",
  });

  const regBe = ensureProjectRegistered(stateDir, repoBe);
  const regWeb = ensureProjectRegistered(stateDir, repoWeb);
  const regMob = ensureProjectRegistered(stateDir, repoMob);
  assert.ok(regBe.ok && regWeb.ok && regMob.ok);

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  t.after(() => registry.stop());

  const agents: SurfaceAgentSnapshot[] = [
    makeAgentSnapshot({
      id: "sup-prod-1",
      provider: options.supervisorProvider ?? "pi",
      cwd: repoBe,
      labels: { seat: "supervisor", project: regBe.slug, product: "pos-tax" },
    }),
    makeAgentSnapshot({
      id: "lead-be-1",
      provider: "claude-code",
      cwd: repoBe,
      labels: { seat: "lead", project: regBe.slug },
    }),
    makeAgentSnapshot({
      id: "lead-web-1",
      provider: "claude-code",
      cwd: repoWeb,
      labels: { seat: "lead", project: regWeb.slug },
    }),
    makeAgentSnapshot({
      id: "lead-mob-1",
      provider: "claude-code",
      cwd: repoMob,
      labels: { seat: "lead", project: regMob.slug },
    }),
  ];
  const sent: Array<{ agentId: string; text: string }> = [];
  const stopped: string[] = [];
  const archivedIds = new Set<string>();

  const fakeDaemon: SurfaceDaemonApi = {
    agents: {
      list: async (opts) => {
        const wanted = opts?.filter?.labels ?? {};
        const includeArchived = opts?.filter?.includeArchived === true;
        return {
          entries: agents
            .filter((a) => includeArchived || (!archivedIds.has(a.id) && a.archivedAt === null))
            .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels?.[k] === v))
            .map((agent) => ({
              agent: {
                ...agent,
                archivedAt: archivedIds.has(agent.id) ? new Date().toISOString() : agent.archivedAt,
              },
            })),
        };
      },
      create: async (req) => {
        const id = `created-${agents.length + 1}`;
        agents.push(
          makeAgentSnapshot({
            id,
            provider: req.config.provider ?? "pi",
            cwd: repoBe,
            labels: req.labels ?? {},
          }),
        );
        return { id };
      },
      ref: (id) => ({
        send: async (text: string) => {
          sent.push({ agentId: id, text });
          const target = agents.find((a) => a.id === id);
          if (target) target.lastUserMessageAt = new Date().toISOString();
        },
        archive: async () => {
          archivedIds.add(id);
          const target = agents.find((a) => a.id === id);
          if (target) target.archivedAt = new Date().toISOString();
          return { archivedAt: new Date().toISOString() };
        },
        timeline: { refetch: async () => ({ entries: [{ seqEnd: 0 }] }) },
      }),
    },
    providers: {
      listAvailable: async () => ({
        providers: [
          { provider: "pi", available: true },
          { provider: "claude-code", available: true },
        ],
      }),
      listModels: async () => ({
        models: [
          { id: "zcode/glm-5.3", label: "GLM 5.3" },
          { id: "sonnet", label: "Sonnet" },
        ],
      }),
    },
  };

  let leadMail!: ReturnType<typeof createLeadMailRuntime>;
  let handlers!: ReturnType<typeof createSurfaceHandlers>;
  type ProductServiceType = ReturnType<typeof createProductService>;

  const productService = createProductService({
    stateDir,
    home,
    daemon: () => fakeDaemon,
    stopAgent: async (agentId) => {
      stopped.push(agentId);
      archivedIds.add(agentId);
      return { ok: true };
    },
    markPluginArchive: (agentId) => {
      stopped.push(agentId);
      archivedIds.add(agentId);
    },
    pumpProductSupervisor: (slug) => leadMail.pumpProductSupervisor(slug),
    pumpProjectLead: (slug) => leadMail.pumpProjectLead(slug),
  });

  handlers = createSurfaceHandlers({
    factory,
    registry,
    stateDir,
    home,
    daemon: fakeDaemon,
    productService,
    stopAgent: async (agentId) => {
      stopped.push(agentId);
      archivedIds.add(agentId);
      return { ok: true };
    },
    onLeadRetired: (input) => leadMail.settleLeadRotation(input.slug),
    handoff: (input) => leadMail.handoff(input),
    handoffPending: (slug) => leadMail.hasPendingHandoff(slug),
    onSeatKickoffSent: (input) => leadMail.markKickoffSent(input.agentId),
    isSeatStarted: (agent) => leadMail.isSeatStarted(agent),
    rotateProjectMailbox: (slug) => leadMail.rotateProjectMailbox(slug),
    rotateProductSupervisorMailbox: (slug) => leadMail.rotateProductSupervisorMailbox(slug),
    pumpSupervisorMailbox: (slug) => leadMail.pumpProjectSupervisor(slug),
    pumpProductSupervisorMailbox: (slug) => leadMail.pumpProductSupervisor(slug),
    notifySupervisorSetup: (slug, requestId, text) => leadMail.notifySupervisorSetup(slug, requestId, text),
  });

  leadMail = createLeadMailRuntime({
    factory,
    registry,
    stateDir,
    home,
    daemon: fakeDaemon,
    ensureLead: async ({ projectRoot }) => {
      const real = realpathSync(projectRoot);
      const slug = real === repoBe ? regBe.slug : real === repoWeb ? regWeb.slug : regMob.slug;
      const agentId = slug === regBe.slug ? "lead-be-1" : slug === regWeb.slug ? "lead-web-1" : "lead-mob-1";
      return { ok: true, agentId, created: false, projectRoot: real, slug };
    },
    retireLead: async () => ({ ok: true, agentId: "retired" }),
    productService: {
      queueOrReadyLeadDispatch: (i: Parameters<ProductServiceType["queueOrReadyLeadDispatch"]>[0]) => productService.queueOrReadyLeadDispatch(i),
      handleSupervisorReport: (i: Parameters<ProductServiceType["handleSupervisorReport"]>[0]) => productService.handleSupervisorReport(i),
      onUpstreamBlocked: (
        p: Parameters<ProductServiceType["onUpstreamBlocked"]>[0],
        m: Parameters<ProductServiceType["onUpstreamBlocked"]>[1],
        r: Parameters<ProductServiceType["onUpstreamBlocked"]>[2],
        d?: Parameters<ProductServiceType["onUpstreamBlocked"]>[3],
      ) => productService.onUpstreamBlocked(p, m, r, d),
      onUpstreamCanceled: (
        p: Parameters<ProductServiceType["onUpstreamCanceled"]>[0],
        m: Parameters<ProductServiceType["onUpstreamCanceled"]>[1],
        r: Parameters<ProductServiceType["onUpstreamCanceled"]>[2],
      ) => productService.onUpstreamCanceled(p, m, r),
    } as never,
  });
  t.after(() => leadMail.stop());

  const spool = startSpool(stateDir, factory, {
    home,
    registry,
    daemon: fakeDaemon,
    productService,
    leadDispatch: (req) => leadMail.dispatchLead(req),
    supervisorDispatch: (req) => leadMail.dispatchSupervisor(req),
    supervisorReport: (req) => leadMail.reportSupervisor(req),
  });
  t.after(async () => {
    await spool.stop();
  });

  writeProjectRegistration(stateDir, regBe.slug, { root: repoBe, supervisor: "sup-prod-1", lead: "lead-be-1" });
  writeProjectRegistration(stateDir, regWeb.slug, { root: repoWeb, lead: "lead-web-1" });
  writeProjectRegistration(stateDir, regMob.slug, { root: repoMob, lead: "lead-mob-1" });

  return {
    dir,
    home,
    stateDir,
    repoBe,
    repoWeb,
    repoMob,
    regBe,
    regWeb,
    regMob,
    factory,
    registry,
    agents,
    sent,
    stopped,
    productService,
    handlers,
    leadMail,
  };
}

test("Acceptance (Seam 2): Peer agent linked_read_file via Bridge+Spool serves clean HEAD on dirty tree and refuses uncommitted/symlink/out-of-scope", async (t) => {
  const fx = makeProductRuntimeFixture(t);
  await fx.productService.createProduct({
    slug: "pos-tax",
    name: "POS Tax",
    primaryProject: fx.regBe.slug,
    members: [
      { project: fx.regBe.slug, role: "backend", contractPaths: ["contracts/**"] },
      { project: fx.regWeb.slug, role: "web", dependsOn: [fx.regBe.slug], contractPaths: ["src/**"] },
    ],
  });

  // Mutate committed contract file on disk (dirty) AND add an uncommitted draft file
  writeFileSync(join(fx.repoBe, "contracts", "openapi.yaml"), "DIRTY_UNCOMMITTED_EDIT\n");
  writeFileSync(join(fx.repoBe, "contracts", "draft.yaml"), "uncommitted: true\n");

  const cors = new CorrelationRegistry(fx.stateDir);
  const agentWebCor = cors.issue({ role: "agent", projectSlug: fx.regWeb.slug, projectRoot: fx.repoWeb, task: "WEB-1" });

  const res = await runMcpSession({
    args: ["--home", fx.home, "--state-dir", fx.stateDir, "--correlation", agentWebCor.correlationId],
    cwd: fx.repoWeb,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "linked_list_files", arguments: { project: fx.regBe.slug } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "linked_read_file", arguments: { project: fx.regBe.slug, path: "contracts/openapi.yaml" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "linked_read_file", arguments: { project: fx.regBe.slug, path: "contracts/draft.yaml" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "linked_read_file", arguments: { project: fx.regBe.slug, path: "contracts/escape-link.txt" } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "linked_read_file", arguments: { project: fx.regBe.slug, path: "src/internal/db.ts" } } },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "linked_read_file", arguments: { project: fx.regBe.slug, path: "../pos-tax-web/README.md" } } },
    ],
  });

  const textOf = (idx: number) => (res[idx]!.result as { isError?: boolean; content: Array<{ text: string }> });

  // linked_list_files excludes symlink & uncommitted draft, while flagging dirty paths
  const listed = JSON.parse(textOf(1).content[0]!.text) as { files: Array<{ path: string }>; dirtyContractPaths: string[] };
  assert.deepEqual(listed.files.map((f) => f.path), ["contracts/openapi.yaml"]);
  assert.ok(listed.dirtyContractPaths.includes("contracts/openapi.yaml"));
  assert.ok(listed.dirtyContractPaths.includes("contracts/draft.yaml"));

  // linked_read_file serves clean landed HEAD bytes (never dirty disk bytes)
  const readClean = JSON.parse(textOf(2).content[0]!.text) as { content: string; dirtyInWorktree: boolean };
  assert.match(readClean.content, /openapi: 3\.1\.0/);
  assert.doesNotMatch(readClean.content, /DIRTY_UNCOMMITTED_EDIT/);
  assert.equal(readClean.dirtyInWorktree, true);

  // Uncommitted file, symlink escape, out-of-scope file, and traversal all fail closed
  assert.equal(textOf(3).isError, true);
  assert.match(textOf(3).content[0]!.text, /uncommitted-contract-path/);

  assert.equal(textOf(4).isError, true);
  assert.match(textOf(4).content[0]!.text, /symlink-refused/);
  assert.doesNotMatch(textOf(4).content[0]!.text, /OUTSIDE_SECRET_DO_NOT_LEAK/);

  assert.equal(textOf(5).isError, true);
  assert.match(textOf(5).content[0]!.text, /contract-path-denied/);

  assert.equal(textOf(6).isError, true);
  assert.match(textOf(6).content[0]!.text, /contract-path-denied/);
});

test("Acceptance (Seam 2 & 3): Parallel waitFor fan-out, lead_needs_human + report fail-closed, and projectReset cancellation via Bridge+Spool+RPC", async (t) => {
  const fx = makeProductRuntimeFixture(t);
  await fx.productService.createProduct({
    slug: "pos-tax",
    name: "POS Tax",
    primaryProject: fx.regBe.slug,
    members: [
      { project: fx.regBe.slug, role: "backend", contractPaths: ["contracts/**"] },
      { project: fx.regWeb.slug, role: "web", dependsOn: [fx.regBe.slug], contractPaths: ["src/**"] },
      { project: fx.regMob.slug, role: "mobile", dependsOn: [fx.regBe.slug], contractPaths: ["src/**"] },
    ],
  });

  const cors = new CorrelationRegistry(fx.stateDir);
  const supCor = cors.issue({ role: "supervisor", projectSlug: fx.regBe.slug, projectRoot: fx.repoBe, agentId: "sup-prod-1" });
  const leadBeCor = cors.issue({ role: "lead", projectSlug: fx.regBe.slug, projectRoot: fx.repoBe, agentId: "lead-be-1" });

  // 1. Supervisor dispatches upstream backend + TWO parallel downstream waitFor dispatches (web + mobile) in one session
  const fanOutDispatch = await runMcpSession({
    args: ["--home", fx.home, "--state-dir", fx.stateDir, "--correlation", supCor.correlationId],
    cwd: fx.repoBe,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { project: fx.regBe.slug, dispatchId: "dsp_be_1", message: "@review schema Review taxCode field" } },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { project: fx.regWeb.slug, dispatchId: "dsp_web_1", waitFor: ["dsp_be_1"], message: "Update web taxCode UI" } },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { project: fx.regMob.slug, dispatchId: "dsp_mob_1", waitFor: ["dsp_be_1"], message: "Update mobile taxCode UI" } },
      },
    ],
  });
  for (const idx of [1, 2, 3]) {
    assert.equal((fanOutDispatch[idx]!.result as { isError?: boolean }).isError, undefined);
  }
  assert.equal(fx.sent.some((m) => m.agentId === "lead-web-1"), false);
  assert.equal(fx.sent.some((m) => m.agentId === "lead-mob-1"), false);

  // Commit a contract change in backend and report completion -> wakes BOTH web and mobile Leads in parallel
  writeFileSync(join(fx.repoBe, "contracts", "openapi.yaml"), "openapi: 3.1.0\n# taxCode added\n");
  gitCommitAll(fx.repoBe, "add taxCode contract");

  const report1 = await runMcpSession({
    args: ["--home", fx.home, "--state-dir", fx.stateDir, "--correlation", leadBeCor.correlationId],
    cwd: fx.repoBe,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "lead_report_to_supervisor",
          arguments: {
            dispatchId: "dsp_be_1",
            revision: readDispatchDeps(fx.stateDir, "pos-tax").dispatches.dsp_be_1!.mailId,
            proofs: [{ id: "schema", verification: "Inspected the updated contract and confirmed the expected schema." }],
            outcome: "complete",
            message: "taxCode added to OpenAPI",
            contractDigest: { summary: "Added taxCode field", contractFiles: ["contracts/openapi.yaml"] },
          },
        },
      },
    ],
  });
  assert.equal((report1[1]!.result as { isError?: boolean }).isError, undefined);

  const depsAfterFanOut = readDispatchDeps(fx.stateDir, "pos-tax");
  assert.equal(depsAfterFanOut.dispatches.dsp_be_1?.status, "satisfied");
  assert.equal(depsAfterFanOut.dispatches.dsp_web_1?.status, "dispatched");
  assert.equal(depsAfterFanOut.dispatches.dsp_mob_1?.status, "dispatched");
  assert.ok(fx.sent.some((m) => m.agentId === "lead-web-1" && m.text.includes("Contract Handoff Digest") && m.text.includes("Added taxCode field")));
  assert.ok(fx.sent.some((m) => m.agentId === "lead-mob-1" && m.text.includes("Contract Handoff Digest") && m.text.includes("Added taxCode field")));

  // Settle turns before scenario 2
  await fx.leadMail.onLeadTurnEnded({ agentId: "lead-be-1", outcome: { kind: "completed" } });
  await fx.leadMail.onLeadTurnEnded({ agentId: "lead-web-1", outcome: { kind: "completed" } });
  await fx.leadMail.onLeadTurnEnded({ agentId: "lead-mob-1", outcome: { kind: "completed" } });
  await fx.leadMail.onLeadTurnEnded({ agentId: "sup-prod-1", outcome: { kind: "completed" } });

  // 2. Upstream hits lead_needs_human -> waiting downstream fails closed to "blocked" and wakes Product Supervisor
  await runMcpSession({
    args: ["--home", fx.home, "--state-dir", fx.stateDir, "--correlation", supCor.correlationId],
    cwd: fx.repoBe,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { project: fx.regBe.slug, dispatchId: "dsp_be_2", message: "Ship breaking change" } },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { project: fx.regWeb.slug, dispatchId: "dsp_web_2", waitFor: ["dsp_be_2"], message: "Consume breaking change" } },
      },
    ],
  });

  // Seed red attempt 3 on backend ledger, then invoke lead_needs_human via Bridge+Spool
  const beFactory = fx.registry.factoryForProject(fx.regBe.slug);
  beFactory.setContract({
    task: "BE-NH-1",
    workspace: fx.repoBe,
    gate: "true",
    description: "1. Bounded Outcome\nTest\n2. Contract Boundary & Regression Invariants\nKeep\n3. Excluded / Deferred\nNone\n4. Verification\ntrue",
    by: "lead",
    seat: "lead",
  });
  beFactory.ledger.append({ event: "gate_queued", task: "BE-NH-1", attempt: 1, sha: "a".repeat(40) });
  beFactory.ledger.append({ event: "gate_finished", task: "BE-NH-1", attempt: 1, verdict: "red", exit: 1, note: "fail-1" });
  beFactory.ledger.append({ event: "gate_queued", task: "BE-NH-1", attempt: 2, sha: "a".repeat(40) });
  beFactory.ledger.append({ event: "gate_finished", task: "BE-NH-1", attempt: 2, verdict: "red", exit: 1, note: "fail-2" });
  beFactory.ledger.append({ event: "gate_queued", task: "BE-NH-1", attempt: 3, sha: "a".repeat(40) });
  const redGate = beFactory.ledger.append({ event: "gate_finished", task: "BE-NH-1", attempt: 3, verdict: "red", exit: 1, note: "fail" });

  const sentBeforeNeedsHuman = fx.sent.length;
  const nhRes = await runMcpSession({
    args: ["--home", fx.home, "--state-dir", fx.stateDir, "--correlation", leadBeCor.correlationId],
    cwd: fx.repoBe,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "lead_needs_human",
          arguments: {
            task: "BE-NH-1",
            reason: "attempt-ceiling",
            evidenceSeqs: [3, redGate.seq],
            summary: "Schema migration conflict needs Owner ruling",
          },
        },
      },
    ],
  });
  assert.equal((nhRes[1]!.result as { isError?: boolean }).isError, undefined);
  assert.equal(readDispatchDeps(fx.stateDir, "pos-tax").dispatches.dsp_web_2?.status, "blocked");
  assert.equal(fx.sent.slice(sentBeforeNeedsHuman).some((m) => m.agentId === "lead-web-1"), false);
  assert.ok(
    fx.sent.slice(sentBeforeNeedsHuman).some((m) => m.agentId === "sup-prod-1" && m.text.includes("[WaitFor Blocked]")) ||
      readLeadMailbox(productMailboxPath(fx.stateDir, "pos-tax")).supervisorQueued.some((m) => m.text.includes("[WaitFor Blocked]")),
  );

  // Drain sup-prod-1 and lead-be-1 turns
  await fx.leadMail.onLeadTurnEnded({ agentId: "sup-prod-1", outcome: { kind: "completed" } });
  await fx.leadMail.onLeadTurnEnded({ agentId: "lead-be-1", outcome: { kind: "completed" } });

  // 3. Upstream Project reset cancels waiting downstream dispatches without deleting Product or Product Supervisor
  await runMcpSession({
    args: ["--home", fx.home, "--state-dir", fx.stateDir, "--correlation", supCor.correlationId],
    cwd: fx.repoBe,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { project: fx.regBe.slug, dispatchId: "dsp_be_3", message: "Start feature 3" } },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { project: fx.regMob.slug, dispatchId: "dsp_mob_3", waitFor: ["dsp_be_3"], message: "Consume feature 3" } },
      },
    ],
  });

  const sentBeforeReset = fx.sent.length;
  const resetRes = await fx.handlers.projectReset({ projectRoot: fx.repoBe });
  assert.equal(resetRes.ok, true, resetRes.ok ? "" : resetRes.error);
  assert.equal(readDispatchDeps(fx.stateDir, "pos-tax").dispatches.dsp_mob_3?.status, "canceled");
  assert.equal(readProjectRegistration(fx.stateDir, fx.regBe.slug)?.productSlug, "pos-tax");
  assert.equal(readProductRegistration(fx.stateDir, "pos-tax")?.supervisor, "sup-prod-1");
  assert.ok(
    fx.sent.slice(sentBeforeReset).some((m) => m.agentId === "sup-prod-1" && m.text.includes("[Member Project Reset]")) ||
      readLeadMailbox(productMailboxPath(fx.stateDir, "pos-tax")).supervisorQueued.some((m) => m.text.includes("[Member Project Reset]")),
  );
});

test("Acceptance (Seam 3 & 4): non-list_changed Supervisor receives supervisorNeedsHandoff=true and lazy Lead topology delta skips idle Leads", async (t) => {
  const fx = makeProductRuntimeFixture(t, { supervisorProvider: "claude-code" });
  setProjectStoreReleaseSettings(fx.stateDir, fx.regMob.slug, { mode: "on-request" });

  await fx.productService.createProduct({
    slug: "pos-tax",
    name: "POS Tax",
    primaryProject: fx.regBe.slug,
    members: [
      { project: fx.regBe.slug, role: "backend", contractPaths: ["contracts/**"] },
      { project: fx.regWeb.slug, role: "web", dependsOn: [fx.regBe.slug], contractPaths: ["src/**"] },
    ],
  });
  await fx.leadMail.onLeadTurnEnded({ agentId: "sup-prod-1", outcome: { kind: "completed" } });

  // Give web Lead an initial turn at rev=1 so it is a living Lead when the mobile member joins
  const turn1Res = await fx.leadMail.dispatchLead({
    id: "lead-web-turn-1",
    kind: "lead_dispatch",
    project: fx.regWeb.slug,
    from: "supervisor",
    message: "Initial web scaffold",
  });
  assert.equal(turn1Res.ok, true);
  assert.equal(readProjectRegistration(fx.stateDir, fx.regWeb.slug)?.deliveredTopologyRevision ?? null, null);
  await fx.leadMail.onLeadTurnEnded({ agentId: "lead-web-1", outcome: { kind: "completed" } });
  assert.equal(readProjectRegistration(fx.stateDir, fx.regWeb.slug)?.deliveredTopologyRevision, 1);

  const sentBeforeAdd = fx.sent.length;
  const added = await fx.handlers.productAddMember({
    product: "pos-tax",
    project: fx.regMob.slug,
    role: "mobile",
    dependsOn: [fx.regBe.slug],
    contractPaths: ["src/**"],
  });
  assert.equal(added.ok, true);
  if (added.ok) {
    assert.equal(added.supervisorNeedsHandoff, true, "claude-code static-schema Supervisor requires quiet handoff when Store release unlocks");
  }
  // Idle Lead on web receives ZERO wakeup tokens on membership change
  assert.equal(fx.sent.slice(sentBeforeAdd).some((m) => m.agentId === "lead-web-1"), false);
  // Supervisor receives immediate [Product Updated] mail
  assert.ok(
    fx.sent.slice(sentBeforeAdd).some((m) => m.agentId === "sup-prod-1" && m.text.includes("[Product Updated]")) ||
      readLeadMailbox(productMailboxPath(fx.stateDir, "pos-tax")).supervisorQueued.some((m) => m.text.includes("[Product Updated]")),
  );

  // Next active task delivered to web Lead prepends the lazy Product Topology Delta once
  const dispatchRes = await fx.leadMail.dispatchLead({
    id: "lead-web-next",
    kind: "lead_dispatch",
    project: fx.regWeb.slug,
    from: "supervisor",
    message: "Check new mobile sibling contract",
  });
  assert.equal(dispatchRes.ok, true);
  assert.ok(fx.sent.some((m) => m.agentId === "lead-web-1" && m.text.includes("[Product Topology Update rev=2]")));
});

test("Acceptance (Seam 1, 2, 4): N=1 standalone Project preserves zero-config behavior across Bridge+Spool and Surface RPCs", async (t) => {
  const dir = makeTempDir("product-acceptance-n1-");
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  mkdirSync(stateDir, { recursive: true });

  const soloRoot = initGitRepo(dir, "landing-page", { "index.html": "<h1>Landing</h1>\n" });
  const regSolo = ensureProjectRegistered(stateDir, soloRoot);
  assert.ok(regSolo.ok);

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  t.after(() => registry.stop());

  const sent: Array<{ agentId: string; text: string }> = [];
  const agents: SurfaceAgentSnapshot[] = [
    makeAgentSnapshot({ id: "sup-solo", provider: "pi", cwd: soloRoot, labels: { seat: "supervisor", project: regSolo.slug } }),
    makeAgentSnapshot({ id: "lead-solo", provider: "pi", cwd: soloRoot, labels: { seat: "lead", project: regSolo.slug } }),
  ];
  const fakeDaemon: SurfaceDaemonApi = {
    agents: {
      list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
      create: async () => ({ id: "unused" }),
      ref: (id) => ({
        send: async (text: string) => {
          sent.push({ agentId: id, text });
        },
        archive: async () => ({ archivedAt: new Date().toISOString() }),
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "pi", available: true }] }),
      listModels: async () => ({ models: [{ id: "zcode/glm-5.3", label: "GLM 5.3" }] }),
    },
  };

  const leadMail = createLeadMailRuntime({
    factory,
    registry,
    stateDir,
    home,
    daemon: fakeDaemon,
    ensureLead: async () => ({ ok: true, agentId: "lead-solo", created: false, projectRoot: soloRoot, slug: regSolo.slug }),
    retireLead: async () => ({ ok: true, agentId: "lead-solo" }),
  });
  t.after(() => leadMail.stop());

  const spool = startSpool(stateDir, factory, {
    home,
    registry,
    daemon: fakeDaemon,
    leadDispatch: (req) => leadMail.dispatchLead(req),
    supervisorDispatch: (req) => leadMail.dispatchSupervisor(req),
    supervisorReport: (req) => leadMail.reportSupervisor(req),
  });
  t.after(() => spool.stop());

  const handlers = createSurfaceHandlers({
    factory,
    registry,
    stateDir,
    home,
    daemon: fakeDaemon,
  });

  writeProjectRegistration(stateDir, regSolo.slug, { root: soloRoot, supervisor: "sup-solo", lead: "lead-solo" });

  // Surface snapshot & overview have zero Product framing
  const snap = await handlers.snapshot({ projectRoot: soloRoot });
  assert.equal(snap.ok, true);
  if (snap.ok) {
    assert.equal(snap.view.panel.product, undefined);
    assert.equal(snap.view.panel.seats?.supervisor.lane.sharedByProduct, undefined);
  }
  const ov = await handlers.overview({});
  assert.equal(ov.ok, true);
  if (ov.ok) {
    assert.equal(ov.products.length, 0);
    assert.equal(ov.projects[0]?.productSlug, undefined);
  }

  // Bridge+Spool: tools/list omits linked_*, supervisor_dispatch_lead works without project/workspace,
  // supervisor_inspect_factory returns standalone single-project JSON, direct linked_read_file refuses cleanly
  const cors = new CorrelationRegistry(stateDir);
  const supCor = cors.issue({ role: "supervisor", projectSlug: regSolo.slug, projectRoot: soloRoot, agentId: "sup-solo" });
  const mcpRes = await runMcpSession({
    args: ["--home", home, "--state-dir", stateDir, "--correlation", supCor.correlationId],
    cwd: soloRoot,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "supervisor_dispatch_lead", arguments: { message: "Update hero copy" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "supervisor_inspect_factory", arguments: {} } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "linked_read_file", arguments: { project: regSolo.slug, path: "index.html" } } },
    ],
  });

  const tools = ((mcpRes[1]!.result as { tools: Array<{ name: string }> }).tools).map((x) => x.name);
  assert.equal(tools.includes("linked_list_files"), false);
  assert.equal(tools.includes("linked_read_file"), false);

  const dispatchRes = mcpRes[2]!.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(dispatchRes.isError, undefined);
  assert.ok(sent.some((m) => m.agentId === "lead-solo" && m.text.includes("Update hero copy")));

  const inspectJson = JSON.parse((mcpRes[3]!.result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
  assert.equal("product" in inspectJson, false);
  assert.equal(inspectJson.isMobile, false);

  const linkedRefusal = mcpRes[4]!.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(linkedRefusal.isError, true);
  assert.match(linkedRefusal.content[0]!.text, /not-in-product|not-in-multi-repo-product/);
});
