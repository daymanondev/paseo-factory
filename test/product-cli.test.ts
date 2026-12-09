import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import { ensureProjectRegistered } from "../plugin/server/core/project.ts";
import { readProductRegistration } from "../plugin/server/core/products.ts";
import { queueOrReadyProductDispatch, readDispatchDeps } from "../plugin/server/core/product-dispatch-deps.ts";
import { createProductService } from "../plugin/server/product-service.ts";
import { createFactoryRegistry } from "../plugin/server/projects.ts";
import { handleSpoolRequest, startSpool } from "../plugin/server/spool.ts";
import { disposeDir, gitCommitAll, makeTempDir, repoRoot } from "./helpers.ts";

const ownerCli = join(repoRoot, "plugin", "bin", "factory.mjs");

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ownerCli, ...args], {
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
      resolve({ status, stdout, stderr });
    });
  });
}

function initProjectRepo(dir: string, name: string): { root: string } {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), `# ${name}\n`);
  gitCommitAll(root);
  return { root: realpathSync(root) };
}

test("factory product CLI manages full Product lifecycle and enforces Owner-only mutations", async (t) => {
  const dir = makeTempDir("product-cli-");
  disposeDir(t, dir);
  const home = join(dir, "home");
  const stateDir = join(home, "plugin-state", "paseo-factory");

  const repoA = initProjectRepo(dir, "backend");
  const repoB = initProjectRepo(dir, "mobile");
  const repoC = initProjectRepo(dir, "web");

  const regA = ensureProjectRegistered(stateDir, repoA.root);
  const regB = ensureProjectRegistered(stateDir, repoB.root);
  const regC = ensureProjectRegistered(stateDir, repoC.root);
  assert.ok(regA.ok && regB.ok && regC.ok);

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const productService = createProductService({ stateDir, home });
  const spool = startSpool(stateDir, factory, {
    home,
    registry,
    productService,
  });
  t.after(() => spool.stop());

  // 1. Create Product via CLI (--json)
  const created = await runCli([
    "--home",
    home,
    "product",
    "create",
    "--name",
    "Acme Suite",
    "--slug",
    "acme-suite",
    "--primary",
    regA.slug,
    "--member",
    regB.slug,
    "--json",
  ]);
  assert.equal(created.status, 0, created.stderr);
  const createdJson = JSON.parse(created.stdout);
  assert.equal(createdJson.ok, true);
  assert.equal(createdJson.product.slug, "acme-suite");
  assert.equal(createdJson.product.primaryProject, regA.slug);
  assert.equal(createdJson.product.members.length, 2);

  // 2. Local list & show work without needing spool mutations
  const listed = await runCli(["--home", home, "product", "list", "--json"]);
  assert.equal(listed.status, 0, listed.stderr);
  const listedJson = JSON.parse(listed.stdout);
  assert.equal(listedJson.products.length, 1);
  assert.equal(listedJson.products[0].slug, "acme-suite");

  const shown = await runCli(["--home", home, "product", "show", "acme-suite", "--json"]);
  assert.equal(shown.status, 0, shown.stderr);
  const shownJson = JSON.parse(shown.stdout);
  assert.equal(shownJson.product.slug, "acme-suite");

  // 3. Add third member with contract fields
  const added = await runCli([
    "--home",
    home,
    "product",
    "add-member",
    "acme-suite",
    "--project",
    regC.slug,
    "--role",
    "web-client",
    "--depends-on",
    regA.slug,
    "--contract",
    "docs/api.md,src/types/",
    "--json",
  ]);
  assert.equal(added.status, 0, added.stderr);
  const addedJson = JSON.parse(added.stdout);
  const memberC = addedJson.product.members.find((m: { slug: string }) => m.slug === regC.slug);
  assert.equal(memberC.role, "web-client");
  assert.deepEqual(memberC.dependsOn, [regA.slug]);
  assert.deepEqual(memberC.contractPaths, ["docs/api.md", "src/types"]);

  // 4. Update member contract via set-contract
  const updatedContract = await runCli([
    "--home",
    home,
    "product",
    "set-contract",
    "acme-suite",
    "--project",
    regB.slug,
    "--role",
    "ios-android",
    "--depends-on",
    regA.slug,
    "--paths",
    "shared/",
    "--json",
  ]);
  assert.equal(updatedContract.status, 0, updatedContract.stderr);
  const memberB = JSON.parse(updatedContract.stdout).product.members.find((m: { slug: string }) => m.slug === regB.slug);
  assert.equal(memberB.role, "ios-android");
  assert.deepEqual(memberB.dependsOn, [regA.slug]);
  assert.deepEqual(memberB.contractPaths, ["shared"]);

  // 5. Switch primary member via set-primary
  const switched = await runCli([
    "--home",
    home,
    "product",
    "set-primary",
    "acme-suite",
    "--project",
    regB.slug,
    "--json",
  ]);
  assert.equal(switched.status, 0, switched.stderr);
  assert.equal(JSON.parse(switched.stdout).product.primaryProject, regB.slug);

  // 6. Cancel dispatch in dispatch-deps.json via cancel-dispatch
  queueOrReadyProductDispatch(stateDir, "acme-suite", {
    dispatchId: "dsp_up",
    targetProject: regA.slug,
    message: "Ship API",
    now: new Date().toISOString(),
  });
  queueOrReadyProductDispatch(stateDir, "acme-suite", {
    dispatchId: "dsp_down",
    targetProject: regB.slug,
    message: "Consume API",
    waitFor: ["dsp_up"],
    now: new Date().toISOString(),
  });
  const canceled = await runCli([
    "--home",
    home,
    "product",
    "cancel-dispatch",
    "acme-suite",
    "dsp_up",
    "--reason",
    "superseded",
    "--json",
  ]);
  assert.equal(canceled.status, 0, canceled.stderr);
  const canceledJson = JSON.parse(canceled.stdout);
  assert.equal(canceledJson.dispatchId, "dsp_up");
  assert.deepEqual(new Set(canceledJson.canceledIds), new Set(["dsp_up", "dsp_down"]));
  const depsAfter = readDispatchDeps(stateDir, "acme-suite");
  assert.equal(depsAfter.dispatches.dsp_up?.status, "canceled");
  assert.equal(depsAfter.dispatches.dsp_down?.status, "canceled");

  // 7. Non-owner seat calls are rejected at both CLI & Spool layers
  for (const seat of ["supervisor", "lead", "agent"] as const) {
    const blockedCli = await runCli(
      ["--home", home, "product", "remove-member", "acme-suite", "--project", regC.slug],
      { PASEO_FACTORY_SEAT: seat },
    );
    assert.equal(blockedCli.status, 2);
    assert.match(blockedCli.stderr, /seat-cannot-mutate-product/);

    const blockedSpool = await handleSpoolRequest(
      factory,
      {
        id: `spool-${seat}`,
        kind: "product_remove_member",
        product: "acme-suite",
        project: regC.slug,
        seat,
      },
      { home, registry, productService },
    );
    assert.equal(blockedSpool.ok, false);
    if (!blockedSpool.ok) assert.equal(blockedSpool.code, "seat-cannot-mutate-product");
  }

  // 8. Remove member & delete Product via CLI
  const removed = await runCli([
    "--home",
    home,
    "product",
    "remove-member",
    "acme-suite",
    "--project",
    regC.slug,
    "--json",
  ]);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).product.members.length, 2);

  const deleted = await runCli(["--home", home, "product", "delete", "acme-suite", "--json"]);
  assert.equal(deleted.status, 0, deleted.stderr);
  assert.equal(JSON.parse(deleted.stdout).ok, true);
  assert.equal(readProductRegistration(stateDir, "acme-suite"), undefined);
});
