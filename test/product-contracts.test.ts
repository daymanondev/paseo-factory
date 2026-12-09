import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isExcludedSecretPath,
  linkedListFiles,
  linkedReadFile,
  normalizeContractPaths,
  resolveLinkedContractCapability,
  writeProductRegistration,
  writeProjectRegistration,
} from "../src/index.ts";
import { disposeDir, factoryErrorCode, gitCommitAll, gitCommitChanges, makeTempDir } from "./helpers.ts";

function setupMultiRepoProduct(t: TestContext) {
  const dir = makeTempDir("product-contracts-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const outsideDir = join(dir, "outside");
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE\n");

  const backendRoot = join(dir, "backend");
  const webRoot = join(dir, "web");
  const outsiderRoot = join(dir, "outsider");
  mkdirSync(join(backendRoot, "src", "api"), { recursive: true });
  mkdirSync(join(backendRoot, "src", "internal"), { recursive: true });
  mkdirSync(join(backendRoot, ".secrets"), { recursive: true });
  mkdirSync(webRoot, { recursive: true });
  mkdirSync(outsiderRoot, { recursive: true });

  writeFileSync(join(backendRoot, "src", "api", "types.ts"), "export interface TaxCode {\n  code: string;\n  rate: number;\n}\n");
  writeFileSync(join(backendRoot, "src", "api", "secret.pem"), "-----BEGIN PRIVATE KEY-----\nSECRET\n");
  writeFileSync(join(backendRoot, "src", "api", "credentials.json"), '{"api_key":"nope"}\n');
  writeFileSync(join(backendRoot, "src", "api", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  writeFileSync(join(backendRoot, "src", "internal", "hidden.ts"), "export const secret = 42;\n");
  writeFileSync(join(backendRoot, ".env"), "DB_PASS=123\n");
  writeFileSync(join(backendRoot, ".secrets", "token.txt"), "tok\n");
  // Committed git symlink (mode 120000) inside contractPaths
  symlinkSync(join(outsideDir, "secret.txt"), join(backendRoot, "src", "api", "link-out.ts"));
  const backendHead = gitCommitAll(backendRoot, "init backend");

  writeFileSync(join(webRoot, "README.md"), "# web\n");
  gitCommitAll(webRoot, "init web");

  writeFileSync(join(outsiderRoot, "README.md"), "# outsider\n");
  gitCommitAll(outsiderRoot, "init outsider");

  writeProjectRegistration(stateDir, "be-1", { root: backendRoot, name: "backend", productSlug: "pos-tax" });
  writeProjectRegistration(stateDir, "web-1", { root: webRoot, name: "web", productSlug: "pos-tax" });
  writeProjectRegistration(stateDir, "out-1", { root: outsiderRoot, name: "outsider" });

  writeProductRegistration(stateDir, {
    schemaVersion: 1,
    slug: "pos-tax",
    name: "POS Tax",
    primaryProject: "be-1",
    members: [
      { slug: "be-1", role: "backend", dependsOn: [], contractPaths: ["src/api/"], contractPolicy: "read-only" },
      { slug: "web-1", role: "web", dependsOn: ["be-1"], contractPaths: [], contractPolicy: "read-only" },
    ],
    topologyRevision: 1,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
  });

  return { dir, stateDir, outsideDir, backendRoot, webRoot, outsiderRoot, backendHead };
}

test("normalizeContractPaths & isExcludedSecretPath enforce traversal and secret exclusions", () => {
  assert.deepEqual(normalizeContractPaths([]), []);
  assert.deepEqual(normalizeContractPaths(["./openapi/", "src/dto/types.ts", "openapi/"]), [
    "openapi",
    "src/dto/types.ts",
  ]);

  for (const bad of [
    "/etc/passwd",
    "../sibling/src",
    "src\\api",
    "src/\u0000bad",
    ".",
    ".git",
    ".git/config",
    ".env",
    ".env.local",
    "apps/mobile/.env.production",
    "certs/private.pem",
    "certs/signing.key",
    "certs/app.p8",
    "certs/app.p12",
    "certs/app.pfx",
    "keys/id_rsa",
    "keys/id_ed25519.pub",
    "keys/id_ecdsa",
    "keys/id_dsa",
    "android/release.keystore",
    "android/app.jks",
    "android/keystore.properties",
    "google-service-account.json",
    "firebase_service_account_prod.json",
    "credentials.json",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".dockercfg",
    ".secrets/api.txt",
    "config/secrets.json",
    "config/secrets.yaml",
    "config/secrets.yml",
    "vault-runtime/secrets/asc.p8",
  ]) {
    assert.throws(() => normalizeContractPaths([bad]), factoryErrorCode("invalid-contract-paths"), `expected rejection for ${bad}`);
  }

  assert.equal(isExcludedSecretPath("src/types/env.ts"), false);
  assert.equal(isExcludedSecretPath("src/api/schema.json"), false);
  assert.equal(isExcludedSecretPath("src/api/credentials.json"), true);
});

test("resolveLinkedContractCapability differentiates N=1 standalone vs >=2-member Product", (t) => {
  const { stateDir } = setupMultiRepoProduct(t);
  assert.equal(resolveLinkedContractCapability(stateDir, "out-1").enabled, false);
  assert.equal(resolveLinkedContractCapability(stateDir, "out-1").productSlug, null);

  const webCap = resolveLinkedContractCapability(stateDir, "web-1");
  assert.equal(webCap.enabled, true);
  assert.equal(webCap.productSlug, "pos-tax");
  assert.equal(webCap.memberCount, 2);
});

test("linkedListFiles & linkedReadFile enforce clean HEAD lock, containment, secret exclusion, dirty flags, binary & truncation limits", (t) => {
  const { stateDir, backendRoot, backendHead } = setupMultiRepoProduct(t);

  // Unbound and non-Product caller refused
  assert.throws(
    () => linkedListFiles({ stateDir, callerProjectSlug: "web-1", callerSeat: "unbound", project: "be-1" }),
    factoryErrorCode("linked-access-denied"),
  );
  assert.throws(
    () => linkedListFiles({ stateDir, callerProjectSlug: "out-1", callerSeat: "agent", project: "be-1" }),
    factoryErrorCode("not-in-multi-repo-product"),
  );

  // Cross-product / unregistered refused
  assert.throws(
    () => linkedListFiles({ stateDir, callerProjectSlug: "web-1", callerSeat: "agent", project: "out-1" }),
    factoryErrorCode("cross-product-refused"),
  );

  // Empty contractPaths on web-1 refused
  assert.throws(
    () => linkedListFiles({ stateDir, callerProjectSlug: "be-1", callerSeat: "lead", project: "web-1" }),
    factoryErrorCode("contract-path-denied"),
  );

  // Uncommitted / untracked file in backend is excluded from list and refused on read
  writeFileSync(join(backendRoot, "src", "api", "uncommitted.ts"), "export const draft = true;\n");
  // Modify committed contract file on disk (dirty) -> HEAD content still served & dirty flagged!
  writeFileSync(join(backendRoot, "src", "api", "types.ts"), "export interface TaxCode { dirty: boolean; }\n");

  const listed = linkedListFiles({
    stateDir,
    callerProjectSlug: "web-1",
    callerSeat: "agent",
    project: "be-1",
  });
  assert.equal(listed.headSha, backendHead);
  const paths = listed.files.map((f) => f.path);
  assert.ok(paths.includes("src/api/types.ts"));
  assert.ok(!paths.includes("src/api/secret.pem"), "secret.pem excluded");
  assert.ok(!paths.includes("src/api/credentials.json"), "credentials.json excluded");
  assert.ok(!paths.includes("src/api/link-out.ts"), "mode 120000 symlink excluded");
  assert.ok(!paths.includes("src/api/uncommitted.ts"), "uncommitted file excluded");
  assert.ok(!paths.includes("src/internal/hidden.ts"), "out-of-scope file excluded");
  assert.ok(listed.dirtyContractPaths.includes("src/api/types.ts"));
  assert.ok(listed.dirtyContractPaths.includes("src/api/uncommitted.ts"));

  // Read committed HEAD bytes (NOT dirty disk bytes)
  const readRes = linkedReadFile({
    stateDir,
    callerProjectSlug: "web-1",
    callerSeat: "agent",
    project: "be-1",
    path: "src/api/types.ts",
  });
  assert.equal(readRes.headSha, backendHead);
  assert.match(readRes.content, /code: string/);
  assert.doesNotMatch(readRes.content, /dirty: boolean/);
  assert.equal(readRes.dirtyInWorktree, true);
  assert.equal(readRes.worktreePresent, true);

  // Worktree-excluded/deleted file on disk still serves HEAD and flags worktreePresent: false
  rmSync(join(backendRoot, "src", "api", "types.ts"));
  const missingOnDiskRead = linkedReadFile({
    stateDir,
    callerProjectSlug: "web-1",
    callerSeat: "lead",
    project: "be-1",
    path: "src/api/types.ts",
  });
  assert.equal(missingOnDiskRead.worktreePresent, false);
  assert.match(missingOnDiskRead.content, /code: string/);

  // Refusals: uncommitted, symlink, secret, binary, traversal, out-of-scope
  assert.throws(
    () => linkedReadFile({ stateDir, callerProjectSlug: "web-1", callerSeat: "agent", project: "be-1", path: "src/api/uncommitted.ts" }),
    factoryErrorCode("uncommitted-contract-path"),
  );
  assert.throws(
    () => linkedReadFile({ stateDir, callerProjectSlug: "web-1", callerSeat: "agent", project: "be-1", path: "src/api/link-out.ts" }),
    factoryErrorCode("symlink-refused"),
  );
  assert.throws(
    () => linkedReadFile({ stateDir, callerProjectSlug: "web-1", callerSeat: "agent", project: "be-1", path: "src/api/secret.pem" }),
    factoryErrorCode("secret-path-denied"),
  );
  assert.throws(
    () => linkedReadFile({ stateDir, callerProjectSlug: "web-1", callerSeat: "agent", project: "be-1", path: "src/api/logo.png" }),
    factoryErrorCode("binary-file-refused"),
  );
  assert.throws(
    () => linkedReadFile({ stateDir, callerProjectSlug: "web-1", callerSeat: "agent", project: "be-1", path: "src/internal/hidden.ts" }),
    factoryErrorCode("contract-path-denied"),
  );
  assert.throws(
    () => linkedReadFile({ stateDir, callerProjectSlug: "web-1", callerSeat: "agent", project: "be-1", path: "../web/README.md" }),
    factoryErrorCode("contract-path-denied"),
  );

  // Large file truncation at 800 lines
  execFileSync("git", ["checkout", "--", "src/api/types.ts"], { cwd: backendRoot });
  const bigLines = Array.from({ length: 900 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n") + "\n";
  writeFileSync(join(backendRoot, "src", "api", "big.ts"), bigLines);
  gitCommitChanges(backendRoot, "add big file");
  const bigRead = linkedReadFile({
    stateDir,
    callerProjectSlug: "web-1",
    callerSeat: "agent",
    project: "be-1",
    path: "src/api/big.ts",
  });
  assert.equal(bigRead.startLine, 1);
  assert.equal(bigRead.endLine, 800);
  assert.equal(bigRead.truncated, true);
});
