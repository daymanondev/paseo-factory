import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DOCS_ALIGNMENT_FORBIDDEN_MANIFEST_KEYS,
  DOCS_ALIGNMENT_MANIFEST_MAX_BYTES,
  REPO_DOCS_PROFILE,
  REPO_MANIFEST_PATH,
  computeDocsDigest,
  containsAbsolutePath,
  parseRepoManifest,
  readRepoManifest,
  renderBootstrapDocs,
  stampRepoManifestProvenance,
} from "../src/docs-alignment.ts";
import type { RepoManifest, RepoManifestDocs } from "../src/docs-alignment.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

const SAMPLE_DIGEST = "a".repeat(64);
const SAMPLE_ALIGNED_AT = "2026-12-20T09:00:00.000Z";

function makeValidManifest(overrides: Partial<RepoManifest> = {}): RepoManifest {
  return {
    schemaVersion: 1,
    docsProfile: REPO_DOCS_PROFILE,
    mode: "aligned",
    alignedAt: SAMPLE_ALIGNED_AT,
    docs: {
      entry: "AGENTS.md",
      claudeShim: "CLAUDE.md",
      architecture: "ARCHITECTURE.md",
    },
    verification: {
      fastSlice: "npm run typecheck",
      fullGate: "npm run check",
      sequentialFlag: "--runInBand",
    },
    defaults: {
      recommendedSkillPacks: ["expo"],
      worktreeInclude: [".env.example"],
    },
    docsDigest: SAMPLE_DIGEST,
    ...overrides,
  };
}

function writeDocsFixture(
  t: TestContext,
  files: Record<string, string>,
): string {
  const dir = makeTempDir("docs-alignment-manifest-");
  disposeDir(t, dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

test("parseRepoManifest accepts valid minimal bootstrap and full aligned manifests", () => {
  const minimal = {
    schemaVersion: 1,
    docsProfile: "paseo-factory-v1",
    mode: "bootstrap",
    alignedAt: SAMPLE_ALIGNED_AT,
    docs: {
      entry: "AGENTS.md",
      claudeShim: "CLAUDE.md",
    },
    verification: {},
    defaults: {},
    docsDigest: SAMPLE_DIGEST,
  };
  const minResult = parseRepoManifest(minimal);
  assert.equal(minResult.ok, true);
  if (minResult.ok) {
    assert.equal(minResult.manifest.mode, "bootstrap");
    assert.equal(minResult.manifest.docs.entry, "AGENTS.md");
    assert.equal(minResult.manifest.docs.claudeShim, "CLAUDE.md");
  }

  const fullWithContext = makeValidManifest({
    docs: {
      entry: "AGENTS.md",
      claudeShim: "CLAUDE.md",
      architecture: "CONTEXT.md",
      productSpec: "docs/product-spec.md",
    },
  });
  const fullResult = parseRepoManifest(fullWithContext);
  assert.equal(fullResult.ok, true);
  if (fullResult.ok) {
    assert.equal(fullResult.manifest.docs.architecture, "CONTEXT.md");
    assert.equal(fullResult.manifest.docs.productSpec, "docs/product-spec.md");
  }
});

test("parseRepoManifest rejects malformed roots, wrong versions/profiles/modes, and invalid docs or verification fields", () => {
  const invalidCases: Array<{ label: string; raw: unknown }> = [
    { label: "null", raw: null },
    { label: "array", raw: [] },
    { label: "string", raw: "manifest" },
    { label: "schemaVersion 2", raw: { ...makeValidManifest(), schemaVersion: 2 } },
    { label: "schemaVersion string", raw: { ...makeValidManifest(), schemaVersion: "1" } },
    { label: "wrong docsProfile", raw: { ...makeValidManifest(), docsProfile: "paseo-factory-v2" } },
    { label: "wrong mode", raw: { ...makeValidManifest(), mode: "drifted" } },
    {
      label: "wrong docs.entry",
      raw: makeValidManifest({ docs: { entry: "README.md", claudeShim: "CLAUDE.md" } }),
    },
    {
      label: "wrong docs.claudeShim",
      raw: makeValidManifest({ docs: { entry: "AGENTS.md", claudeShim: "GEMINI.md" } }),
    },
    {
      label: "invalid docs.architecture",
      raw: makeValidManifest({
        docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md", architecture: "DESIGN.md" },
      }),
    },
    {
      label: "empty verification.fastSlice",
      raw: makeValidManifest({ verification: { fastSlice: "   " } }),
    },
    {
      label: "empty verification.fullGate",
      raw: makeValidManifest({ verification: { fullGate: "" } }),
    },
    {
      label: "empty verification.sequentialFlag",
      raw: makeValidManifest({ verification: { sequentialFlag: "" } }),
    },
    {
      label: "missing alignedAt without placeholder option",
      raw: { ...makeValidManifest(), alignedAt: "" },
    },
    {
      label: "non-ISO alignedAt without placeholder option",
      raw: { ...makeValidManifest(), alignedAt: "not-a-date" },
    },
    {
      label: "uppercase docsDigest without placeholder option",
      raw: { ...makeValidManifest(), docsDigest: "A".repeat(64) },
    },
    {
      label: "short docsDigest without placeholder option",
      raw: { ...makeValidManifest(), docsDigest: "abcd" },
    },
  ];

  for (const { label, raw } of invalidCases) {
    const res = parseRepoManifest(raw);
    assert.equal(res.ok, false, `expected parseRepoManifest to reject ${label}`);
    if (!res.ok) {
      assert.ok(res.errors.length > 0, `expected error messages for ${label}`);
    }
  }
});

test("parseRepoManifest allows placeholder provenance ONLY when allowPlaceholderProvenance is true", () => {
  const placeholder = {
    schemaVersion: 1,
    docsProfile: REPO_DOCS_PROFILE,
    mode: "aligned",
    docs: {
      entry: "AGENTS.md",
      claudeShim: "CLAUDE.md",
      architecture: "ARCHITECTURE.md",
    },
    verification: { fastSlice: "npm run typecheck" },
    defaults: {},
  };

  assert.equal(parseRepoManifest(placeholder).ok, false);
  assert.equal(parseRepoManifest({ ...placeholder, alignedAt: "pending", docsDigest: "pending" }).ok, false);

  const allowedMissing = parseRepoManifest(placeholder, { allowPlaceholderProvenance: true });
  assert.equal(allowedMissing.ok, true);

  const allowedPlaceholder = parseRepoManifest(
    { ...placeholder, alignedAt: "pending", docsDigest: "pending" },
    { allowPlaceholderProvenance: true },
  );
  assert.equal(allowedPlaceholder.ok, true);
});

test("parseRepoManifest rejects all forbidden authority/lane/secret keys at top-level and nested levels", () => {
  for (const key of DOCS_ALIGNMENT_FORBIDDEN_MANIFEST_KEYS) {
    const topLevel = { ...makeValidManifest(), [key]: { enabled: true } };
    const topRes = parseRepoManifest(topLevel);
    assert.equal(topRes.ok, false, `top-level forbidden key '${key}' must be rejected`);

    const nestedDefaults = makeValidManifest({
      defaults: {
        recommendedSkillPacks: ["expo"],
        ...({ [key]: "forbidden" } as Record<string, unknown>),
      },
    });
    const nestedRes = parseRepoManifest(nestedDefaults);
    assert.equal(nestedRes.ok, false, `nested forbidden key '${key}' in defaults must be rejected`);

    const nestedDeep = {
      ...makeValidManifest(),
      verification: {
        fastSlice: "npm test",
        extra: [{ [key]: true }],
      },
    };
    const deepRes = parseRepoManifest(nestedDeep);
    assert.equal(deepRes.ok, false, `deeply nested forbidden key '${key}' must be rejected`);
  }
});

test("containsAbsolutePath and parseRepoManifest reject absolute paths and '..' path traversal", () => {
  const absPaths = [
    "/Users/alice/repo/docs/spec.md",
    "/home/bob/project/AGENTS.md",
    "/var/tmp/file",
    "/tmp/secret",
    "/opt/tool",
    "/etc/passwd",
    "/relative-root-slash",
    "C:\\Users\\alice\\repo\\file",
    "D:/work/repo/file",
    "\\\\server\\share\\file",
  ];

  for (const abs of absPaths) {
    assert.equal(containsAbsolutePath(abs), true, `containsAbsolutePath must flag ${abs}`);

    const badProductSpec = parseRepoManifest(
      makeValidManifest({
        docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md", productSpec: abs },
      }),
    );
    assert.equal(badProductSpec.ok, false, `docs.productSpec must reject ${abs}`);

    const badWorktreeInclude = parseRepoManifest(
      makeValidManifest({
        defaults: { worktreeInclude: [abs] },
      }),
    );
    assert.equal(badWorktreeInclude.ok, false, `defaults.worktreeInclude must reject ${abs}`);
  }

  for (const rel of ["AGENTS.md", "docs/product-spec.md", ".env.example", "packages/app/config.json"]) {
    assert.equal(containsAbsolutePath(rel), false, `containsAbsolutePath must allow relative path ${rel}`);
  }

  const traversalCases = ["../outside.md", "docs/../../etc/passwd", "sub/../escape"];
  for (const trav of traversalCases) {
    const badDoc = parseRepoManifest(
      makeValidManifest({
        docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md", productSpec: trav },
      }),
    );
    assert.equal(badDoc.ok, false, `docs.productSpec must reject traversal ${trav}`);

    const badInclude = parseRepoManifest(
      makeValidManifest({
        defaults: { worktreeInclude: [trav] },
      }),
    );
    assert.equal(badInclude.ok, false, `defaults.worktreeInclude must reject traversal ${trav}`);
  }
});

test("parseRepoManifest rejects embedded secrets across manifest fields", () => {
  const secretPayloads = [
    "npm test # ghp_1234567890abcdef123456",
    "Bearer supersecrettoken12345",
    "https://alice:hunter2@github.com/org/repo.git",
    "GITHUB_TOKEN=ghp_abcdef1234567890abcdef12",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
  ];

  for (const secret of secretPayloads) {
    const res = parseRepoManifest(
      makeValidManifest({
        verification: { fastSlice: secret },
      }),
    );
    assert.equal(res.ok, false, `manifest with embedded secret must be rejected: ${secret.slice(0, 20)}`);
  }
});

test("readRepoManifest handles missing, valid, malformed JSON, symlinks, and oversize manifests", (t) => {
  const emptyDir = makeTempDir("docs-alignment-read-missing-");
  disposeDir(t, emptyDir);
  assert.deepEqual(readRepoManifest(emptyDir).ok, false);
  const missingRes = readRepoManifest(emptyDir);
  if (!missingRes.ok) {
    assert.equal(missingRes.code, "missing");
  }

  const validManifest = makeValidManifest();
  const validDir = writeDocsFixture(t, {
    [REPO_MANIFEST_PATH]: JSON.stringify(validManifest, null, 2),
  });
  const okRes = readRepoManifest(validDir);
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.manifest.docsDigest, SAMPLE_DIGEST);
  }

  const corruptDir = writeDocsFixture(t, {
    [REPO_MANIFEST_PATH]: "{not valid json",
  });
  const corruptRes = readRepoManifest(corruptDir);
  assert.equal(corruptRes.ok, false);
  if (!corruptRes.ok) {
    assert.equal(corruptRes.code, "invalid");
  }

  const symlinkDir = writeDocsFixture(t, {
    "target.json": JSON.stringify(validManifest),
  });
  mkdirSync(join(symlinkDir, ".paseo-factory"), { recursive: true });
  symlinkSync(join(symlinkDir, "target.json"), join(symlinkDir, REPO_MANIFEST_PATH));
  const symlinkRes = readRepoManifest(symlinkDir);
  assert.equal(symlinkRes.ok, false);
  if (!symlinkRes.ok) {
    assert.equal(symlinkRes.code, "invalid");
  }

  const hugeManifest = makeValidManifest({
    defaults: {
      worktreeInclude: ["a".repeat(DOCS_ALIGNMENT_MANIFEST_MAX_BYTES + 100)],
    },
  });
  const hugeDir = writeDocsFixture(t, {
    [REPO_MANIFEST_PATH]: JSON.stringify(hugeManifest),
  });
  const hugeRes = readRepoManifest(hugeDir);
  assert.equal(hugeRes.ok, false);
  if (!hugeRes.ok) {
    assert.equal(hugeRes.code, "invalid");
  }
});

test("computeDocsDigest is deterministic, normalizes line endings/whitespace, rejects symlinks, and ignores product files", (t) => {
  const docs: RepoManifestDocs = {
    entry: "AGENTS.md",
    claudeShim: "CLAUDE.md",
    architecture: "ARCHITECTURE.md",
    productSpec: "docs/product-spec.md",
  };

  const dirA = writeDocsFixture(t, {
    "AGENTS.md": "# Repo Rules\n- Run `npm test`\n",
    "CLAUDE.md": "@AGENTS.md\n",
    "ARCHITECTURE.md": "# Architecture\nLayer 1\n",
    "docs/product-spec.md": "# Product\nSpec v1\n",
    "package.json": JSON.stringify({ name: "app", version: "1.0.0" }),
    "src/index.ts": "export const value = 1;\n",
    "README.md": "# Initial README\n",
  });

  // Identical content with CRLF, trailing spaces, and extra trailing newlines
  const dirB = writeDocsFixture(t, {
    "AGENTS.md": "# Repo Rules   \r\n- Run `npm test`\t \r\n\r\n",
    "CLAUDE.md": "@AGENTS.md   \r\n\r\n",
    "ARCHITECTURE.md": "# Architecture  \r\nLayer 1\r\n",
    "docs/product-spec.md": "# Product\r\nSpec v1   \r\n\r\n",
    "package.json": JSON.stringify({ name: "app", version: "9.9.9" }),
    "src/index.ts": "export const value = 999999;\n",
    "README.md": "# Completely different README\n",
  });

  const digestA = computeDocsDigest(dirA, docs);
  const digestB = computeDocsDigest(dirB, docs);
  assert.match(digestA, /^[a-f0-9]{64}$/);
  assert.equal(digestA, digestB);

  // Mutating product source files & package.json in dirA does not alter digest
  writeFileSync(join(dirA, "src/index.ts"), "export const changed = true;\n");
  writeFileSync(join(dirA, "package.json"), JSON.stringify({ name: "app", version: "2.0.0" }));
  writeFileSync(join(dirA, "README.md"), "# Mutated\n");
  assert.equal(computeDocsDigest(dirA, docs), digestA);

  // Mutating a tracked doc changes the digest
  writeFileSync(join(dirA, "ARCHITECTURE.md"), "# Architecture\nLayer 2\n");
  assert.notEqual(computeDocsDigest(dirA, docs), digestA);

  // Symlinked doc file is rejected
  const symDir = writeDocsFixture(t, {
    "AGENTS.md": "# Rules\n",
    "secret.txt": "outside",
  });
  symlinkSync(join(symDir, "secret.txt"), join(symDir, "CLAUDE.md"));
  assert.throws(() => computeDocsDigest(symDir, { entry: "AGENTS.md", claudeShim: "CLAUDE.md" }));
});

test("stampRepoManifestProvenance stamps alignedAt and canonical docsDigest without mutating input", (t) => {
  const dir = makeTempDir("docs-alignment-stamp-");
  disposeDir(t, dir);
  writeFileSync(join(dir, "AGENTS.md"), "# Rules\n");
  writeFileSync(join(dir, "CLAUDE.md"), "@AGENTS.md\n");
  const unstamped = makeValidManifest({
    alignedAt: "1970-01-01T00:00:00.000Z",
    docs: { entry: "AGENTS.md", claudeShim: "CLAUDE.md" },
    docsDigest: "0".repeat(64),
  });

  const stamped = stampRepoManifestProvenance(unstamped, dir, "2026-12-20T10:11:12.000Z");
  assert.equal(stamped.alignedAt, "2026-12-20T10:11:12.000Z");
  assert.equal(stamped.docsDigest, computeDocsDigest(dir, unstamped.docs));
  assert.equal(unstamped.docsDigest, "0".repeat(64));

  const autoStamped = stampRepoManifestProvenance(unstamped, dir);
  assert.ok(!Number.isNaN(Date.parse(autoStamped.alignedAt)));
  assert.equal(autoStamped.docsDigest, stamped.docsDigest);
});

test("renderBootstrapDocs produces <25 line AGENTS.md, strict @AGENTS.md CLAUDE.md, and valid stamped bootstrap manifest", (t) => {
  const dir = makeTempDir("docs-alignment-bootstrap-render-");
  disposeDir(t, dir);

  const rendered = renderBootstrapDocs(dir, "my-app");
  assert.ok(rendered.files["AGENTS.md"].split("\n").length < 25);
  assert.equal(rendered.files["CLAUDE.md"].trim(), "@AGENTS.md");
  assert.equal(rendered.manifest.mode, "bootstrap");
  assert.deepEqual(rendered.manifest.docs, {
    entry: "AGENTS.md",
    claudeShim: "CLAUDE.md",
  });
  assert.deepEqual(rendered.manifest.verification, {});
  assert.deepEqual(rendered.manifest.defaults, {});

  writeFileSync(join(dir, "AGENTS.md"), rendered.files["AGENTS.md"], "utf8");
  writeFileSync(join(dir, "CLAUDE.md"), rendered.files["CLAUDE.md"], "utf8");
  mkdirSync(join(dir, ".paseo-factory"), { recursive: true });
  writeFileSync(join(dir, REPO_MANIFEST_PATH), rendered.files[REPO_MANIFEST_PATH], "utf8");

  const parsed = readRepoManifest(dir);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.manifest.docsDigest, computeDocsDigest(dir, parsed.manifest.docs));
  }
});
