import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CorrelationRegistry } from "../plugin/server/core/correlations.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { ensureProjectRegistered } from "../plugin/server/core/project.ts";
import { setProjectStoreReleaseSettings } from "../plugin/server/core/project-settings.ts";
import { createLeadMailRuntime } from "../plugin/server/lead-mailbox.ts";
import { createProductService } from "../plugin/server/product-service.ts";
import { createFactoryRegistry } from "../plugin/server/projects.ts";
import { handleSpoolRequest, startSpool } from "../plugin/server/spool.ts";
import { renderBrief } from "../plugin/bin/driver.mjs";
import { buildBridgePeerPrompt, buildDriverPeerPrompt } from "../src/peer-prompt.ts";
import { ROLE_PROMPT_BYTE_BUDGETS, renderRoleContract } from "../src/roles-contract.ts";
import {
  collectVaultProductsIntoRuntime,
  hydrateVaultProductsFromRuntime,
  parseVaultManifest,
  resolveVaultProductMemberIdentity,
  VAULT_PRODUCTS_FILE,
  writeProductRegistration,
} from "../src/index.ts";
import { disposeDir, factoryErrorCode, gitCommitAll, makeTempDir, repoRoot } from "./helpers.ts";

const BRIDGE_BIN = resolve(import.meta.dirname, "../plugin/bin/bridge.mjs");
const OWNER_CLI = join(repoRoot, "plugin", "bin", "factory.mjs");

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
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  gitCommitAll(root);
  return realpathSync(root);
}

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [OWNER_CLI, ...args], {
      env: { ...process.env, ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
  });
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

function setupTwoMemberSpool(
  t: TestContext,
  dir: string,
  options: { enableMobileStoreRelease?: boolean } = {},
) {
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const repoA = initGitRepo(dir, "backend", {
    "contracts/schema.json": '{"version":1}\n',
  });
  const repoB = initGitRepo(dir, "mobile", {
    "android/app/build.gradle": "android {}\n",
    "src/client.ts": "export const v = 1;\n",
    ...(options.enableMobileStoreRelease
      ? {
          ".store-release/manifest.json": JSON.stringify(
            { appKey: "acme-mob", bundleId: "com.acme.mob" },
            null,
            2,
          ),
        }
      : {}),
  });
  const repoC = initGitRepo(dir, "outsider", { "README.md": "# outsider\n" });

  const regA = ensureProjectRegistered(stateDir, repoA);
  const regB = ensureProjectRegistered(stateDir, repoB);
  const regC = ensureProjectRegistered(stateDir, repoC);
  assert.ok(regA.ok && regB.ok && regC.ok);
  if (options.enableMobileStoreRelease) {
    setProjectStoreReleaseSettings(stateDir, regB.slug, { mode: "on-request" });
  }

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const fakeDaemon = {
    agents: {
      list: async () => ({ entries: [] }),
      create: async () => ({ id: "unused" }),
      ref: () => ({
        send: async () => {},
        archive: async () => ({ archivedAt: null }),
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
      queueOrReadyLeadDispatch: (i: Parameters<ProductServiceType["queueOrReadyLeadDispatch"]>[0]) =>
        productService.queueOrReadyLeadDispatch(i),
      handleSupervisorReport: (i: Parameters<ProductServiceType["handleSupervisorReport"]>[0]) =>
        productService.handleSupervisorReport(i),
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

  return {
    home,
    stateDir,
    repoA,
    repoB,
    repoC,
    regA,
    regB,
    regC,
    factory,
    registry,
    productService,
  };
}

function toolText(msg: Record<string, unknown>): string {
  const result = msg.result as { content?: Array<{ text?: string }> } | undefined;
  return result?.content?.[0]?.text ?? "";
}

function toolIsError(msg: Record<string, unknown>): boolean {
  const result = msg.result as { isError?: boolean } | undefined;
  return result?.isError === true;
}

test("challenger Bug 1: cross-repo lead_set_contract is refused with cross-project-refused", async (t) => {
  const dir = makeTempDir("challenger-bug1-");
  disposeDir(t, dir);
  const env = setupTwoMemberSpool(t, dir);

  await env.productService.createProduct({
    slug: "acme",
    name: "Acme Product",
    primaryProject: env.regA.slug,
    members: [
      { project: env.regA.slug, role: "backend", contractPaths: ["contracts/**"] },
      { project: env.regB.slug, role: "mobile", dependsOn: [env.regA.slug], contractPaths: ["src/**"] },
    ],
  });

  const cors = new CorrelationRegistry(env.stateDir);
  const leadACor = cors.issue({
    role: "lead",
    projectSlug: env.regA.slug,
    projectRoot: env.repoA,
    agentId: "lead-a-1",
  });

  const responses = await runMcpSession({
    args: ["--home", env.home, "--state-dir", env.stateDir, "--correlation", leadACor.correlationId],
    cwd: env.repoA,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "lead_set_contract",
          arguments: {
            task: "T-CROSS-B",
            workspace: env.repoB,
            description: brief4("Cross-repo contract attempt from Lead A into sibling mobile repo"),
            paths: ["src/client.ts"],
            gate: "test -f src/client.ts",
          },
        },
      },
    ],
  });

  const reply = responses[1]!;
  assert.equal(toolIsError(reply), true, `Lead A setting contract in sibling repoB must fail closed, got: ${toolText(reply)}`);
  assert.match(toolText(reply), /cross-project-refused/i);
});

test("challenger Bug 2: factory product create honors positional <slug> over --name and parses --member colon/comma grammar", async (t) => {
  const dir = makeTempDir("challenger-bug2-");
  disposeDir(t, dir);
  const { home, repoA, repoB, regA, regB } = setupTwoMemberSpool(t, dir);

  // Positional <slug> must remain the product slug even when --name is provided
  const createdWithName = await runCli([
    "--home",
    home,
    "product",
    "create",
    "acme-slug",
    "--name",
    "Acme Display Name",
    "--primary",
    regA.slug,
    "--json",
  ]);
  assert.equal(createdWithName.status, 0, createdWithName.stderr);
  const parsedA = JSON.parse(createdWithName.stdout) as { product: { slug: string; name: string } };
  assert.equal(parsedA.product.slug, "acme-slug");
  assert.equal(parsedA.product.name, "Acme Display Name");

  // Delete first Product so regA.slug is free for the next create assertion
  const deletedFirst = await runCli(["--home", home, "product", "delete", "acme-slug", "--json"]);
  assert.equal(deletedFirst.status, 0, deletedFirst.stderr);

  // --member <dir|slug>[:<role>[:<p1,p2>[:<dep1,dep2>]]] grammar from SPEC §2.10
  const createdWithMemberGrammar = await runCli([
    "--home",
    home,
    "product",
    "create",
    "acme-grammar",
    "--primary",
    regA.slug,
    "--member",
    `${regB.slug}:mobile:src/,docs/:${regA.slug}`,
    "--json",
  ]);
  assert.equal(createdWithMemberGrammar.status, 0, createdWithMemberGrammar.stderr);
  const parsedB = JSON.parse(createdWithMemberGrammar.stdout) as {
    product: {
      slug: string;
      members: Array<{ slug: string; role?: string; contractPaths: string[]; dependsOn: string[] }>;
    };
  };
  const memberB = parsedB.product.members.find((m) => m.slug === regB.slug);
  assert.ok(memberB, "member B must be registered on product");
  assert.equal(memberB.role, "mobile");
  assert.deepEqual(memberB.contractPaths, ["src", "docs"]);
  assert.deepEqual(memberB.dependsOn, [regA.slug]);
});

test("challenger Bug 3: factory product CLI resolves symlinked directory paths for --primary, --member, and --project", async (t) => {
  const dir = makeTempDir("challenger-bug3-");
  disposeDir(t, dir);
  const { home, repoA, repoB, regA, regB } = setupTwoMemberSpool(t, dir);

  const symA = join(dir, "sym-backend");
  const symB = join(dir, "sym-mobile");
  symlinkSync(repoA, symA);
  symlinkSync(repoB, symB);

  const created = await runCli([
    "--home",
    home,
    "product",
    "create",
    "sym-prod",
    "--primary",
    symA,
    "--json",
  ]);
  assert.equal(created.status, 0, `symlink --primary must resolve cleanly, stderr=${created.stderr}`);
  const createdJson = JSON.parse(created.stdout) as { product: { primaryProject: string } };
  assert.equal(createdJson.product.primaryProject, regA.slug);

  const added = await runCli([
    "--home",
    home,
    "product",
    "add-member",
    "sym-prod",
    "--project",
    symB,
    "--role",
    "mobile",
    "--json",
  ]);
  assert.equal(added.status, 0, `symlink --project must resolve cleanly, stderr=${added.stderr}`);
});

test("challenger Bug 4: supervisor_read_ledger with symlinked sibling workspace returns sibling tasks", async (t) => {
  const dir = makeTempDir("challenger-bug4-");
  disposeDir(t, dir);
  const env = setupTwoMemberSpool(t, dir);

  await env.productService.createProduct({
    slug: "acme",
    name: "Acme Product",
    primaryProject: env.regA.slug,
    members: [
      { project: env.regA.slug, role: "backend", contractPaths: ["contracts/**"] },
      { project: env.regB.slug, role: "mobile", dependsOn: [env.regA.slug], contractPaths: ["src/**"] },
    ],
  });

  const cors = new CorrelationRegistry(env.stateDir);
  const supCor = cors.issue({
    role: "supervisor",
    projectSlug: env.regA.slug,
    projectRoot: env.repoA,
    agentId: "sup-prod-1",
  });
  const leadBCor = cors.issue({
    role: "lead",
    projectSlug: env.regB.slug,
    projectRoot: env.repoB,
    agentId: "lead-b-1",
  });

  const setContractRes = await runMcpSession({
    args: ["--home", env.home, "--state-dir", env.stateDir, "--correlation", leadBCor.correlationId],
    cwd: env.repoB,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "lead_set_contract",
          arguments: {
            task: "MOB-99",
            description: brief4("Implement mobile client"),
            paths: ["src/client.ts"],
            gate: "test -f src/client.ts",
          },
        },
      },
    ],
  });
  assert.equal(toolIsError(setContractRes[1]!), false, toolText(setContractRes[1]!));

  const symB = join(dir, "sym-mobile-ws");
  symlinkSync(env.repoB, symB);

  const ledgerRes = await runMcpSession({
    args: ["--home", env.home, "--state-dir", env.stateDir, "--correlation", supCor.correlationId],
    cwd: env.repoA,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "supervisor_read_ledger",
          arguments: { workspace: symB },
        },
      },
    ],
  });

  assert.equal(toolIsError(ledgerRes[1]!), false, toolText(ledgerRes[1]!));
  assert.match(toolText(ledgerRes[1]!), /MOB-99/);
});

test("challenger Bug 5: supervisor_record_store_note(target:'app') in mixed-mobile Product does not write under non-mobile backend slug", async (t) => {
  const dir = makeTempDir("challenger-bug5-");
  disposeDir(t, dir);
  const env = setupTwoMemberSpool(t, dir, { enableMobileStoreRelease: true });

  await env.productService.createProduct({
    slug: "acme",
    name: "Acme Product",
    primaryProject: env.regA.slug,
    members: [
      { project: env.regA.slug, role: "backend", contractPaths: ["contracts/**"] },
      { project: env.regB.slug, role: "mobile", dependsOn: [env.regA.slug], contractPaths: ["src/**"] },
    ],
  });

  const cors = new CorrelationRegistry(env.stateDir);
  const supCor = cors.issue({
    role: "supervisor",
    projectSlug: env.regA.slug,
    projectRoot: env.repoA,
    agentId: "sup-prod-1",
  });

  const res = await runMcpSession({
    args: ["--home", env.home, "--state-dir", env.stateDir, "--correlation", supCor.correlationId],
    cwd: env.repoA,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "supervisor_record_store_note",
          arguments: {
            target: "app",
            content: "# Mobile release notes\n",
            sync: false,
          },
        },
      },
    ],
  });

  const backendAppCard = join(env.home, "vault-runtime", "store-memory", "apps", `${env.regA.slug}.md`);
  assert.equal(
    existsSync(backendAppCard),
    false,
    `supervisor_record_store_note(target:'app') must not write an app notebook under non-mobile backend slug ${env.regA.slug}; got: ${toolText(res[1]!)}`,
  );
});

test("challenger invariant: 12-cell tools/list matrix, inspect_factory boundaries, agent/unbound fail-closed, and Peer prompt budgets/blindness", async (t) => {
  const dir = makeTempDir("challenger-inv-mcp-");
  disposeDir(t, dir);
  const env = setupTwoMemberSpool(t, dir, { enableMobileStoreRelease: true });

  const cors = new CorrelationRegistry(env.stateDir);
  const supCor = cors.issue({ role: "supervisor", projectSlug: env.regA.slug, projectRoot: env.repoA, agentId: "sup-1" });
  const leadACor = cors.issue({ role: "lead", projectSlug: env.regA.slug, projectRoot: env.repoA, agentId: "lead-a-1" });
  const agentACor = cors.issue({ role: "agent", projectSlug: env.regA.slug, projectRoot: env.repoA, task: "T-1" });

  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (key.startsWith("PASEO_FACTORY_")) delete cleanEnv[key];
  }

  const listToolsFor = async (corId?: string) => {
    const res = await runMcpSession({
      args: ["--home", env.home, "--state-dir", env.stateDir, ...(corId ? ["--correlation", corId] : [])],
      env: cleanEnv,
      cwd: env.repoA,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    return (res[1]!.result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> }).tools;
  };

  // Standalone (N=1, no Product)
  for (const [role, corId] of [
    ["supervisor", supCor.correlationId],
    ["lead", leadACor.correlationId],
    ["agent", agentACor.correlationId],
    ["unbound", undefined],
  ] as const) {
    const tools = await listToolsFor(corId);
    const names = tools.map((x) => x.name);
    if (role === "unbound") {
      assert.deepEqual(names, ["factory_dispatch_supervisor", "factory_status"]);
    } else {
      assert.equal(names.includes("linked_list_files"), false);
      assert.equal(names.includes("linked_read_file"), false);
      if (role === "supervisor") {
        const supSetup = tools.find((x) => x.name === "supervisor_setup_factory");
        assert.ok(supSetup);
        const actions = supSetup.inputSchema.properties.actions as {
          items?: { properties?: { kind?: { enum?: string[] } } };
        };
        assert.equal(actions.items?.properties?.kind?.enum?.includes("set_product_member_contract"), false);
      }
    }
  }

  // 1-member Product
  await env.productService.createProduct({
    slug: "acme",
    name: "Acme Product",
    primaryProject: env.regA.slug,
    members: [{ project: env.regA.slug, role: "backend", contractPaths: ["contracts/**"] }],
  });
  for (const [role, corId] of [
    ["supervisor", supCor.correlationId],
    ["lead", leadACor.correlationId],
    ["agent", agentACor.correlationId],
    ["unbound", undefined],
  ] as const) {
    const tools = await listToolsFor(corId);
    const names = tools.map((x) => x.name);
    if (role === "unbound") {
      assert.deepEqual(names, ["factory_dispatch_supervisor", "factory_status"]);
    } else {
      assert.equal(names.includes("linked_list_files"), false);
      assert.equal(names.includes("linked_read_file"), false);
      if (role === "supervisor") {
        const supSetup = tools.find((x) => x.name === "supervisor_setup_factory");
        assert.ok(supSetup);
        const actions = supSetup.inputSchema.properties.actions as {
          items?: { properties?: { kind?: { enum?: string[] } } };
        };
        assert.equal(actions.items?.properties?.kind?.enum?.includes("set_product_member_contract"), true);
      }
    }
  }

  // >=2-member Product
  await env.productService.addProductMember({
    product: "acme",
    project: env.regB.slug,
    role: "mobile",
    dependsOn: [env.regA.slug],
    contractPaths: ["src/**"],
  });
  for (const [role, corId] of [
    ["supervisor", supCor.correlationId],
    ["lead", leadACor.correlationId],
    ["agent", agentACor.correlationId],
    ["unbound", undefined],
  ] as const) {
    const tools = await listToolsFor(corId);
    const names = tools.map((x) => x.name);
    if (role === "unbound") {
      assert.deepEqual(names, ["factory_dispatch_supervisor", "factory_status"]);
    } else {
      assert.equal(names.includes("linked_list_files"), true, `${role} in N=2 must expose linked_list_files`);
      assert.equal(names.includes("linked_read_file"), true, `${role} in N=2 must expose linked_read_file`);
    }
  }

  // supervisor_inspect_factory boundaries
  const inspectRes = await runMcpSession({
    args: ["--home", env.home, "--state-dir", env.stateDir, "--correlation", supCor.correlationId],
    cwd: env.repoA,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "supervisor_inspect_factory", arguments: {} } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "supervisor_inspect_factory", arguments: { workspace: env.repoB } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "supervisor_inspect_factory", arguments: { workspace: env.repoC } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "supervisor_inspect_factory", arguments: { workspace: join(dir, "missing") } } },
    ],
  });
  assert.equal(toolIsError(inspectRes[1]!), false);
  const wholeProduct = JSON.parse(toolText(inspectRes[1]!)) as { product?: { slug: string } };
  assert.equal(wholeProduct.product?.slug, "acme");
  assert.equal(toolIsError(inspectRes[2]!), false);
  const memberSnap = JSON.parse(toolText(inspectRes[2]!)) as {
    isMobile?: boolean;
    storeRelease?: { mode?: string };
  };
  assert.equal(memberSnap.isMobile, true);
  assert.equal(memberSnap.storeRelease?.mode, "on-request");
  assert.equal(toolIsError(inspectRes[3]!), true);
  assert.match(toolText(inspectRes[3]!), /cross-project-refused/);
  assert.equal(toolIsError(inspectRes[4]!), true);
  assert.match(toolText(inspectRes[4]!), /unknown-project/);

  // agent fail-closed on MCP + Spool mutators
  const agentCallRes = await runMcpSession({
    args: ["--home", env.home, "--state-dir", env.stateDir, "--correlation", agentACor.correlationId],
    cwd: env.repoA,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "linked_read_file", arguments: { project: env.regB.slug, path: "src/client.ts" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "supervisor_dispatch_lead", arguments: { project: env.regB.slug, message: "nope" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "product_create", arguments: { slug: "hack", primaryProject: env.regA.slug } } },
    ],
  });
  assert.equal(toolIsError(agentCallRes[1]!), false);
  assert.match(toolText(agentCallRes[1]!), /export const v = 1/);
  assert.equal(toolIsError(agentCallRes[2]!), true);
  assert.equal(toolIsError(agentCallRes[3]!), true);

  for (const [kind, extra] of [
    ["product_create", { slug: "hack", primaryProject: env.regA.slug }],
    ["supervisor_dispatch", { message: "nope" }],
    ["factory_setup", { workspace: env.repoA }],
  ] as const) {
    const spoolRefusal = await handleSpoolRequest(
      env.factory,
      { id: `deny-${kind}`, kind, seat: "agent", ...extra } as never,
      { home: env.home, registry: env.registry, productService: env.productService },
    );
    assert.equal(spoolRefusal.ok, false);
  }
  const unboundRefusal = await handleSpoolRequest(
    env.factory,
    { id: "deny-unbound", kind: "linked_read", product: "acme", project: env.regB.slug, path: "src/client.ts", seat: "unbound" } as never,
    { home: env.home, registry: env.registry, productService: env.productService },
  );
  assert.equal(unboundRefusal.ok, false);

  // Peer prompts with linkedProjects stay SLP-blind & within UTF-8 byte budgets
  const headShaA = execFileSync("git", ["rev-parse", "HEAD"], { cwd: env.repoA, encoding: "utf8" }).trim();
  const linkedProjects = [
    {
      slug: env.regA.slug,
      role: "backend",
      dependsOn: [],
      root: env.repoA,
      headSha: headShaA,
      contractPaths: ["contracts/**"],
      isPrimary: true,
    },
  ];
  const forbidden = [
    /\bOwner\b/,
    /\bSupervisor\b/,
    /\bDriver\b/,
    /Factory CLI/i,
    /factory --help/i,
    /GateQueue/i,
    /Gate queue/i,
    /paseo-factory verification loop/i,
    /agent_escalate_blocker/,
  ];
  for (const disposition of ["engineer", "scout", "architect", "reviewer"] as const) {
    const driverPrompt = buildDriverPeerPrompt({
      task: "T-2",
      pathValue: process.env.PATH ?? "",
      description: brief4("Implement linked client"),
      disposition,
      linkedProjects,
    });
    const bridgePrompt = buildBridgePeerPrompt({
      task: "T-2",
      description: brief4("Implement linked client"),
      disposition,
      linkedProjects,
    });
    const briefRendered = (renderBrief as (...args: unknown[]) => string)(
      "T-2",
      process.env.PATH ?? "",
      brief4("Implement linked client"),
      undefined,
      "factory/T-2",
      disposition,
      undefined,
      linkedProjects,
    );
    for (const text of [driverPrompt, bridgePrompt, briefRendered]) {
      for (const rx of forbidden) assert.doesNotMatch(text, rx);
    }
  }
  const supBytes = Buffer.byteLength(
    renderRoleContract("supervisor", {
      project: { root: env.repoA, slug: env.regA.slug },
      storeRelease: { leadEnabled: true, supervisorTier: "full" },
    }),
    "utf8",
  );
  const leadBytes = Buffer.byteLength(
    renderRoleContract("lead", {
      project: { root: env.repoB, slug: env.regB.slug },
      storeRelease: { leadEnabled: true, supervisorTier: "full" },
    }),
    "utf8",
  );
  const agentBytes = Buffer.byteLength(
    renderRoleContract("agent", { project: { root: env.repoB, slug: env.regB.slug }, task: "T-2" }),
    "utf8",
  );
  assert.ok(supBytes <= ROLE_PROMPT_BYTE_BUDGETS.supervisor, `supervisor bytes ${supBytes} > ${ROLE_PROMPT_BYTE_BUDGETS.supervisor}`);
  assert.ok(leadBytes <= ROLE_PROMPT_BYTE_BUDGETS.lead, `lead bytes ${leadBytes} > ${ROLE_PROMPT_BYTE_BUDGETS.lead}`);
  assert.ok(agentBytes <= ROLE_PROMPT_BYTE_BUDGETS.agent, `agent bytes ${agentBytes} > ${ROLE_PROMPT_BYTE_BUDGETS.agent}`);
});

test("challenger invariant: CLI PASEO_FACTORY_SEAT=supervisor guard, invalid slugs, and Vault ambiguous basename / partial clone / manifest strictness", async (t) => {
  const dir = makeTempDir("challenger-inv-vault-");
  disposeDir(t, dir);
  const { home, regA } = setupTwoMemberSpool(t, dir);

  // Invalid slugs refused
  for (const badSlug of ["../evil", "__proto__", "a".repeat(65), "bad slug!"]) {
    const res = await runCli([
      "--home",
      home,
      "product",
      "create",
      "--name",
      "Acme",
      "--slug",
      badSlug,
      "--primary",
      regA.slug,
      "--json",
    ]);
    assert.equal(res.status, 2, `bad slug "${badSlug}" must fail`);
    assert.match(res.stderr, /invalid-product-slug/);
  }

  // Create valid product, then confirm supervisor seat refuses all CLI mutators while allowing read-only list/show
  const okCreate = await runCli(["--home", home, "product", "create", "acme-ok", "--primary", regA.slug, "--json"]);
  assert.equal(okCreate.status, 0, okCreate.stderr);

  for (const mutArgs of [
    ["--home", home, "product", "create", "acme-2", "--primary", regA.slug],
    ["--home", home, "product", "add-member", "acme-ok", "--project", regA.slug],
    ["--home", home, "product", "remove-member", "acme-ok", "--project", regA.slug],
    ["--home", home, "product", "set-contract", "acme-ok", "--project", regA.slug, "--paths", "src/"],
    ["--home", home, "product", "set-primary", "acme-ok", "--project", regA.slug],
    ["--home", home, "product", "delete", "acme-ok"],
    ["--home", home, "product", "cancel-dispatch", "acme-ok", "dsp_1"],
  ]) {
    const refused = await runCli(mutArgs, { PASEO_FACTORY_SEAT: "supervisor" });
    assert.equal(refused.status, 2, `${mutArgs.join(" ")} must refuse under supervisor seat`);
    assert.match(refused.stderr, /seat-cannot-mutate-product/);
  }
  const supList = await runCli(["--home", home, "product", "list", "--json"], { PASEO_FACTORY_SEAT: "supervisor" });
  assert.equal(supList.status, 0, supList.stderr);
  const supShow = await runCli(["--home", home, "product", "show", "acme-ok", "--json"], { PASEO_FACTORY_SEAT: "supervisor" });
  assert.equal(supShow.status, 0, supShow.stderr);

  // Vault ambiguous identical repoBasename without strong legs must return null (not guess)
  const dup1 = initGitRepo(join(dir, "org1"), "shared-name");
  const dup2 = initGitRepo(join(dir, "org2"), "shared-name");
  const resolvedDup = resolveVaultProductMemberIdentity(
    { repoBasename: "shared-name", slugHint: "shared-1" },
    [
      {
        slug: "shared-name-111111",
        root: dup1,
        registered: true,
        facts: {
          slug: "shared-name-111111",
          root: dup1,
          basename: "shared-name",
          originUrl: null,
          bundleId: null,
          packageName: null,
        },
      },
      {
        slug: "shared-name-222222",
        root: dup2,
        registered: true,
        facts: {
          slug: "shared-name-222222",
          root: dup2,
          basename: "shared-name",
          originUrl: null,
          bundleId: null,
          packageName: null,
        },
      },
    ],
  );
  assert.equal(resolvedDup, null, "ambiguous repoBasename without gitRemote/bundleId/packageName must return null");

  // Partial checkout: Product whose primaryProject is absent locally skips cleanly on hydrate and preserves remote entry on collect
  const partialHome = join(dir, "partial-home");
  const partialState = join(partialHome, "plugin-state", "paseo-factory");
  const localMobile = initGitRepo(dir, "partial-mobile");
  execFileSync("git", ["remote", "add", "origin", "https://github.com/org/partial-mobile.git"], { cwd: localMobile });
  const regMob = ensureProjectRegistered(partialState, localMobile);
  assert.ok(regMob.ok);

  const remoteProductsPayload = {
    schemaVersion: 1,
    products: [
      {
        slug: "partial-prod",
        name: "Partial Prod",
        primarySlugHint: "missing-backend-111111",
        members: [
          {
            identity: {
              slugHint: "missing-backend-111111",
              repoBasename: "missing-backend",
              gitRemote: "https://github.com/org/missing-backend.git",
            },
            role: "backend",
            dependsOnHints: [],
            contractPaths: ["api/"],
            contractPolicy: "read-only",
          },
          {
            identity: {
              slugHint: regMob.slug,
              repoBasename: "partial-mobile",
              gitRemote: "https://github.com/org/partial-mobile.git",
            },
            role: "mobile",
            dependsOnHints: ["missing-backend-111111"],
            contractPaths: ["src/"],
            contractPolicy: "read-only",
          },
        ],
        topologyRevision: 1,
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ],
  };
  mkdirSync(join(partialHome, "vault-runtime", "config"), { recursive: true });
  writeFileSync(
    join(partialHome, "vault-runtime", VAULT_PRODUCTS_FILE),
    JSON.stringify(remoteProductsPayload, null, 2) + "\n",
  );
  const hyd = hydrateVaultProductsFromRuntime(partialHome);
  assert.deepEqual(hyd.skippedProducts, ["partial-prod"]);

  writeProductRegistration(partialState, {
    schemaVersion: 1,
    slug: "local-prod",
    name: "Local Prod",
    primaryProject: regMob.slug,
    members: [{ slug: regMob.slug, role: "mobile", dependsOn: [], contractPaths: [], contractPolicy: "read-only" }],
    topologyRevision: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const col = collectVaultProductsIntoRuntime(partialHome);
  assert.ok(col.length >= 2, "remote unmaterialized product must be preserved alongside local product");

  // parseVaultManifest strict schema compatibility
  assert.throws(() => parseVaultManifest("[]"), factoryErrorCode("corrupted-vault-manifest"));
  assert.throws(() => parseVaultManifest('{"__proto__":{}}'), factoryErrorCode("corrupted-vault-manifest"));
  assert.throws(() => parseVaultManifest('{"products":[]}'), factoryErrorCode("corrupted-vault-manifest"));
});
