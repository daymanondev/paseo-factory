import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CorrelationRegistry } from "../plugin/server/core/correlations.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { ensureProjectRegistered } from "../plugin/server/core/project.ts";
import { readLeadMailbox } from "../plugin/server/core/mailbox.ts";
import { setProjectStoreReleaseSettings } from "../plugin/server/core/project-settings.ts";
import { readDispatchDeps } from "../plugin/server/core/product-dispatch-deps.ts";
import { readSetupProposal } from "../plugin/server/core/factory-setup.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { createProductService } from "../plugin/server/product-service.ts";
import { createFactoryRegistry } from "../plugin/server/projects.ts";
import { startSpool } from "../plugin/server/spool.ts";
import { renderBrief } from "../plugin/bin/driver.mjs";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

const BRIDGE_BIN = resolve(import.meta.dirname, "../plugin/bin/bridge.mjs");

function brief4(summary: string): string {
  return [
    "1. Bounded Outcome",
    summary,
    "",
    "2. Contract Boundary & Regression Invariants",
    "Existing HEAD interfaces stay untouched.",
    "",
    "3. Excluded / Deferred",
    "None.",
    "",
    "4. Verification",
    "the gate command runs green",
  ].join("\n");
}

function initGitRepo(dir: string, name: string, files: Record<string, string> = {}): string {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), `# ${name}\n`);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  gitCommitAll(root);
  return realpathSync(root);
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

test("bridge gates linked_* tools by membership (>= 2), aggregates mixed-mobile StoreRelease, and emits tools/list_changed live", async (t) => {
  const dir = makeTempDir("product-bridge-gate-");
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");

  const repoA = initGitRepo(dir, "api-server", { "contracts/openapi.yaml": "openapi: 3.1.0\n" });
  const repoB = initGitRepo(dir, "mobile-app", {
    "android/app/build.gradle": "android {}\n",
    "src/client.ts": "export const api = 1;\n",
  });
  const regA = ensureProjectRegistered(stateDir, repoA);
  const regB = ensureProjectRegistered(stateDir, repoB);
  assert.ok(regA.ok && regB.ok);

  const productService = createProductService({ stateDir, home });
  await productService.createProduct({
    slug: "acme",
    name: "Acme Product",
    primaryProject: regA.slug,
    members: [{ project: regA.slug, role: "backend", contractPaths: ["contracts/**"] }],
  });

  const cors = new CorrelationRegistry(stateDir);
  const supCor = cors.issue({ role: "supervisor", projectSlug: regA.slug, projectRoot: repoA });
  const leadACor = cors.issue({ role: "lead", projectSlug: regA.slug, projectRoot: repoA });
  const agentACor = cors.issue({ role: "agent", projectSlug: regA.slug, projectRoot: repoA, task: "T-1" });

  // 1-member Product still omits linked_* tools from tools/list
  for (const cor of [supCor, leadACor, agentACor]) {
    const res = await runMcpSession({
      args: ["--home", home, "--state-dir", stateDir, "--correlation", cor.correlationId],
      cwd: repoA,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    const toolNames = ((res[1].result as { tools: Array<{ name: string }> }).tools).map((x) => x.name);
    assert.equal(toolNames.includes("linked_list_files"), false, `${cor.role} N=1 omits linked_list_files`);
    assert.equal(toolNames.includes("linked_read_file"), false, `${cor.role} N=1 omits linked_read_file`);
  }

  // Add second mobile member (off initially), then enable Store release on member B -> live notifications/tools/list_changed
  const child = spawn(
    process.execPath,
    [BRIDGE_BIN, "--home", home, "--state-dir", stateDir, "--correlation", supCor.correlationId],
    { cwd: repoA, stdio: ["pipe", "pipe", "pipe"] },
  );
  t.after(() => child.kill("SIGKILL"));

  const messages: Array<Record<string, unknown>> = [];
  let buf = Buffer.alloc(0);
  const waitForMessage = (predicate: (msg: Record<string, unknown>) => boolean, label: string) =>
    new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      const existing = messages.find(predicate);
      if (existing) return resolvePromise(existing);
      const timer = setTimeout(() => {
        rejectPromise(new Error(`Timed out waiting for ${label}; got=${JSON.stringify(messages)}`));
      }, 10_000);
      const onMsg = () => {
        const match = messages.find(predicate);
        if (match) {
          clearTimeout(timer);
          child.stdout.off("data", onMsg);
          resolvePromise(match);
        }
      };
      child.stdout.on("data", onMsg);
    });

  child.stdout.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const line = buf.subarray(0, nl).toString("utf8").trim();
      buf = buf.subarray(nl + 1);
      if (line !== "") messages.push(JSON.parse(line) as Record<string, unknown>);
    }
  });

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
  await waitForMessage((m) => m.id === 1, "initialize");

  await productService.addProductMember({
    product: "acme",
    project: regB.slug,
    role: "mobile",
    dependsOn: [regA.slug],
    contractPaths: ["src/**"],
  });
  await waitForMessage((m) => m.method === "notifications/tools/list_changed", "list_changed after 1->2");

  // Clear captured notifications before Store release mode change
  messages.length = 0;
  setProjectStoreReleaseSettings(stateDir, regB.slug, { mode: "on-request" });
  await waitForMessage((m) => m.method === "notifications/tools/list_changed", "list_changed after member B mode=on-request");

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  const listRes = await waitForMessage((m) => m.id === 2, "tools/list after upgrade");
  const supTools = (listRes.result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> }).tools;
  assert.ok(supTools.some((tool) => tool.name === "linked_list_files"));
  assert.ok(supTools.some((tool) => tool.name === "linked_read_file"));
  assert.ok(supTools.some((tool) => tool.name === "supervisor_record_store_note"));
  const supDispatch = supTools.find((tool) => tool.name === "supervisor_dispatch_lead");
  assert.ok(supDispatch && "storeRelease" in supDispatch.inputSchema.properties);

  // Non-supervisor seats (lead + agent) also see linked_* when N >= 2
  for (const cor of [leadACor, agentACor]) {
    const res = await runMcpSession({
      args: ["--home", home, "--state-dir", stateDir, "--correlation", cor.correlationId],
      cwd: repoA,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    const names = ((res[1].result as { tools: Array<{ name: string }> }).tools).map((x) => x.name);
    assert.ok(names.includes("linked_list_files"), `${cor.role} sees linked_list_files in N=2`);
    assert.ok(names.includes("linked_read_file"), `${cor.role} sees linked_read_file in N=2`);
  }
});

test("bridge routes Product dispatches, waitFor digests, linked_*, inspect/setup, read_ledger, and SLP-blind Peer prompts", async (t) => {
  const dir = makeTempDir("product-bridge-e2e-");
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");

  const repoA = initGitRepo(dir, "backend", {
    "contracts/schema.json": JSON.stringify({ version: 2, endpoints: ["/v2/items"] }, null, 2) + "\n",
    ".env": "SECRET_TOKEN=nope\n",
  });
  const repoB = initGitRepo(dir, "mobile", {
    "android/app/build.gradle": "android {}\n",
    "shared/types.ts": "export interface Item { id: string }\n",
  });
  const repoC = initGitRepo(dir, "outsider", { "README.md": "# outsider\n" });

  const regA = ensureProjectRegistered(stateDir, repoA);
  const regB = ensureProjectRegistered(stateDir, repoB);
  const regC = ensureProjectRegistered(stateDir, repoC);
  assert.ok(regA.ok && regB.ok && regC.ok);
  setProjectStoreReleaseSettings(stateDir, regB.slug, { mode: "on-request" });

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const sentMessages: Array<{ agentId: string; text: string }> = [];
  const createdPrompts: Array<{ title?: string; prompt?: string }> = [];
  const fakeDaemon = {
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              id: "sup-prod-1",
              provider: "pi/zcode/glm-5.3",
              title: "Supervisor (Factory)",
              status: "idle",
              model: "glm-5.3",
              labels: { seat: "supervisor", project: regA.slug, product: "acme" },
              archivedAt: null,
              requiresAttention: false,
              attentionReason: null,
              updatedAt: new Date().toISOString(),
              cwd: repoA,
            },
          },
          {
            agent: {
              id: "lead-a-1",
              provider: "pi/zcode/glm-5.3",
              title: "Lead (Factory)",
              status: "idle",
              model: "glm-5.3",
              labels: { seat: "lead", project: regA.slug },
              archivedAt: null,
              requiresAttention: false,
              attentionReason: null,
              updatedAt: new Date().toISOString(),
              cwd: repoA,
            },
          },
          {
            agent: {
              id: "lead-b-1",
              provider: "pi/zcode/glm-5.3",
              title: "Lead (Factory)",
              status: "idle",
              model: "glm-5.3",
              labels: { seat: "lead", project: regB.slug },
              archivedAt: null,
              requiresAttention: false,
              attentionReason: null,
              updatedAt: new Date().toISOString(),
              cwd: repoB,
            },
          },
        ],
      }),
      create: async (args: { title?: string; prompt?: string }) => {
        createdPrompts.push(args);
        return { id: "unused-created" };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sentMessages.push({ agentId: id, text });
        },
        archive: async () => ({ archivedAt: new Date().toISOString() }),
        timeline: { read: async () => ({ entries: [] }) },
      }),
    },
  };

  let productService!: ReturnType<typeof createProductService>;
  type ProductServiceType = ReturnType<typeof createProductService>;
  const leadMail = createLeadMailRuntime({
    factory,
    registry,
    stateDir,
    home,
    daemon: () => fakeDaemon as never,
    ensureLead: async ({ projectRoot }) => {
      const slug = realpathSync(projectRoot) === repoA ? regA.slug : regB.slug;
      return {
        ok: true,
        agentId: slug === regA.slug ? "lead-a-1" : "lead-b-1",
        created: false,
        projectRoot,
        slug,
      };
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
  productService = createProductService({
    stateDir,
    home,
    daemon: () => fakeDaemon as never,
    pumpProductSupervisor: (slug) => leadMail.pumpProductSupervisor(slug),
    pumpProjectLead: (slug) => leadMail.pumpProjectLead(slug),
  });
  await productService.createProduct({
    slug: "acme",
    name: "Acme Product",
    primaryProject: regA.slug,
    members: [
      { project: regA.slug, role: "backend", contractPaths: ["contracts/**"] },
      { project: regB.slug, role: "mobile", dependsOn: [regA.slug], contractPaths: ["shared/**"] },
    ],
  });

  const spool = startSpool(stateDir, factory, {
    home,
    registry,
    daemon: fakeDaemon as never,
    productService,
    leadDispatch: (req) => leadMail.dispatchLead(req),
    supervisorDispatch: (req) => leadMail.dispatchSupervisor(req),
    supervisorReport: (req) => leadMail.reportSupervisor(req),
  });
  t.after(async () => {
    await spool.stop();
    registry.stop();
  });

  const cors = new CorrelationRegistry(stateDir);
  const supCor = cors.issue({ role: "supervisor", projectSlug: regA.slug, projectRoot: repoA, agentId: "sup-prod-1" });
  const leadACor = cors.issue({ role: "lead", projectSlug: regA.slug, projectRoot: repoA, agentId: "lead-a-1" });
  const leadBCor = cors.issue({ role: "lead", projectSlug: regB.slug, projectRoot: repoB, agentId: "lead-b-1" });
  const agentBCor = cors.issue({ role: "agent", projectSlug: regB.slug, projectRoot: repoB, task: "MOB-1" });

  // 1. Supervisor dispatch edge cases + waitFor queueing
  const supResponses = await runMcpSession({
    args: ["--home", home, "--state-dir", stateDir, "--correlation", supCor.correlationId],
    cwd: repoA,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      // Missing target in N=2 -> project-required
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "supervisor_dispatch_lead", arguments: { message: "Do work" } } },
      // External project C -> cross-project-refused
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "supervisor_dispatch_lead", arguments: { workspace: repoC, message: "Hack outsider" } } },
      // storeRelease targeting non-mobile member A -> store-release-disabled
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "supervisor_dispatch_lead", arguments: { project: regA.slug, message: "Store", storeRelease: { target: "staging" } } } },
      // Valid upstream dispatch to A with explicit dispatchId
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "supervisor_dispatch_lead", arguments: { project: regA.slug, dispatchId: "dsp_api_1", message: "@review schema Review v2 schema" } } },
      // Valid downstream dispatch to B waiting on dsp_api_1 (with storeRelease on mobile B)
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "supervisor_dispatch_lead", arguments: { project: regB.slug, dispatchId: "dsp_mob_1", waitFor: ["dsp_api_1"], message: "Consume v2 schema", storeRelease: { target: "staging" } } } },
      // Inspect omitted workspace -> whole-Product summary; explicit member B -> single member
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "supervisor_inspect_factory", arguments: {} } },
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "supervisor_inspect_factory", arguments: { workspace: repoB } } },
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "supervisor_inspect_factory", arguments: { workspace: repoC } } },
      // Setup set_product_member_contract -> Tier 2 proposal
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "supervisor_setup_factory", arguments: { reason: "Expose docs", actions: [{ kind: "set_product_member_contract", project: regA.slug, contractPaths: ["contracts/**", "docs/**"] }] } } },
    ],
  });

  const textOf = (idx: number) => (supResponses[idx].result as { isError?: boolean; content: Array<{ text: string }> });
  assert.equal(textOf(1).isError, true);
  assert.match(textOf(1).content[0].text, /project-required/);
  assert.equal(textOf(2).isError, true);
  assert.match(textOf(2).content[0].text, /cross-project-refused/);
  assert.equal(textOf(3).isError, true);
  assert.match(textOf(3).content[0].text, /store-release-disabled/);
  assert.equal(textOf(4).isError, undefined);
  assert.match(textOf(4).content[0].text, /dispatchId=dsp_api_1/);
  assert.equal(textOf(5).isError, undefined);
  assert.match(textOf(5).content[0].text, /held in Product "acme" waiting on upstream \(dsp_api_1\)/);

  assert.equal(textOf(6).isError, undefined, textOf(6).content[0].text);
  const prodInspect = JSON.parse(textOf(6).content[0].text);
  assert.equal(prodInspect.product.slug, "acme");
  assert.equal(prodInspect.members.length, 2);

  const memberBInspect = JSON.parse(textOf(7).content[0].text);
  assert.equal(memberBInspect.isMobile, true);
  assert.equal(memberBInspect.storeRelease.mode, "on-request");

  assert.equal(textOf(8).isError, true);
  assert.match(textOf(8).content[0].text, /cross-project-refused/);

  assert.equal(textOf(9).isError, undefined);
  assert.ok(readSetupProposal(stateDir, regA.slug) !== undefined);

  // Before upstream settles, B's mailbox has nothing queued for dsp_mob_1
  assert.equal(readLeadMailbox(join(stateDir, "projects", regB.slug, "mailbox.jsonl")).queued.length, 0);

  // 2. Lead A reports completion with contractDigest -> releases dsp_mob_1 with digest header
  const reportRes = await runMcpSession({
    args: ["--home", home, "--state-dir", stateDir, "--correlation", leadACor.correlationId],
    cwd: repoA,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "lead_report_to_supervisor",
          arguments: {
            message: "v2 schema shipped",
            dispatchId: "dsp_api_1",
            revision: readDispatchDeps(stateDir, "acme").dispatches.dsp_api_1!.mailId,
            proofs: [{ id: "schema", verification: "Inspected the updated contract and confirmed the expected schema." }],
            outcome: "complete",
            contractDigest: {
              summary: "Added /v2/items",
              contractFiles: ["contracts/schema.json"],
              exports: ["GET /v2/items"],
            },
          },
        },
      },
    ],
  });
  assert.equal((reportRes[1].result as { isError?: boolean }).isError, undefined);

  const depsAfter = readDispatchDeps(stateDir, "acme");
  assert.equal(depsAfter.dispatches.dsp_api_1?.status, "satisfied");
  assert.equal(depsAfter.dispatches.dsp_mob_1?.status, "dispatched");
  const mailB = readLeadMailbox(join(stateDir, "projects", regB.slug, "mailbox.jsonl"));
  const sentToB = sentMessages.filter((m) => m.agentId === "lead-b-1");
  const textToB = mailB.queued[0]?.text ?? sentToB.map((m) => m.text).join("\n");
  assert.match(textToB, /## Contract Handoff Digest/);
  assert.match(textToB, /Added \/v2\/items/);

  // 3. Peer on B calls linked_list_files & linked_read_file (and secrets/.env/undeclared paths are blocked)
  const peerLinked = await runMcpSession({
    args: ["--home", home, "--state-dir", stateDir, "--correlation", agentBCor.correlationId],
    cwd: repoB,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "linked_list_files", arguments: { project: regA.slug } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "linked_read_file", arguments: { project: regA.slug, path: "contracts/schema.json" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "linked_read_file", arguments: { project: regA.slug, path: ".env" } } },
    ],
  });
  const listData = JSON.parse((peerLinked[1].result as { content: Array<{ text: string }> }).content[0].text);
  assert.deepEqual(listData.files.map((f: { path: string }) => f.path), ["contracts/schema.json"]);
  const readData = JSON.parse((peerLinked[2].result as { content: Array<{ text: string }> }).content[0].text);
  assert.match(readData.content, /\/v2\/items/);
  assert.equal((peerLinked[3].result as { isError?: boolean }).isError, true);

  // 4. supervisor_read_ledger({ workspace: repoB }) reads B's ledger, while repoC is refused;
  //    and lead_dispatch_agent + driver.mjs renderBrief include ## Linked Projects without productSlug leak
  const bFactory = registry.factoryForProject(regB.slug);
  bFactory.setContract({
    task: "MOB-1",
    workspace: repoB,
    gate: `${process.execPath} -e "process.exit(0)"`,
    description: brief4("Implement mobile client against v2 items schema"),
    scope: ["shared/**"],
    by: "lead",
    seat: "lead",
  });

  const ledgerAndSpawn = await runMcpSession({
    args: ["--home", home, "--state-dir", stateDir, "--correlation", supCor.correlationId],
    cwd: repoA,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "supervisor_read_ledger", arguments: { workspace: repoB } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "supervisor_read_ledger", arguments: { workspace: repoC } } },
    ],
  });
  assert.match((ledgerAndSpawn[1].result as { content: Array<{ text: string }> }).content[0].text, /MOB-1/);
  assert.equal((ledgerAndSpawn[2].result as { isError?: boolean }).isError, true);
  assert.match((ledgerAndSpawn[2].result as { content: Array<{ text: string }> }).content[0].text, /cross-project-refused/);

  const leadSpawnRes = await runMcpSession({
    args: ["--home", home, "--state-dir", stateDir, "--correlation", leadBCor.correlationId],
    cwd: repoB,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["MOB-1"] } } },
    ],
  });
  assert.equal((leadSpawnRes[1].result as { isError?: boolean }).isError, undefined);
  const peerPromptSent = createdPrompts.find((c) => (c.prompt ?? "").includes("MOB-1"))?.prompt ?? "";
  assert.doesNotMatch(peerPromptSent, /## Linked Projects \(Read-Only Contracts\)/);
  assert.doesNotMatch(peerPromptSent, /productSlug|Acme Product|waitFor|dispatchId/);

  const driverBrief = (renderBrief as (...args: unknown[]) => string)(
    "MOB-1",
    process.env.PATH ?? "",
    brief4("Consume v2 schema"),
    undefined,
    "factory/MOB-1",
    "engineer",
    undefined,
    [{ slug: regA.slug, role: "backend", dependsOn: [], root: repoA, headSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoA, encoding: "utf8" }).trim(), contractPaths: ["contracts/**"], isPrimary: true }],
  );
  assert.match(driverBrief, /## Linked Projects \(Read-Only Contracts\)/);
  assert.match(driverBrief, /contracts\/\*\*/);
  assert.doesNotMatch(driverBrief, /productSlug|waitFor/);
});
