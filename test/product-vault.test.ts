import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  VAULT_PRODUCTS_FILE,
  collectVaultProductsIntoRuntime,
  findProductByProject,
  hydrateVaultDirect,
  hydrateVaultProductsFromRuntime,
  listProductRegistrations,
  loadLanes,
  parseVaultManifest,
  parseVaultProductsFile,
  productLanesPath,
  pullVault,
  pushVault,
  readContainedRuntimeVaultProducts,
  readProductRegistration,
  readProjectRegistration,
  resolveProject,
  resolveVaultApps,
  resolveVaultProductMemberIdentity,
  saveLanes,
  saveVaultConfig,
  syncVault,
  writeProductRegistration,
  writeProjectRegistration,
} from "../src/index.ts";
import type { VaultProductsFile, VaultRunner, VaultRunnerCall } from "../src/index.ts";
import {
  applyVaultHydration,
  collectLocalStateIntoRuntime,
  materializeConfigsFromRuntime,
  readVaultManifestAt,
} from "../src/vault-materialization.ts";
import { disposeDir, factoryErrorCode, gitCommitAll, makeTempDir } from "./helpers.ts";

function runGit(args: string[], cwd?: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeBareRemote(t: TestContext, branch = "main"): string {
  const dir = makeTempDir("product-vault-remote-");
  disposeDir(t, dir);
  const bare = join(dir, "remote.git");
  runGit(["init", "--bare", bare]);
  runGit(["--git-dir", bare, "symbolic-ref", "HEAD", `refs/heads/${branch}`]);
  return bare;
}

function seedBareRemote(t: TestContext, bare: string, files: Record<string, string | Buffer>, branch = "main"): void {
  const seed = makeTempDir("product-vault-seed-");
  disposeDir(t, seed);
  runGit(["clone", bare, seed]);
  runGit(["config", "user.email", "vault@test.local"], seed);
  runGit(["config", "user.name", "Vault Test"], seed);
  for (const [rel, data] of Object.entries(files)) {
    const target = join(seed, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  runGit(["add", "-A"], seed);
  runGit(["commit", "-q", "-m", "seed vault"], seed);
  runGit(["push", "-q", "origin", branch], seed);
}

function makeRepo(
  baseDir: string,
  relPath: string,
  options: {
    originUrl?: string;
    storeManifest?: { appKey?: string; bundleId?: string; packageName?: string };
  } = {},
): { root: string; slug: string } {
  const repoDir = join(baseDir, relPath);
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), `# ${relPath}\n`);
  if (options.storeManifest !== undefined) {
    mkdirSync(join(repoDir, ".store-release"), { recursive: true });
    writeFileSync(
      join(repoDir, ".store-release", "manifest.json"),
      JSON.stringify(options.storeManifest, null, 2) + "\n",
    );
  }
  gitCommitAll(repoDir);
  if (options.originUrl !== undefined) {
    runGit(["remote", "add", "origin", options.originUrl], repoDir);
  }
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  return { root: resolved.root, slug: resolved.slug };
}

function fakeTarballRunner(tarball: Buffer): { runner: VaultRunner; calls: VaultRunnerCall[] } {
  const calls: VaultRunnerCall[] = [];
  const runner: VaultRunner = async (call) => {
    calls.push(call);
    return tarball;
  };
  return { runner, calls };
}

test("M5: segregated config/products.json exports canonical identity with zero raw paths and leaves vault.manifest.json untouched", async (t) => {
  const base = makeTempDir("product-vault-segregated-");
  disposeDir(t, base);

  const hostA = join(base, "host-a");
  const homeA = join(hostA, ".paseo");
  const stateA = join(homeA, "plugin-state", "paseo-factory");

  const be = makeRepo(hostA, "work/pos-tax-be", { originUrl: "git@github.com:org/pos-tax-be.git" });
  const web = makeRepo(hostA, "work/pos-tax-web", { originUrl: "https://github.com/org/pos-tax-web.git" });
  const mobile = makeRepo(hostA, "work/pos-tax-mobile", {
    storeManifest: { appKey: "pos-tax-mobile", bundleId: "com.org.postax", packageName: "com.org.postax.app" },
  });

  writeProjectRegistration(stateA, be.slug, { root: be.root, productSlug: "pos-tax" });
  writeProjectRegistration(stateA, web.slug, { root: web.root, productSlug: "pos-tax" });
  writeProjectRegistration(stateA, mobile.slug, { root: mobile.root, productSlug: "pos-tax" });

  writeProductRegistration(stateA, {
    schemaVersion: 1,
    slug: "pos-tax",
    name: "POS Tax",
    primaryProject: be.slug,
    members: [
      { slug: be.slug, role: "backend", dependsOn: [], contractPaths: ["openapi/", "db/schema.sql"], contractPolicy: "read-only" },
      { slug: web.slug, role: "web", dependsOn: [be.slug], contractPaths: [], contractPolicy: "read-only" },
      { slug: mobile.slug, role: "mobile", dependsOn: [be.slug], contractPaths: ["shared/"], contractPolicy: "read-only" },
    ],
    topologyRevision: 3,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  const savedLane = saveLanes(stateA, { supervisor: "claude/sonnet-4" }, be.slug);
  assert.equal(savedLane.ok, true);

  // Without products on a separate home, config/products.json is never created
  const emptyHome = join(base, "empty-home");
  collectLocalStateIntoRuntime(emptyHome, { userHome: hostA });
  assert.equal(existsSync(join(emptyHome, "vault-runtime", VAULT_PRODUCTS_FILE)), false);

  collectLocalStateIntoRuntime(homeA, { userHome: hostA });

  const productsRuntimePath = join(homeA, "vault-runtime", VAULT_PRODUCTS_FILE);
  assert.equal(existsSync(productsRuntimePath), true);
  const rawProductsText = readFileSync(productsRuntimePath, "utf8");
  assert.equal(rawProductsText.includes(hostA), false, "zero raw host paths in config/products.json");
  assert.equal(rawProductsText.includes(be.root), false);
  assert.equal(rawProductsText.includes(web.root), false);
  assert.equal(rawProductsText.includes(mobile.root), false);

  const parsedProducts = parseVaultProductsFile(rawProductsText);
  assert.equal(parsedProducts.schemaVersion, 1);
  assert.equal(parsedProducts.products.length, 1);
  const entry = parsedProducts.products[0]!;
  assert.equal(entry.slug, "pos-tax");
  assert.equal(entry.name, "POS Tax");
  assert.equal(entry.primarySlugHint, be.slug);
  assert.equal(entry.supervisorLane, "claude/sonnet-4");
  assert.equal(entry.members.length, 3);
  assert.equal(entry.members[0]!.identity.gitRemote, "git@github.com:org/pos-tax-be.git");
  assert.equal(entry.members[2]!.identity.bundleId, "com.org.postax");
  assert.equal(entry.members[2]!.identity.packageName, "com.org.postax.app");
  assert.deepEqual(entry.members[1]!.dependsOnHints, [be.slug]);

  // vault.manifest.json stays untouched and parseable by parseVaultManifest / resolveVaultApps
  const manifestPath = join(homeA, "vault-runtime", "vault.manifest.json");
  const manifestRaw = readFileSync(manifestPath, "utf8");
  const manifest = parseVaultManifest(manifestRaw);
  assert.equal(Object.hasOwn(manifest, "products"), false);
  assert.ok(readVaultManifestAt(join(homeA, "vault-runtime"))["pos-tax-mobile"]);
  const resolvedApps = resolveVaultApps(homeA, manifest);
  assert.ok(resolvedApps.some((app) => app.canonicalAppKey === "pos-tax-mobile" && app.projectSlug === mobile.slug));
});

test("M5: cross-host pushVault -> pullVault & hydrateVaultDirect remap local slugs, primaryProject, dependsOn, projectSlug, and supervisorLane", async (t) => {
  const bare = makeBareRemote(t);
  seedBareRemote(t, bare, { "README.md": "vault\n" });

  const base = makeTempDir("product-vault-roundtrip-");
  disposeDir(t, base);

  // Host A setup
  const hostA = join(base, "host-a");
  const homeA = join(hostA, ".paseo");
  const stateA = join(homeA, "plugin-state", "paseo-factory");
  const repoA_be = makeRepo(hostA, "alice/pos-tax-be", { originUrl: "git@github.com:acme/pos-tax-be.git" });
  const repoA_web = makeRepo(hostA, "alice/pos-tax-web", { originUrl: "https://github.com/acme/pos-tax-web.git" });
  const repoA_mob = makeRepo(hostA, "alice/pos-tax-mobile", {
    storeManifest: { bundleId: "com.acme.postax", packageName: "com.acme.postax.android" },
  });

  writeProjectRegistration(stateA, repoA_be.slug, { root: repoA_be.root, productSlug: "pos-tax" });
  writeProjectRegistration(stateA, repoA_web.slug, { root: repoA_web.root, productSlug: "pos-tax" });
  writeProjectRegistration(stateA, repoA_mob.slug, { root: repoA_mob.root, productSlug: "pos-tax" });
  writeProductRegistration(stateA, {
    schemaVersion: 1,
    slug: "pos-tax",
    name: "POS Tax Suite",
    primaryProject: repoA_be.slug,
    members: [
      { slug: repoA_be.slug, role: "backend", dependsOn: [], contractPaths: ["openapi/"], contractPolicy: "read-only" },
      { slug: repoA_web.slug, role: "web", dependsOn: [repoA_be.slug], contractPaths: ["types/"], contractPolicy: "read-only" },
      { slug: repoA_mob.slug, role: "mobile", dependsOn: [repoA_be.slug, repoA_web.slug], contractPaths: [], contractPolicy: "read-only" },
    ],
    topologyRevision: 2,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(saveLanes(stateA, { supervisor: "codex/gpt-5", lead: "pi/zcode/glm-5.3" }, repoA_be.slug).ok, true);

  saveVaultConfig(homeA, { repo: bare, branch: "main", nodeId: "mac-a" });
  const pushed = await pushVault(homeA);
  assert.equal(pushed.pushed, true);
  assert.ok(pushed.pushedFiles.includes(VAULT_PRODUCTS_FILE));

  // Host B uses completely different folder names & paths (and different local slugs)
  const hostB = join(base, "host-b");
  const homeB = join(hostB, ".paseo");
  const stateB = join(homeB, "plugin-state", "paseo-factory");
  const repoB_be = makeRepo(hostB, "srv/checkout-backend-v2", { originUrl: "https://github.com/acme/pos-tax-be.git" });
  const repoB_web = makeRepo(hostB, "srv/checkout-web-portal", { originUrl: "git@github.com:acme/pos-tax-web" });
  const repoB_mob = makeRepo(hostB, "srv/checkout-ios-client", {
    storeManifest: { bundleId: "com.acme.postax", packageName: "com.acme.postax.android" },
  });
  assert.notEqual(repoB_be.slug, repoA_be.slug);
  assert.notEqual(repoB_web.slug, repoA_web.slug);
  assert.notEqual(repoB_mob.slug, repoA_mob.slug);

  // Pre-seed Host B project registrations with existing fields that must be preserved
  writeProjectRegistration(stateB, repoB_be.slug, { root: repoB_be.root, lead: "lead-be-b", workspaceId: "ws-be-b" });
  writeProjectRegistration(stateB, repoB_web.slug, { root: repoB_web.root, lead: "lead-web-b" });
  writeProjectRegistration(stateB, repoB_mob.slug, { root: repoB_mob.root });

  saveVaultConfig(homeB, { repo: bare, branch: "main", nodeId: "mini-b" });
  const pulled = await pullVault(homeB);
  assert.ok(pulled.hydratedFiles.includes(VAULT_PRODUCTS_FILE));
  assert.deepEqual(pulled.hydratedProducts, ["pos-tax"]);
  assert.equal(pulled.productWarnings, undefined);

  const hydratedProdB = readProductRegistration(stateB, "pos-tax");
  assert.ok(hydratedProdB);
  assert.equal(hydratedProdB.primaryProject, repoB_be.slug);
  assert.equal(hydratedProdB.name, "POS Tax Suite");
  assert.deepEqual(
    hydratedProdB.members.map((m) => ({ slug: m.slug, role: m.role, dependsOn: m.dependsOn, contractPaths: m.contractPaths })),
    [
      { slug: repoB_be.slug, role: "backend", dependsOn: [], contractPaths: ["openapi"] },
      { slug: repoB_web.slug, role: "web", dependsOn: [repoB_be.slug], contractPaths: ["types"] },
      { slug: repoB_mob.slug, role: "mobile", dependsOn: [repoB_be.slug, repoB_web.slug], contractPaths: [] },
    ],
  );

  // Verify project.json.productSlug updated while preserving pre-existing fields
  const regBeB = readProjectRegistration(stateB, repoB_be.slug);
  assert.equal(regBeB?.productSlug, "pos-tax");
  assert.equal(regBeB?.lead, "lead-be-b");
  assert.equal(regBeB?.workspaceId, "ws-be-b");
  assert.equal(readProjectRegistration(stateB, repoB_web.slug)?.productSlug, "pos-tax");
  assert.equal(readProjectRegistration(stateB, repoB_web.slug)?.lead, "lead-web-b");
  assert.equal(readProjectRegistration(stateB, repoB_mob.slug)?.productSlug, "pos-tax");
  assert.equal(findProductByProject(stateB, repoB_mob.slug)?.slug, "pos-tax");

  // Verify supervisorLane restored into <productDir>/lanes.json and visible via loadLanes
  assert.equal(existsSync(productLanesPath(stateB, "pos-tax")), true);
  const loadedMobLanes = loadLanes(stateB, repoB_mob.slug);
  assert.equal(loadedMobLanes.ok, true);
  if (loadedMobLanes.ok) {
    assert.equal(loadedMobLanes.lanes.supervisor, "codex/gpt-5");
  }

  // Also verify Direct hydrate (hydrateVaultDirect) on a fresh Host C (discovering via Paseo projects.json)
  const hostC = join(base, "host-c");
  const homeC = join(hostC, ".paseo");
  const stateC = join(homeC, "plugin-state", "paseo-factory");
  const repoC_be = makeRepo(hostC, "c-be", { originUrl: "https://github.com/acme/pos-tax-be" });
  const repoC_web = makeRepo(hostC, "c-web", { originUrl: "https://github.com/acme/pos-tax-web.git" });
  const repoC_mob = makeRepo(hostC, "c-mob", { storeManifest: { packageName: "com.acme.postax.android" } });
  mkdirSync(join(homeC, "projects"), { recursive: true });
  writeFileSync(
    join(homeC, "projects", "projects.json"),
    JSON.stringify({ projects: [{ rootPath: repoC_be.root }, { rootPath: repoC_web.root }, { rootPath: repoC_mob.root }] }),
  );
  saveVaultConfig(homeC, { repo: "acme/factory-vault", branch: "main", nodeId: "host-c" });
  const archive = execFileSync("git", ["archive", "--format=tar.gz", "--prefix=acme-factory-vault-head/", "HEAD"], { cwd: bare });
  const hydratedC = await hydrateVaultDirect(homeC, { runner: fakeTarballRunner(archive).runner });
  assert.deepEqual(hydratedC.hydratedProducts, ["pos-tax"]);
  const prodC = readProductRegistration(stateC, "pos-tax");
  assert.ok(prodC);
  assert.equal(prodC.primaryProject, repoC_be.slug);
  assert.equal(prodC.members.length, 3);
  assert.equal(readProjectRegistration(stateC, repoC_mob.slug)?.productSlug, "pos-tax");
});

test("M5: canonical identity precedence rejects repoBasename mismatch when gitRemote/bundleId/packageName is present, and falls back only when absent and unique", (t) => {
  const base = makeTempDir("product-vault-identity-");
  disposeDir(t, base);

  const repoOrgB = makeRepo(base, "org-b/api", { originUrl: "git@github.com:orgB/api.git" });
  const repoUniqueLocal = makeRepo(base, "local-a/shared-lib");
  const repoDup1 = makeRepo(base, "dup-1/common");
  const repoDup2 = makeRepo(base, "dup-2/common");
  const repoPkgOnly = makeRepo(base, "renamed-android", {
    storeManifest: { packageName: "com.example.unique.pkg" },
  });

  const makeCand = (r: { root: string; slug: string }) => {
    const originUrl = (() => {
      try {
        return runGit(["config", "--get", "remote.origin.url"], r.root);
      } catch {
        return null;
      }
    })();
    const manifestPath = join(r.root, ".store-release", "manifest.json");
    const manifest = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, string>) : null;
    return {
      slug: r.slug,
      root: r.root,
      registered: true,
      facts: {
        root: r.root,
        slug: r.slug,
        basename: r.root.split("/").pop()!,
        originUrl,
        bundleId: manifest?.bundleId ?? null,
        packageName: manifest?.packageName ?? null,
      },
    };
  };

  const candidates = [repoOrgB, repoUniqueLocal, repoDup1, repoDup2, repoPkgOnly].map(makeCand);

  // 1. Strong leg (gitRemote) present -> MUST NOT fall back to repoBasename ("api") on orgB/api!
  assert.equal(
    resolveVaultProductMemberIdentity(
      { gitRemote: "git@github.com:orgA/api.git", repoBasename: "api", slugHint: "api-1" },
      candidates,
    ),
    null,
  );

  // 2. Strong leg (bundleId) present -> MUST NOT fall back to repoBasename ("shared-lib")!
  assert.equal(
    resolveVaultProductMemberIdentity(
      { bundleId: "com.other.missing", repoBasename: "shared-lib", slugHint: "shared-1" },
      candidates,
    ),
    null,
  );

  // 3. Strong leg packageName matches even when basename changed
  assert.equal(
    resolveVaultProductMemberIdentity(
      { packageName: "com.example.unique.pkg", repoBasename: "old-name", slugHint: "mob-1" },
      candidates,
    )?.slug,
    repoPkgOnly.slug,
  );

  // 4. All strong legs absent + unique repoBasename -> matches
  assert.equal(
    resolveVaultProductMemberIdentity({ repoBasename: "shared-lib", slugHint: "shared-1" }, candidates)?.slug,
    repoUniqueLocal.slug,
  );

  // 5. All strong legs absent + ambiguous repoBasename (2 local "common" repos) -> returns null
  assert.equal(
    resolveVaultProductMemberIdentity({ repoBasename: "common", slugHint: "common-1" }, candidates),
    null,
  );
});

test("M5: partial clones skip unresolved members (preserving DAG), skip Product cleanly when primary is missing, and preserve remote entry during syncVault", async (t) => {
  const bare = makeBareRemote(t);
  seedBareRemote(t, bare, { "README.md": "vault\n" });

  const base = makeTempDir("product-vault-partial-");
  disposeDir(t, base);

  // Host A has 3-member DAG: be (primary) <- shared <- web
  const hostA = join(base, "host-a");
  const homeA = join(hostA, ".paseo");
  const stateA = join(homeA, "plugin-state", "paseo-factory");
  const aBe = makeRepo(hostA, "be", { originUrl: "git@github.com:org/be.git" });
  const aShared = makeRepo(hostA, "shared", { originUrl: "git@github.com:org/shared.git" });
  const aWeb = makeRepo(hostA, "web", { originUrl: "git@github.com:org/web.git" });

  writeProjectRegistration(stateA, aBe.slug, { root: aBe.root, productSlug: "suite" });
  writeProjectRegistration(stateA, aShared.slug, { root: aShared.root, productSlug: "suite" });
  writeProjectRegistration(stateA, aWeb.slug, { root: aWeb.root, productSlug: "suite" });
  writeProductRegistration(stateA, {
    schemaVersion: 1,
    slug: "suite",
    name: "Suite",
    primaryProject: aBe.slug,
    members: [
      { slug: aBe.slug, role: "backend", dependsOn: [], contractPaths: ["api/"], contractPolicy: "read-only" },
      { slug: aShared.slug, role: "shared", dependsOn: [aBe.slug], contractPaths: ["dto/"], contractPolicy: "read-only" },
      { slug: aWeb.slug, role: "web", dependsOn: [aShared.slug], contractPaths: [], contractPolicy: "read-only" },
    ],
    topologyRevision: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  saveVaultConfig(homeA, { repo: bare, branch: "main", nodeId: "node-a" });
  await pushVault(homeA);

  // Host B only has be and web (shared is missing) -> hydrates [be, web] with valid DAG (web.dependsOn = []) and warning
  const hostB = join(base, "host-b");
  const homeB = join(hostB, ".paseo");
  const stateB = join(homeB, "plugin-state", "paseo-factory");
  const bBe = makeRepo(hostB, "srv-be", { originUrl: "https://github.com/org/be.git" });
  const bWeb = makeRepo(hostB, "srv-web", { originUrl: "https://github.com/org/web.git" });
  writeProjectRegistration(stateB, bBe.slug, { root: bBe.root });
  writeProjectRegistration(stateB, bWeb.slug, { root: bWeb.root });

  saveVaultConfig(homeB, { repo: bare, branch: "main", nodeId: "node-b" });
  const pullB = await pullVault(homeB);
  assert.deepEqual(pullB.hydratedProducts, ["suite"]);
  assert.ok(pullB.productWarnings && pullB.productWarnings.some((w) => w.includes("skipped unresolved member")));
  const prodB = readProductRegistration(stateB, "suite");
  assert.ok(prodB);
  assert.deepEqual(
    prodB.members.map((m) => ({ slug: m.slug, dependsOn: m.dependsOn })),
    [
      { slug: bBe.slug, dependsOn: [] },
      { slug: bWeb.slug, dependsOn: [] },
    ],
  );

  // Host C only has web (primary be is missing) -> skips Product with warning, never fails hydrate/sync, preserves remote config/products.json
  const hostC = join(base, "host-c");
  const homeC = join(hostC, ".paseo");
  const stateC = join(homeC, "plugin-state", "paseo-factory");
  const cWeb = makeRepo(hostC, "only-web", { originUrl: "https://github.com/org/web.git" });
  writeProjectRegistration(stateC, cWeb.slug, { root: cWeb.root });
  saveVaultConfig(homeC, { repo: bare, branch: "main", nodeId: "node-c" });

  const syncC = await syncVault(homeC, { includeLedger: false });
  assert.equal(syncC.hydratedProducts, undefined);
  assert.ok(syncC.productWarnings && syncC.productWarnings.some((w) => w.includes("primary project")));
  assert.match(syncC.summary, /product warnings:.*primary project/);
  assert.equal(listProductRegistrations(stateC).length, 0);
  assert.equal(readProjectRegistration(stateC, cWeb.slug)?.productSlug, undefined);

  // Verify Host C's syncVault preserved remote config/products.json (didn't erase suite!)
  const runtimeProductsC = readContainedRuntimeVaultProducts(homeC);
  assert.ok(runtimeProductsC);
  assert.equal(runtimeProductsC.products.length, 1);
  assert.equal(runtimeProductsC.products[0]!.slug, "suite");
});

test("M5: avoids project-already-in-product conflicts, honors overwriteConfigs, and enforces symlink/path containment", (t) => {
  const base = makeTempDir("product-vault-conflicts-");
  disposeDir(t, base);

  // 1. Conflict handling + overwriteConfigs
  const hostA = join(base, "host-a");
  const homeA = join(hostA, ".paseo");
  const hostB = join(base, "host-b");
  const homeB = join(hostB, ".paseo");
  const stateB = join(homeB, "plugin-state", "paseo-factory");

  const rBe = makeRepo(hostB, "be", { originUrl: "git@github.com:org/be.git" });
  const rWeb = makeRepo(hostB, "web", { originUrl: "git@github.com:org/web.git" });
  const rOther = makeRepo(hostB, "other", { originUrl: "git@github.com:org/other.git" });

  writeProjectRegistration(stateB, rBe.slug, { root: rBe.root });
  writeProjectRegistration(stateB, rWeb.slug, { root: rWeb.root, productSlug: "existing-other" });
  writeProjectRegistration(stateB, rOther.slug, { root: rOther.root, productSlug: "existing-other" });
  writeProductRegistration(stateB, {
    schemaVersion: 1,
    slug: "existing-other",
    name: "Existing Other",
    primaryProject: rOther.slug,
    members: [
      { slug: rOther.slug, dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
      { slug: rWeb.slug, dependsOn: [], contractPaths: [], contractPolicy: "read-only" },
    ],
    topologyRevision: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  const remoteFile: VaultProductsFile = {
    schemaVersion: 1,
    products: [
      {
        slug: "new-prod",
        name: "New Prod",
        primarySlugHint: "be-hint",
        supervisorLane: "claude/opus-4",
        members: [
          {
            identity: { gitRemote: "https://github.com/org/be.git", slugHint: "be-hint" },
            role: "backend",
            dependsOnHints: [],
            contractPaths: ["api/"],
            contractPolicy: "read-only",
          },
          {
            identity: { gitRemote: "https://github.com/org/web.git", slugHint: "web-hint" },
            role: "web",
            dependsOnHints: ["be-hint"],
            contractPaths: [],
            contractPolicy: "read-only",
          },
        ],
      },
    ],
  };
  mkdirSync(join(homeB, "vault-runtime", "config"), { recursive: true });
  writeFileSync(join(homeB, "vault-runtime", VAULT_PRODUCTS_FILE), JSON.stringify(remoteFile, null, 2));

  // Hydrate does NOT throw project-already-in-product; skips rWeb with warning and hydrates rBe
  const firstRes = materializeConfigsFromRuntime(homeB, false, { userHome: hostB });
  assert.deepEqual(firstRes.hydratedProducts, ["new-prod"]);
  assert.ok(firstRes.warnings.some((w) => w.includes("already belongs to Product \"existing-other\"")));
  assert.deepEqual(
    readProductRegistration(stateB, "new-prod")?.members.map((m) => m.slug),
    [rBe.slug],
  );
  assert.equal(readProjectRegistration(stateB, rWeb.slug)?.productSlug, "existing-other");

  // Re-running with overwriteConfigs: false leaves local product.json & supervisor lane untouched
  writeProductRegistration(stateB, {
    ...readProductRegistration(stateB, "new-prod")!,
    name: "Local Edited Name",
    supervisor: "live-sup-1",
    workspaceId: "ws-live-1",
  });
  saveLanes(stateB, { supervisor: "pi/zcode/glm-5.3" }, rBe.slug);
  materializeConfigsFromRuntime(homeB, false, { userHome: hostB });
  assert.equal(readProductRegistration(stateB, "new-prod")?.name, "Local Edited Name");
  const lanesFalse = loadLanes(stateB, rBe.slug);
  assert.equal(lanesFalse.ok && lanesFalse.lanes.supervisor, "pi/zcode/glm-5.3");

  // Re-running with overwriteConfigs: true updates product.json (preserving live supervisor/workspaceId) and overwrites supervisor lane
  materializeConfigsFromRuntime(homeB, true, { userHome: hostB });
  const overwritten = readProductRegistration(stateB, "new-prod");
  assert.equal(overwritten?.name, "New Prod");
  assert.equal(overwritten?.supervisor, "live-sup-1");
  assert.equal(overwritten?.workspaceId, "ws-live-1");
  const lanesTrue = loadLanes(stateB, rBe.slug);
  assert.equal(lanesTrue.ok && lanesTrue.lanes.supervisor, "claude/opus-4");

  // 2. Corrupted JSON / prototype key / traversal contractPaths are caught safely without crashing hydration
  assert.throws(
    () =>
      parseVaultProductsFile(
        JSON.stringify({
          schemaVersion: 1,
          products: [
            {
              slug: "__proto__",
              name: "Bad",
              primarySlugHint: "a",
              members: [{ identity: { slugHint: "a" }, dependsOnHints: [], contractPaths: [], contractPolicy: "read-only" }],
            },
          ],
        }),
      ),
    factoryErrorCode("corrupted-vault-products"),
  );
  assert.throws(
    () =>
      parseVaultProductsFile(
        JSON.stringify({
          schemaVersion: 1,
          products: [
            {
              slug: "bad-paths",
              name: "Bad Paths",
              primarySlugHint: "a",
              members: [{ identity: { slugHint: "a" }, dependsOnHints: [], contractPaths: ["../secret"], contractPolicy: "read-only" }],
            },
          ],
        }),
      ),
    factoryErrorCode("invalid-contract-paths"),
  );

  writeFileSync(join(homeB, "vault-runtime", VAULT_PRODUCTS_FILE), "{broken json");
  const corruptRes = hydrateVaultProductsFromRuntime(homeB, true);
  assert.equal(corruptRes.hydratedProducts.length, 0);
  assert.ok(corruptRes.warnings.some((w) => w.includes("not valid JSON")));

  // 3. Symlink containment: symlinked vault-runtime/config/products.json refuses fail-closed with vault-invalid-path
  const outsideProducts = join(base, "outside-products.json");
  writeFileSync(outsideProducts, JSON.stringify(remoteFile));
  const symlinkHome = join(base, "symlink-host", ".paseo");
  mkdirSync(join(symlinkHome, "vault-runtime", "config"), { recursive: true });
  symlinkSync(outsideProducts, join(symlinkHome, "vault-runtime", VAULT_PRODUCTS_FILE));
  assert.throws(
    () => applyVaultHydration(symlinkHome, true, { userHome: join(base, "symlink-host") }),
    factoryErrorCode("vault-invalid-path"),
  );
  assert.throws(
    () => readContainedRuntimeVaultProducts(symlinkHome),
    factoryErrorCode("vault-invalid-path"),
  );
  assert.equal(existsSync(join(symlinkHome, "plugin-state")), false);

  // 4. Symlink containment: symlinked <stateDir>/products/<slug> during push/collect refuses fail-closed
  const collectHost = join(base, "collect-symlink-host");
  const collectHome = join(collectHost, ".paseo");
  const collectState = join(collectHome, "plugin-state", "paseo-factory");
  mkdirSync(join(collectState, "products"), { recursive: true });
  const outsideProdDir = join(base, "outside-prod-dir");
  mkdirSync(outsideProdDir, { recursive: true });
  symlinkSync(outsideProdDir, join(collectState, "products", "evil-prod"));
  assert.throws(
    () => collectLocalStateIntoRuntime(collectHome, { userHome: collectHost }),
    factoryErrorCode("vault-invalid-path"),
  );
  // keep unused hostA referenced cleanly
  assert.equal(existsSync(homeA), false);
});
