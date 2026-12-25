import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyProviderExecutionFence, CODEX_NO_MEMORY_WRAP, injectSessionEnv, MOBILE_CODEX_LEAD_WRAP, MOBILE_CODEX_WRAP } from "../plugin/server/roles.ts";

for (const role of ["supervisor", "lead", "agent"] as const) {
  for (const provider of ["opencode", "copilot"] as const) {
    if (provider === "copilot" && role === "agent") continue;
    for (const host of ["modern", "legacy"] as const) {
      test(`${host} ${provider} ${role} retains effective seat options`, () => {
        const root = mkdtempSync(join(tmpdir(), "roles-options-"));
        try {
          const config = applyProviderExecutionFence({
            provider, cwd: root,
            featureValues: { auto_accept: true, fast_mode: true },
            providerOptions: { custom: "preserved" },
          }, { role, stateDir: root, userHome: root, correlationId: "test", projectSlug: "test" });
          // Modern hosts read providerOptions; older hosts read composer featureValues.
          const options: Record<string, unknown> = host === "modern" ? config.providerOptions : config.featureValues;
          assert.equal(options.auto_accept, provider === "copilot" && (role === "supervisor" || role === "lead") ? false : true);
          assert.equal(options.fast_mode, host === "legacy" ? true : undefined);
          assert.deepEqual(config.featureValues, { auto_accept: provider === "copilot" ? false : true, fast_mode: true });
          assert.equal(config.providerOptions.custom, "preserved");
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  }
}

for (const role of ["supervisor", "lead", "agent"] as const) {
  for (const autoAccept of [undefined, false, true]) {
    test(`OpenCode ${role} default/toggle ${autoAccept} reaches both host formats`, () => {
      const root = mkdtempSync(join(tmpdir(), "roles-options-"));
      try {
        const result = applyProviderExecutionFence({
          provider: "opencode", cwd: root,
          featureValues: autoAccept === undefined ? {} : { auto_accept: autoAccept },
        }, { role, stateDir: root, userHome: root, correlationId: "test", projectSlug: "test" });
        const expected = autoAccept ?? true;
        assert.equal(result.featureValues?.auto_accept, expected);
        assert.equal((result as { providerOptions?: Record<string, unknown> }).providerOptions?.auto_accept, expected);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

test("explicit modern options take precedence over conflicting legacy toggles", () => {
  const root = mkdtempSync(join(tmpdir(), "roles-options-"));
  try {
    const result = applyProviderExecutionFence({
      provider: "opencode", cwd: root,
      featureValues: { auto_accept: true }, providerOptions: { auto_accept: false },
    }, { role: "lead", stateDir: root, userHome: root, correlationId: "test", projectSlug: "test" });
    assert.equal(result.providerOptions.auto_accept, false);
    assert.equal(result.featureValues.auto_accept, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const role of ["supervisor", "lead"] as const) {
  test(`Copilot ${role} forces false over conflicting modern and legacy toggles`, () => {
    const root = mkdtempSync(join(tmpdir(), "roles-options-"));
    try {
      const result = applyProviderExecutionFence({
        provider: "copilot", cwd: root,
        featureValues: { auto_accept: true, legacy: "kept" },
        providerOptions: { auto_accept: true, permission: { edit: "deny" }, disallowedTools: ["Write"], features: { custom: true }, custom: "kept" },
      }, { role, stateDir: root, userHome: root, correlationId: "test", projectSlug: "test" });
      assert.equal(result.providerOptions.auto_accept, false);
      assert.deepEqual(result.featureValues, { auto_accept: false, legacy: "kept" });
      assert.equal("legacy" in result.providerOptions, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const provider of ["claude", "codex", "copilot", "omp", "pi", "zcode"]) {
  test(`${provider} peer does not copy legacy features into provider options`, () => {
    const root = mkdtempSync(join(tmpdir(), "roles-options-"));
    try {
      const result = applyProviderExecutionFence({
        provider, cwd: root,
        featureValues: { fast_mode: true, auto_accept: true },
        providerOptions: { custom: "kept" },
      }, { role: "agent", stateDir: root, userHome: root, correlationId: "test", projectSlug: "test" });
      assert.equal("fast_mode" in result.providerOptions, false);
      assert.equal("auto_accept" in result.providerOptions, false);
      assert.equal(result.providerOptions.custom, "kept");
      assert.deepEqual(result.featureValues, { fast_mode: true, auto_accept: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("Claude extraArgs injects --setting-sources, --plugin-dir, and --strict-mcp-config and preserves existing extraArgs unless claudeExtraArgs: false", () => {
  const root = mkdtempSync(join(tmpdir(), "roles-claude-opts-"));
  try {
    const userHome = join(root, "home");
    const stateDir = join(root, "state");
    mkdirSync(join(userHome, ".agents", "skills", "tdd"), { recursive: true });
    writeFileSync(join(userHome, ".agents", "skills", "tdd", "SKILL.md"), "# tdd\n");

    const fenced = applyProviderExecutionFence(
      {
        provider: "claude/claude-sonnet-4-5",
        cwd: root,
        providerOptions: { extraArgs: { verbose: null } },
      },
      { role: "lead", stateDir, userHome, correlationId: "cor_1", projectSlug: "proj-1" },
    );
    const extraArgs = fenced.providerOptions?.extraArgs as Record<string, string | null>;
    assert.equal(extraArgs.verbose, null);
    assert.equal(extraArgs["setting-sources"], "project,local");
    assert.equal(extraArgs["strict-mcp-config"], null);
    assert.equal(extraArgs["plugin-dir"], join(stateDir, "projects", "proj-1", "claude-plugins", "lead"));

    const disabled = applyProviderExecutionFence(
      {
        provider: "claude/claude-sonnet-4-5",
        cwd: root,
        providerOptions: { extraArgs: { verbose: null } },
      },
      { role: "lead", stateDir, userHome, correlationId: "cor_2", projectSlug: "proj-1", claudeExtraArgs: false },
    );
    assert.deepEqual(disabled.providerOptions?.extraArgs, { verbose: null });

    // Q4: Claude Supervisor preserves user setting-sources/plugin-dir while enforcing --strict-mcp-config,
    // and Claude Lead blocks repo .claude/skills entries via Skill(<name>) in disallowedTools.
    const repoSkillDir = join(root, ".claude", "skills", "repo-only-skill");
    mkdirSync(repoSkillDir, { recursive: true });
    writeFileSync(join(repoSkillDir, "SKILL.md"), "# repo only\n");

    const supFenced = applyProviderExecutionFence(
      {
        provider: "claude/claude-sonnet-4-5",
        cwd: root,
        providerOptions: { extraArgs: { verbose: null } },
      },
      { role: "supervisor", stateDir, userHome, correlationId: "cor_3", projectSlug: "proj-1" },
    );
    const supExtra = supFenced.providerOptions?.extraArgs as Record<string, string | null>;
    assert.equal(supExtra.verbose, null);
    assert.equal(supExtra["strict-mcp-config"], null);
    assert.equal(Object.hasOwn(supExtra, "setting-sources"), false);
    assert.equal(Object.hasOwn(supExtra, "plugin-dir"), false);

    const leadWithRepoSkill = applyProviderExecutionFence(
      {
        provider: "claude/claude-sonnet-4-5",
        cwd: root,
        providerOptions: {} as Record<string, unknown>,
      },
      { role: "lead", stateDir, userHome, correlationId: "cor_4", projectSlug: "proj-1" },
    );
    const leadDisallowed = leadWithRepoSkill.providerOptions?.disallowedTools as string[];
    assert.equal(leadDisallowed.includes("Skill(repo-only-skill)"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex codexSkillConfig emits skills.config denylist by default and omits providerOptions.skills when codexSkillConfig: false", () => {
  const root = mkdtempSync(join(tmpdir(), "roles-codex-opts-"));
  try {
    const userHome = join(root, "home");
    const stateDir = join(root, "state");
    mkdirSync(join(userHome, ".codex", "skills", "tdd"), { recursive: true });
    writeFileSync(join(userHome, ".codex", "skills", "tdd", "SKILL.md"), "# tdd\n");
    mkdirSync(join(userHome, ".codex", "skills", "expo-router"), { recursive: true });
    writeFileSync(join(userHome, ".codex", "skills", "expo-router", "SKILL.md"), "# expo\n");

    const enabled = applyProviderExecutionFence(
      { provider: "codex/gpt-5.3-codex", cwd: root, providerOptions: {} },
      { role: "lead", stateDir, userHome, correlationId: "cor_1", projectSlug: "proj-1" },
    );
    const skillsCfg = (enabled.providerOptions as { skills?: { config?: Array<{ path: string; enabled: boolean }> } }).skills?.config ?? [];
    assert.deepEqual(skillsCfg, [{ path: join(userHome, ".codex", "skills", "expo-router"), enabled: false }]);

    const disabled = applyProviderExecutionFence(
      { provider: "codex/gpt-5.3-codex", cwd: root, providerOptions: {} },
      { role: "lead", stateDir, userHome, correlationId: "cor_2", projectSlug: "proj-1", codexSkillConfig: false },
    );
    assert.equal("skills" in (disabled.providerOptions ?? {}), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mobile Codex release seats remove desktop controls on interactive create and resume only", () => {
  const root = mkdtempSync(join(tmpdir(), "store-seat-"));
  try {
    const app = join(root, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    mkdirSync(join(app, ".store-release"));
    writeFileSync(join(app, ".store-release", "manifest.json"), "{}");
    for (const role of ["lead", "supervisor"] as const) {
      const request = { agentId: role, provider: "codex", cwd: app, env: { PASEO_FACTORY_SEAT: role },
        mcpServers: { cua_repl: {}, playwright: {}, paseo_factory: {} }, wrap: undefined as readonly string[] | undefined };
      for (const reason of ["create", "resume"]) {
        const result = injectSessionEnv({ ...request, purpose: "interactive", reason }, join(root,"state"), root);
        const expectedWrap = role === "lead" ? MOBILE_CODEX_LEAD_WRAP : MOBILE_CODEX_WRAP;
        assert.deepEqual(result?.wrap, expectedWrap);
        assert.deepEqual(Object.keys(result?.mcpServers ?? {}), ["paseo_factory"]);
        assert.match(result!.wrap![2]!, /--disable computer_use/);
        assert.match(result!.wrap![2]!, /--disable browser_use/);
        if (role === "lead") {
          assert.match(result!.wrap![2]!, /--disable memories/);
        } else {
          assert.doesNotMatch(result!.wrap![2]!, /--disable memories/);
        }
      }
      assert.equal(injectSessionEnv({ ...request, purpose: "history" }, join(root,"state"), root)?.wrap, undefined);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("non-mobile Codex agent and lead disable memories on interactive create/resume while preserving custom wrap and supervisor defaults", () => {
  const root = mkdtempSync(join(tmpdir(), "codex-no-mem-"));
  try {
    const app = join(root, "app");
    const stateDir = join(root, "state");
    mkdirSync(join(app, ".git"), { recursive: true });
    const customWrap = ["/bin/sh", "-c", 'exec "$@" --custom-flag', "custom"] as const;

    const leadRequest = {
      agentId: "lead-1",
      provider: "codex",
      cwd: app,
      env: { PASEO_FACTORY_SEAT: "lead" },
      wrap: undefined as readonly string[] | undefined,
    };
    for (const reason of ["create", "resume"]) {
      const result = injectSessionEnv({ ...leadRequest, purpose: "interactive", reason }, stateDir, root);
      assert.deepEqual(result?.wrap, CODEX_NO_MEMORY_WRAP);
      assert.match(result!.wrap![2]!, /--disable memories/);
    }
    assert.equal(injectSessionEnv({ ...leadRequest, purpose: "history" }, stateDir, root)?.wrap, undefined);
    assert.deepEqual(
      injectSessionEnv({ ...leadRequest, purpose: "interactive", reason: "create", wrap: customWrap }, stateDir, root)?.wrap,
      customWrap,
    );

    const peerWorktree = join(stateDir, "projects", "app-000000", "worktrees", "T-1");
    mkdirSync(peerWorktree, { recursive: true });
    const agentRequest = {
      agentId: "agent-1",
      provider: "codex",
      cwd: peerWorktree,
      env: { PASEO_FACTORY_SEAT: "agent", PASEO_FACTORY_TASK: "T-1" },
      wrap: undefined as readonly string[] | undefined,
    };
    for (const reason of ["create", "resume"]) {
      const result = injectSessionEnv({ ...agentRequest, purpose: "interactive", reason }, stateDir, root);
      assert.deepEqual(result?.wrap, CODEX_NO_MEMORY_WRAP);
      assert.match(result!.wrap![2]!, /--disable memories/);
    }
    assert.equal(injectSessionEnv({ ...agentRequest, purpose: "history" }, stateDir, root)?.wrap, undefined);
    assert.deepEqual(
      injectSessionEnv({ ...agentRequest, purpose: "interactive", reason: "create", wrap: customWrap }, stateDir, root)?.wrap,
      customWrap,
    );

    const supResult = injectSessionEnv(
      {
        agentId: "sup-1",
        provider: "codex",
        cwd: app,
        env: { PASEO_FACTORY_SEAT: "supervisor" },
        purpose: "interactive",
        reason: "create",
        wrap: undefined,
      },
      stateDir,
      root,
    );
    assert.equal(supResult?.wrap, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
