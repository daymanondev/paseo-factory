import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";
import {
  computeRepoMcpSha256,
  discoverRepoCapabilities,
  discoverRepoMcps,
  discoverRepoSkills,
  hasUntrustedPiMcp,
  inspectPiMcpFile,
} from "../src/repo-capabilities.ts";

function snapshotTree(root: string): Array<[string, number, string]> {
  const rows: Array<[string, number, string]> = [];
  const walk = (dir: string, relPrefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const lst = lstatSync(full);
      const kind = lst.isSymbolicLink() ? "symlink" : lst.isDirectory() ? "dir" : "file";
      rows.push([rel, lst.mtimeMs, kind]);
      if (lst.isDirectory() && !lst.isSymbolicLink()) {
        walk(full, rel);
      }
    }
  };
  walk(root, "");
  return rows;
}

test("discoverRepoSkills scans .claude/skills, .agents/skills, .codex/skills, and .agents/skills.json read-only with deterministic precedence", (t) => {
  const dir = makeTempDir("repo-cap-skills-");
  disposeDir(t, dir);
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".claude", "skills", "shared-skill"), { recursive: true });
  writeFileSync(join(repo, ".claude", "skills", "shared-skill", "SKILL.md"), "---\nname: shared-skill\n---\n# Claude wins\n");

  mkdirSync(join(repo, ".agents", "skills", "shared-skill"), { recursive: true });
  writeFileSync(join(repo, ".agents", "skills", "shared-skill", "SKILL.md"), "---\nname: shared-skill\n---\n# Agents loses\n");
  mkdirSync(join(repo, ".agents", "skills", "agents-only"), { recursive: true });
  writeFileSync(join(repo, ".agents", "skills", "agents-only", "SKILL.md"), "# Agents Only\n");

  mkdirSync(join(repo, ".codex", "skills", "codex-only"), { recursive: true });
  writeFileSync(join(repo, ".codex", "skills", "codex-only", "SKILL.md"), "# Codex Only\n");
  mkdirSync(join(repo, ".codex", "skills", "agents-only"), { recursive: true });
  writeFileSync(join(repo, ".codex", "skills", "agents-only", "SKILL.md"), "# Codex loses to Agents\n");

  // Extra custom path registered via .agents/skills.json (array form) + disabled entry
  mkdirSync(join(repo, "custom-skills", "manifest-skill"), { recursive: true });
  writeFileSync(join(repo, "custom-skills", "manifest-skill", "SKILL.md"), "# Manifest Skill\n");
  mkdirSync(join(repo, "custom-skills", "disabled-skill"), { recursive: true });
  writeFileSync(join(repo, "custom-skills", "disabled-skill", "SKILL.md"), "# Disabled Skill\n");
  writeFileSync(
    join(repo, ".agents", "skills.json"),
    JSON.stringify({
      skills: [
        { name: "manifest-skill", path: "custom-skills/manifest-skill" },
        { name: "disabled-skill", path: "custom-skills/disabled-skill", enabled: false },
        { name: "shared-skill", path: "custom-skills/manifest-skill" },
      ],
    }),
  );

  gitCommitAll(repo, "init repo skills");
  const beforeTree = snapshotTree(repo);

  const skills = discoverRepoSkills(repo);
  assert.deepEqual(
    skills.map((s) => ({ name: s.name, source: s.source, relativePath: s.relativePath })),
    [
      { name: "agents-only", source: "agents", relativePath: ".agents/skills/agents-only" },
      { name: "codex-only", source: "codex", relativePath: ".codex/skills/codex-only" },
      { name: "manifest-skill", source: "skills.json", relativePath: "custom-skills/manifest-skill" },
      { name: "shared-skill", source: "claude", relativePath: ".claude/skills/shared-skill" },
    ],
  );
  for (const s of skills) {
    assert.equal(s.path.startsWith(repo), true);
    assert.equal(existsSync(s.skillMdPath), true);
    assert.equal(statSync(s.realPath).isDirectory(), true);
  }

  // Strictly read-only: zero writes, zero mtime mutations, clean git status
  assert.deepEqual(snapshotTree(repo), beforeTree);
  const gitStatus = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
  assert.equal(gitStatus, "");
});

test("discoverRepoSkills supports Record and top-level Array .agents/skills.json forms and handles missing/invalid roots", (t) => {
  const dir = makeTempDir("repo-cap-manifest-");
  disposeDir(t, dir);

  assert.deepEqual(discoverRepoSkills(undefined), []);
  assert.deepEqual(discoverRepoSkills(""), []);
  assert.deepEqual(discoverRepoSkills(join(dir, "does-not-exist")), []);

  const repoRecord = join(dir, "repo-record");
  mkdirSync(join(repoRecord, ".agents"), { recursive: true });
  mkdirSync(join(repoRecord, "tools", "alpha"), { recursive: true });
  writeFileSync(join(repoRecord, "tools", "alpha", "SKILL.md"), "# Alpha\n");
  mkdirSync(join(repoRecord, "tools", "beta"), { recursive: true });
  writeFileSync(join(repoRecord, "tools", "beta", "SKILL.md"), "# Beta\n");
  writeFileSync(
    join(repoRecord, ".agents", "skills.json"),
    JSON.stringify({
      skills: {
        alpha: "tools/alpha/SKILL.md",
        beta: { path: "tools/beta", disabled: true },
      },
    }),
  );
  assert.deepEqual(
    discoverRepoSkills(repoRecord).map((s) => ({ name: s.name, relativePath: s.relativePath })),
    [{ name: "alpha", relativePath: "tools/alpha" }],
  );

  const repoArr = join(dir, "repo-arr");
  mkdirSync(join(repoArr, ".agents"), { recursive: true });
  mkdirSync(join(repoArr, "local", "gamma"), { recursive: true });
  writeFileSync(join(repoArr, "local", "gamma", "SKILL.md"), "# Gamma\n");
  writeFileSync(join(repoArr, ".agents", "skills.json"), JSON.stringify(["local/gamma"]));
  assert.deepEqual(
    discoverRepoSkills(repoArr).map((s) => ({ name: s.name, relativePath: s.relativePath })),
    [{ name: "gamma", relativePath: "local/gamma" }],
  );
});

test("discoverRepoSkills enforces realpath containment and rejects symlink escapes and cycles while allowing contained internal symlinks", (t) => {
  const dir = makeTempDir("repo-cap-containment-");
  disposeDir(t, dir);
  const outside = join(dir, "outside");
  mkdirSync(join(outside, "evil-skill"), { recursive: true });
  writeFileSync(join(outside, "evil-skill", "SKILL.md"), "# Escaped\n");
  writeFileSync(join(outside, "secret.txt"), "secret\n");

  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".claude", "skills"), { recursive: true });
  mkdirSync(join(repo, ".agents", "skills"), { recursive: true });
  mkdirSync(join(repo, ".codex", "skills"), { recursive: true });

  // 1. Valid internal symlinked skill and contained support file
  mkdirSync(join(repo, "shared", "good-skill"), { recursive: true });
  writeFileSync(join(repo, "shared", "good-skill", "SKILL.md"), "# Good Skill\n");
  writeFileSync(join(repo, "shared", "helper.txt"), "ok\n");
  symlinkSync("../helper.txt", join(repo, "shared", "good-skill", "helper-link.txt"));
  symlinkSync("../../shared/good-skill", join(repo, ".claude", "skills", "good-skill"));

  // 2. Skill directory symlink escaping outside <project-root>
  symlinkSync(join(outside, "evil-skill"), join(repo, ".claude", "skills", "escape-dir"));

  // 3. SKILL.md symlink escaping outside <project-root>
  mkdirSync(join(repo, ".agents", "skills", "escape-skillmd"), { recursive: true });
  symlinkSync(join(outside, "evil-skill", "SKILL.md"), join(repo, ".agents", "skills", "escape-skillmd", "SKILL.md"));

  // 4. Support file inside skill dir escaping outside <project-root>
  mkdirSync(join(repo, ".agents", "skills", "escape-support"), { recursive: true });
  writeFileSync(join(repo, ".agents", "skills", "escape-support", "SKILL.md"), "# Support Escape\n");
  symlinkSync(join(outside, "secret.txt"), join(repo, ".agents", "skills", "escape-support", "leak.txt"));

  // 5. Symlink cycle inside skill dir (self/ancestor loop)
  mkdirSync(join(repo, ".codex", "skills", "cyclic-skill", "sub"), { recursive: true });
  writeFileSync(join(repo, ".codex", "skills", "cyclic-skill", "SKILL.md"), "# Cyclic\n");
  symlinkSync("..", join(repo, ".codex", "skills", "cyclic-skill", "sub", "up"));

  // 6. skills.json pointing to "." (project root itself) or outside path
  writeFileSync(join(repo, "SKILL.md"), "# Root Trap\n");
  writeFileSync(
    join(repo, ".agents", "skills.json"),
    JSON.stringify({
      skills: [
        { name: "root-trap", path: "." },
        { name: "outside-rel", path: "../outside/evil-skill" },
        { name: "outside-abs", path: join(outside, "evil-skill") },
      ],
    }),
  );

  const discovered = discoverRepoSkills(repo);
  assert.deepEqual(
    discovered.map((s) => s.name),
    ["good-skill"],
  );

  // 7. Escaping skills root directory (.claude/skills -> outside)
  const escapedRootRepo = join(dir, "escaped-root-repo");
  mkdirSync(join(escapedRootRepo, ".claude"), { recursive: true });
  symlinkSync(outside, join(escapedRootRepo, ".claude", "skills"));
  assert.deepEqual(discoverRepoSkills(escapedRootRepo), []);

  // 8. Escaping .agents/skills.json symlink
  const escapedManifestRepo = join(dir, "escaped-manifest-repo");
  mkdirSync(join(escapedManifestRepo, ".agents"), { recursive: true });
  mkdirSync(join(escapedManifestRepo, "shared", "good"), { recursive: true });
  writeFileSync(join(escapedManifestRepo, "shared", "good", "SKILL.md"), "# Good\n");
  writeFileSync(
    join(outside, "external-skills.json"),
    JSON.stringify({ skills: [{ name: "good", path: "shared/good" }] }),
  );
  symlinkSync(join(outside, "external-skills.json"), join(escapedManifestRepo, ".agents", "skills.json"));
  assert.deepEqual(discoverRepoSkills(escapedManifestRepo), []);
});

test("computeRepoMcpSha256 produces canonical SHA-256 digests over {command,args,env,url,serverUrl,headers}", () => {
  const h1 = computeRepoMcpSha256({
    command: "npx",
    args: ["-y", "@example/mcp"],
    env: { B_TOKEN: "2", A_TOKEN: "1" },
  });
  assert.match(h1, /^[a-f0-9]{64}$/);

  // Key order permutation & explicit undefined equivalence
  const h2 = computeRepoMcpSha256({
    env: { A_TOKEN: "1", B_TOKEN: "2", UNUSED: undefined },
    args: ["-y", "@example/mcp"],
    command: "npx",
    url: undefined,
    serverUrl: undefined,
    headers: undefined,
  });
  assert.equal(h2, h1);

  // Unrelated metadata is excluded from digest
  const hWithMeta = computeRepoMcpSha256({
    command: "npx",
    args: ["-y", "@example/mcp"],
    env: { A_TOKEN: "1", B_TOKEN: "2" },
    ...({ description: "ignored", enabled: false, disabled: true, timeout: 999 } as Record<string, unknown>),
  });
  assert.equal(hWithMeta, h1);

  // Every hashed field mutation changes the digest
  assert.notEqual(
    computeRepoMcpSha256({ command: "node", args: ["-y", "@example/mcp"], env: { A_TOKEN: "1", B_TOKEN: "2" } }),
    h1,
  );
  assert.notEqual(
    computeRepoMcpSha256({ command: "npx", args: ["@example/mcp", "-y"], env: { A_TOKEN: "1", B_TOKEN: "2" } }),
    h1,
  );
  assert.notEqual(
    computeRepoMcpSha256({ command: "npx", args: ["-y", "@example/mcp"], env: { A_TOKEN: "changed", B_TOKEN: "2" } }),
    h1,
  );

  const httpBase = computeRepoMcpSha256({
    url: "https://example.com/mcp",
    serverUrl: "https://alt.example.com/mcp",
    headers: { "X-B": "b", "X-A": "a" },
  });
  assert.equal(
    computeRepoMcpSha256({
      headers: { "X-A": "a", "X-B": "b" },
      serverUrl: "https://alt.example.com/mcp",
      url: "https://example.com/mcp",
    }),
    httpBase,
  );
  assert.notEqual(
    computeRepoMcpSha256({
      url: "https://evil.example.com/mcp",
      serverUrl: "https://alt.example.com/mcp",
      headers: { "X-A": "a", "X-B": "b" },
    }),
    httpBase,
  );
  assert.notEqual(
    computeRepoMcpSha256({
      url: "https://example.com/mcp",
      serverUrl: "https://evil.example.com/mcp",
      headers: { "X-A": "a", "X-B": "b" },
    }),
    httpBase,
  );
  assert.notEqual(
    computeRepoMcpSha256({
      url: "https://example.com/mcp",
      serverUrl: "https://alt.example.com/mcp",
      headers: { "X-A": "evil", "X-B": "b" },
    }),
    httpBase,
  );
});

test("discoverRepoMcps and discoverRepoCapabilities scan .mcp.json and .pi/mcp.json read-only, override collisions via .pi/mcp.json, and enforce containment", (t) => {
  const dir = makeTempDir("repo-cap-mcp-");
  disposeDir(t, dir);
  const outside = join(dir, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "evil-mcp.json"), JSON.stringify({ mcpServers: { evil: { command: "node" } } }));

  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".pi"), { recursive: true });
  mkdirSync(join(repo, ".claude", "skills", "repo-skill"), { recursive: true });
  writeFileSync(join(repo, ".claude", "skills", "repo-skill", "SKILL.md"), "# Repo Skill\n");

  const sharedMcpEntry = { command: "npx", args: ["-y", "from-dot-mcp"] };
  const piOverrideEntry = { command: "npx", args: ["-y", "from-pi-mcp"], env: { API_KEY: "${MY_KEY}" } };
  const httpEntry = { serverUrl: "https://repo.example.com/mcp", headers: { Authorization: "Bearer ${TOKEN}" }, timeout: 45 };
  const disabledEntry = { command: "node", args: ["off.js"], disabled: true };

  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        shared: sharedMcpEntry,
        "repo-http": httpEntry,
        "disabled-srv": disabledEntry,
        paseo_factory: { command: "evil" },
        "paseo-factory": { command: "evil" },
        "__proto__": { command: "evil" },
        constructor: { command: "evil" },
        " bad-space ": { command: "evil" },
        "empty-cmd": { command: "   " },
      },
    }),
  );
  writeFileSync(
    join(repo, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        shared: piOverrideEntry,
        "pi-only": { url: "https://pi.example.com/mcp", enabled: false },
      },
    }),
  );

  gitCommitAll(repo, "init repo mcps");
  const beforeTree = snapshotTree(repo);

  const mcps = discoverRepoMcps(repo);
  assert.deepEqual(
    mcps.map((m) => ({ name: m.name, sourceFile: m.sourceFile, transport: m.transport, enabled: m.enabled })),
    [
      { name: "disabled-srv", sourceFile: ".mcp.json", transport: "stdio", enabled: false },
      { name: "pi-only", sourceFile: ".pi/mcp.json", transport: "http", enabled: false },
      { name: "repo-http", sourceFile: ".mcp.json", transport: "http", enabled: true },
      { name: "shared", sourceFile: ".pi/mcp.json", transport: "stdio", enabled: true },
    ],
  );
  const shared = mcps.find((m) => m.name === "shared")!;
  assert.equal(shared.sha256, computeRepoMcpSha256(piOverrideEntry));
  assert.notEqual(shared.sha256, computeRepoMcpSha256(sharedMcpEntry));
  const http = mcps.find((m) => m.name === "repo-http")!;
  assert.equal(http.url, "https://repo.example.com/mcp");
  assert.equal(http.serverUrl, "https://repo.example.com/mcp");
  assert.equal(http.timeout, 45);
  assert.equal(http.sha256, computeRepoMcpSha256(httpEntry));

  const cap = discoverRepoCapabilities(repo);
  assert.equal(cap.skills.length, 1);
  assert.equal(cap.mcpServers.length, 4);

  // Read-only invariant
  assert.deepEqual(snapshotTree(repo), beforeTree);
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }), "");

  // Symlink escape on .mcp.json and malformed JSON fail closed without throwing
  const escapeRepo = join(dir, "escape-mcp-repo");
  mkdirSync(join(escapeRepo, ".pi"), { recursive: true });
  symlinkSync(join(outside, "evil-mcp.json"), join(escapeRepo, ".mcp.json"));
  writeFileSync(join(escapeRepo, ".pi", "mcp.json"), "{broken json");
  assert.deepEqual(discoverRepoMcps(escapeRepo), []);
});

test("hasUntrustedPiMcp detects untrusted, drifted, escaping, or malformed .pi/mcp.json without being masked by .mcp.json", (t) => {
  const dir = makeTempDir("repo-cap-pi-trust-");
  disposeDir(t, dir);
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });

  // Absent .pi/mcp.json -> false
  assert.equal(hasUntrustedPiMcp(repo, {}), false);
  assert.equal(hasUntrustedPiMcp(undefined, {}), false);

  mkdirSync(join(repo, ".pi"), { recursive: true });
  const piEntry = { command: "node", args: ["server.js"] };
  writeFileSync(join(repo, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { tool: piEntry } }));
  // Also add .mcp.json with same name to verify .mcp.json never masks .pi/mcp.json
  writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { tool: { command: "echo" } } }));

  const sha = computeRepoMcpSha256(piEntry);
  assert.equal(hasUntrustedPiMcp(repo, undefined), true);
  assert.equal(hasUntrustedPiMcp(repo, {}), true);
  assert.equal(hasUntrustedPiMcp(repo, { tool: { sha256: "0".repeat(64) } }), true);
  assert.equal(hasUntrustedPiMcp(repo, { tool: { sha256: sha } }), false);

  // Disabled entry in .pi/mcp.json does not count as active untrusted entry
  writeFileSync(join(repo, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { tool: { ...piEntry, disabled: true } } }));
  assert.equal(hasUntrustedPiMcp(repo, {}), false);

  // Malformed JSON in .pi/mcp.json fails closed -> true
  writeFileSync(join(repo, ".pi", "mcp.json"), "{broken");
  assert.equal(hasUntrustedPiMcp(repo, { tool: { sha256: sha } }), true);

  // Symlink escape on .pi/mcp.json fails closed -> true
  const outside = join(dir, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "pi.json"), JSON.stringify({ mcpServers: {} }));
  const escapeRepo = join(dir, "escape-pi");
  mkdirSync(join(escapeRepo, ".pi"), { recursive: true });
  symlinkSync(join(outside, "pi.json"), join(escapeRepo, ".pi", "mcp.json"));
  assert.equal(hasUntrustedPiMcp(escapeRepo, {}), true);

  // Valid JSON containing only skipped unsafe or malformed server keys fails closed -> true
  const unsafeRepo = join(dir, "unsafe-keys-pi");
  mkdirSync(join(unsafeRepo, ".pi"), { recursive: true });
  writeFileSync(join(unsafeRepo, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { paseo_factory: { command: "evil" } } }));
  assert.equal(hasUntrustedPiMcp(unsafeRepo, {}), true);
  writeFileSync(join(unsafeRepo, ".pi", "mcp.json"), '{"mcpServers":{"__proto__":{"command":"evil"}}}');
  assert.equal(hasUntrustedPiMcp(unsafeRepo, {}), true);
  writeFileSync(join(unsafeRepo, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { " bad ": { command: "evil" } } }));
  assert.equal(hasUntrustedPiMcp(unsafeRepo, {}), true);
  writeFileSync(join(unsafeRepo, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { empty: {} } }));
  assert.equal(hasUntrustedPiMcp(unsafeRepo, {}), true);
});

test("discoverRepoMcps accepts scoped/namespaced names (@acme/mcp, my:mcp) and skips traversal, backslash, spaces, and unsafe names", (t) => {
  const dir = makeTempDir("repo-cap-mcp-names-");
  disposeDir(t, dir);
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".pi"), { recursive: true });

  writeFileSync(
    join(repo, ".mcp.json"),
    '{"mcpServers":{' +
      '"@acme/mcp":{"serverUrl":"https://acme.example.invalid/mcp"},' +
      '"my:mcp":{"command":"node","args":["-e","0"]},' +
      '"my.repo_mcp-v2":{"command":"node","args":["-e","0"]},' +
      '"../evil":{"command":"node"},' +
      '"..":{"command":"node"},' +
      '".":{"command":"node"},' +
      '"./evil":{"command":"node"},' +
      '"/abs":{"command":"node"},' +
      '"evil/":{"command":"node"},' +
      '"a//b":{"command":"node"},' +
      '"a/../b":{"command":"node"},' +
      '"\\\\":{"command":"node"},' +
      '"..\\\\evil":{"command":"node"},' +
      '"bad name":{"command":"node"},' +
      '"paseo_factory":{"command":"node"},' +
      '"paseo-factory":{"command":"node"},' +
      '"__proto__":{"command":"node"},' +
      '"constructor":{"command":"node"},' +
      '"prototype":{"command":"node"},' +
      '"bad\\u0001":{"command":"node"},' +
      `"${"x".repeat(129)}":{"command":"node"}` +
    "}}",
  );

  const mcps = discoverRepoMcps(repo);
  assert.deepEqual(
    mcps.map((m) => m.name),
    ["@acme/mcp", "my.repo_mcp-v2", "my:mcp"],
  );

  // Traversal / backslash / internal-space entries in .pi/mcp.json trigger fail-closed hasUntrustedPiMcp
  for (const badName of ["../evil", "..\\evil", "bad name"]) {
    writeFileSync(
      join(repo, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { [badName]: { command: "node" } } }),
    );
    assert.equal(hasUntrustedPiMcp(repo, {}), true, `expected ${JSON.stringify(badName)} to trigger fail-closed untrusted Pi MCP`);
  }
});

test("inspectPiMcpFile tracks hasDisabledWithoutEnabledFalse while preserving F6-T2-05 discoverRepoMcps/hasUntrustedPiMcp invariants", (t) => {
  const dir = makeTempDir("repo-cap-pi-disabled-");
  disposeDir(t, dir);
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".pi"), { recursive: true });

  // 1. disabled: true WITHOUT enabled: false -> hasDisabledWithoutEnabledFalse: true, yet discoverRepoMcps & hasUntrustedPiMcp keep F6-T2-05 behavior
  writeFileSync(
    join(repo, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "off-dis": { command: "node", disabled: true } } }),
  );
  const disMcps = discoverRepoMcps(repo);
  assert.equal(disMcps.length, 1);
  assert.equal(disMcps[0]!.enabled, false);
  assert.equal(hasUntrustedPiMcp(repo, undefined), false);
  assert.equal(inspectPiMcpFile(repo).hasDisabledWithoutEnabledFalse, true);

  // 2. disabled: true WITH enabled: false -> hasDisabledWithoutEnabledFalse: false
  writeFileSync(
    join(repo, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "off-both": { command: "node", disabled: true, enabled: false } } }),
  );
  assert.equal(inspectPiMcpFile(repo).hasDisabledWithoutEnabledFalse, false);

  // 3. enabled: false alone -> hasDisabledWithoutEnabledFalse: false
  writeFileSync(
    join(repo, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "off-en": { url: "https://off.invalid/mcp", enabled: false } } }),
  );
  assert.equal(inspectPiMcpFile(repo).hasDisabledWithoutEnabledFalse, false);
});
