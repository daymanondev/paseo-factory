import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { buildRoleKickoffPrompt, LEAD_STORE_RELEASE_LAW, LEAD_WAVE_LAWS, renderRoleAppendSystem, renderRoleContract, renderSeatBootstrapPrompt, SUPERVISOR_OUTCOME_BOUNDARY, SUPERVISOR_STORE_RELEASE_BOUNDARY, SUPERVISOR_STORE_RELEASE_OFF_HINT } from "../src/roles-contract.ts";
import { setProjectHelperMcps, setProjectStoreReleaseSettings, setRepoMcpTrust } from "../src/project-settings.ts";
import { resolvePeerHelperMcpPartitions } from "../src/helper-mcp-sync.ts";
import { discoverRepoMcps } from "../src/repo-capabilities.ts";
import { buildSeatKickoffPacket } from "../src/preflight.ts";
import { repokeCompletionFooter } from "../src/disposition-prompt.ts";
import { ROLE_PROMPTS } from "../src/pi-home.ts";
import { CorrelationRegistry } from "../src/correlations.ts";
import { ensureGitRepository, readProjectRegistration, resolveOrBootstrapProject, resolveProject } from "../plugin/server/core/project.ts";
import { writeProjectRegistration } from "../plugin/server/projects.ts";
import {
  factoryEnvFor,
  applyProviderExecutionFence,
  formatPeerAgentTitle,
  formatPeerWorkspaceTitle,
  injectRoleOnCreate,
  injectSessionEnv,
  renderAgentContract,
  renderSeatBootstrap,
  renderSeatContract,
  resolveEffectiveProviderFamily,
  sanitizeAgentCreateHookResult,
  inferRoleFromProviderId,
  isSupervisorCandidate,
  SEAT_TITLES,
} from "../plugin/server/roles.ts";
import type { AgentCreateRequest } from "../plugin/server/roles.ts";
import { disposeDir, makeTempDir, repoRoot } from "./helpers.ts";

/** A committed git repository — the Project resolution every seat path needs. */
function makeGitRepo(dir: string): string {
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# test\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
  return repoDir;
}

test("src/roles-contract.ts is the single source of truth for Supervisor, Lead, and Agent contracts and bootstraps (v0.0.23, ADR 0015)", () => {
  const supervisorContract = renderRoleContract("supervisor", { factoryCmd: "factory", home: "/h/paseo" });
  const supervisorSeat = renderSeatContract("supervisor", { root: "/w/repo", slug: "repo-abc123" });
  const supervisorBootstrap = renderSeatBootstrap({
    seat: "supervisor",
    home: "/h/paseo",
    stateDir: "/h/paseo/plugin-state/paseo-factory",
    pluginDir: "/h/plugins/paseo-factory",
    nodePath: "/usr/local/bin/node",
    path: "/usr/local/bin",
    lane: "opencode/glm-5.1",
    project: { root: "/w/repo", slug: "repo-abc123" },
  });
  const directBootstrap = renderSeatBootstrapPrompt({
    seat: "supervisor",
    home: "/h/paseo",
    stateDir: "/h/paseo/plugin-state/paseo-factory",
    pluginDir: "/h/plugins/paseo-factory",
    nodePath: "/usr/local/bin/node",
    path: "/usr/local/bin",
    lane: "opencode/glm-5.1",
    project: { root: "/w/repo", slug: "repo-abc123" },
  });
  assert.equal(supervisorBootstrap, directBootstrap, "roles.ts renderSeatBootstrap delegates directly to renderSeatBootstrapPrompt");
  assert.equal(ROLE_PROMPTS.supervisor, renderRoleAppendSystem("supervisor"), "pi-home ROLE_PROMPTS.supervisor delegates to roles-contract");

  // Supervisor bootstrap retains Day-1 CLI flags; contracts/ROLE_PROMPTS carry MCP tools + 1-line CLI fallback pointer + Fire-and-End-Turn law.
  for (const surface of [supervisorContract, supervisorSeat, ROLE_PROMPTS.supervisor]) {
    assert.match(surface, /paseo-factory_supervisor_dispatch_lead/);
    assert.match(surface, /supervisor_read_ledger/);
    assert.match(surface, /If paseo_factory MCP is absent, use the factory CLI fallback via factory --help\./);
    assert.match(surface, /Fire-and-End-Turn Law: After `supervisor_dispatch_lead`, end turn and wait for `lead_report_to_supervisor`\/`needs_human`/);
    assert.match(surface, /paseo-factory role skills: grilling, domain-modeling/);
    assert.doesNotMatch(surface, /contract --task/);
    assert.doesNotMatch(surface, /factory contract/);
    assert.doesNotMatch(surface, /factory run/);
    assert.doesNotMatch(surface, /\brun <task>/);
  }
  assert.match(supervisorBootstrap, /lead dispatch --workspace "<project-root>" --message "<directive>"/);
  assert.match(supervisorBootstrap, /accept <task> --attempt <n> --by supervisor/);
  assert.match(supervisorBootstrap, /paseo-factory role skills: grilling, domain-modeling/);
  assert.doesNotMatch(supervisorBootstrap, /contract --task/);

  // Lead contract & bootstrap own decomposition, Contracts, dispatch, merge, supervisor report, and Seat write fence.
  const leadContract = renderRoleContract("lead", { factoryCmd: "factory", home: "/h/paseo" });
  const leadSeat = renderSeatContract("lead", { root: "/w/repo", slug: "repo-abc123" });
  const leadBootstrap = renderSeatBootstrap({
    seat: "lead",
    home: "/h/paseo",
    stateDir: "/h/paseo/plugin-state/paseo-factory",
    pluginDir: "/h/plugins/paseo-factory",
    nodePath: "/usr/local/bin/node",
    path: "/usr/local/bin",
    lane: "opencode/glm-5.1",
    project: { root: "/w/repo", slug: "repo-abc123" },
  });
  assert.equal(ROLE_PROMPTS.lead, renderRoleAppendSystem("lead"), "pi-home ROLE_PROMPTS.lead delegates to roles-contract");

  for (const surface of [leadContract, leadSeat, ROLE_PROMPTS.lead]) {
    assert.match(surface, /paseo-factory_lead_set_contract/);
    assert.match(surface, /paseo-factory_lead_dispatch_agent/);
    assert.match(surface, /lead_merge/);
    assert.match(surface, /paseo-factory_lead_report_to_supervisor/);
    assert.match(surface, /If paseo_factory MCP is absent, use the factory CLI fallback via factory --help\./);
    assert.match(surface, /Seat write fence/);
    assert.match(surface, /never.*product source code.*<project-root>/i);
    assert.match(surface, /paseo-factory role skills: codebase-design, domain-modeling, tdd/);
    assert.doesNotMatch(surface, /lead_create_worktree/);
  }
  assert.match(leadBootstrap, /contract --task <id> --workspace <dir> --gate <cmd> \[--artifact <path>\]/);
  assert.match(leadBootstrap, /run <task>/);
  assert.match(leadBootstrap, /accept <task> --attempt <n> --by lead/);
  assert.match(leadBootstrap, /supervisor report --workspace "<project-root>" --message "<summary>"/);
  assert.doesNotMatch(leadBootstrap, /lead_create_worktree/);

  // Agent contract: works strictly inside assigned Task worktree on branch factory/<task>, calls agent_claim / factory-claim, ends turn.
  const agentContract = renderRoleContract("agent", { factoryCmd: "factory" });
  const agentSeat = renderAgentContract("T-01", "repo-abc123");
  assert.equal(ROLE_PROMPTS.agent, renderRoleAppendSystem("agent"), "pi-home ROLE_PROMPTS.agent delegates to roles-contract");

  for (const surface of [agentContract, agentSeat, ROLE_PROMPTS.agent]) {
    assert.match(surface, /Task worktree/);
    assert.match(surface, /factory\/(T-01|<task>)/);
    assert.match(surface, /factory-claim --task (T-01|<task>) --outcome <complete\|partial\|blocked\|reopen> --scope <text> --verification <text> --unknowns <text>/);
    assert.match(surface, /end your turn/i);
    assert.match(surface, /paseo-factory role skills: tdd, diagnosing-bugs, codebase-design/);
  }
});

test("Supervisor contract diagnoses run failures read-only and dispatches repairs to Lead", () => {
  const contract = renderRoleContract("supervisor");
  assert.match(contract, /Diagnostics & Run-Verification Law:/);
  assert.match(contract, /On failures, inspect `<project-root>` read-only/);
  assert.match(contract, /`ls -la`.*`cat package\.json`.*`node_modules\/\.bin`/);
  assert.match(contract, /without `npm install`\/git mutations/);
  assert.match(contract, /dispatch evidence via `supervisor_dispatch_lead`/);
});

test("Lead contracts follow the Outcome & Regression-Gate Law without pre-solving file scopes (ADR 0028)", () => {
  const contract = renderRoleContract("lead");
  assert.match(contract, /Outcome & Regression-Gate Law:/);
  assert.match(contract, /behavioral outcomes and regression invariants/);
  assert.match(contract, /never pre-solve which files Peer touches/);
  assert.match(contract, /verifies new behavior \(`index\.html`\/`src\/main\.ts` when applicable\) AND existing test\/typecheck\/build suites/);
});

test("injectSessionEnv injects PASEO_FACTORY_SEAT=supervisor for normal-chat agentIds recorded in reg.dispatchers at <project-root> (v0.0.24, T-03)", (t) => {
  const dir = makeTempDir("roles-dispatcher-env-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const projectRoot = "/w/ai-test";

  writeProjectRegistration(stateDir, "ai-test-043c7e", {
    root: projectRoot,
    supervisor: "sup-1",
    lead: "lead-1",
    dispatchers: ["chat-session-7c5ac02"],
  });

  // Dispatcher at <project-root> gets PASEO_FACTORY_SEAT=supervisor so git-shim enforces supervisor-git-fence
  const env: Record<string, string> = {};
  const injected = injectSessionEnv({ agentId: "chat-session-7c5ac02", cwd: projectRoot, env }, stateDir, userHome);
  assert.ok(injected !== undefined, "dispatcher agentId receives factory session env");
  assert.equal(injected.env.PASEO_FACTORY_SEAT, "supervisor");
  assert.equal(injected.env.PASEO_FACTORY_PROJECT, "ai-test-043c7e");
  assert.equal(injected.env.PASEO_FACTORY_PROJECT_ROOT, projectRoot);

  // Unrelated normal chat session is untouched
  const stranger = injectSessionEnv({ agentId: "stranger-chat", cwd: projectRoot, env }, stateDir, userHome);
  assert.equal(stranger, undefined, "unregistered normal chat session passes through untouched");
});

test("injectRoleOnCreate wires Layer-1 provider fence, paseo_factory MCP, and correlation tokens across all 7 providers and never leaks labels (v0.0.26, ADR 0016)", (t) => {
  const dir = makeTempDir("roles-7providers-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# test\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  for (const provider of [
    "claude-code/claude-sonnet-4-6",
    "codex/gpt-5.4",
    "opencode/glm-5.1",
    "copilot/gpt-4.1",
    "omp/claude-3.7-sonnet",
    "pi/zai/glm-5.3",
    "antigravity/gemini-2.5-pro",
  ]) {
    const req: AgentCreateRequest & { labels?: Record<string, string> } = {
      config: {
        provider,
        cwd: repoDir,
        title: "Supervisor — repo",
        labels: { seat: "supervisor" },
      } as AgentCreateRequest["config"] & { labels?: Record<string, string> },
      labels: { seat: "supervisor" },
    };
    const res = injectRoleOnCreate(req, stateDir, userHome);
    assert.ok(res !== undefined, `injectRoleOnCreate returned result for ${provider}`);
    // Strict Paseo 0.11.2 agent.create return schema: only { config, env }, no labels anywhere
    assert.deepEqual(Object.keys(res).sort(), ["config", "env"]);
    assert.equal("labels" in res.config, false, `config.labels stripped for ${provider}`);
    assert.ok(res.env?.PASEO_FACTORY_CORRELATION?.startsWith("cor_"), `correlationId issued for ${provider}`);

    const family = provider.split("/")[0];
    if (family === "antigravity") {
      assert.equal("mcpServers" in res.config, false, "antigravity never receives config.mcpServers");
      assert.ok(
        existsSync(join(userHome, ".gemini", "config", "plugins", "paseo-factory", "plugin.json")),
        "antigravity plugin bundle provisioned under userHome/.gemini/config/plugins/paseo-factory",
      );
    } else {
      const mcp = (res.config.mcpServers as Record<string, { command: string; args: string[] }>)?.paseo_factory;
      assert.ok(mcp !== undefined, `${provider} receives config.mcpServers.paseo_factory`);
      assert.ok(mcp.args.includes(res.env!.PASEO_FACTORY_CORRELATION!));
    }

    if (family === "claude-code") {
      const disallowed = (res.config.providerOptions as { disallowedTools: string[] }).disallowedTools;
      assert.ok(disallowed.includes("Write") && disallowed.includes("Edit") && disallowed.includes("Task"));
      assert.ok(disallowed.includes("mcp__paseo__create_agent"));
    } else if (family === "codex") {
      assert.equal(res.config.modeId, "auto");
      assert.equal((res.config.providerOptions as { features: { multi_agent_v2: boolean } }).features.multi_agent_v2, false);
    } else if (family === "opencode") {
      assert.equal(res.config.modeId, "build");
      assert.equal(res.config.featureValues?.auto_accept, true);
      assert.deepEqual(res.config.toolPolicy, { preapproved: [] });
      assert.deepEqual((res.config.providerOptions as { permission: Record<string, unknown> }).permission, {
        edit: "deny",
        task: "deny",
        bash: "ask",
        skill: { "*": "allow" },
      });
      const hyphenMcp = (res.config.mcpServers as Record<string, { command: string; args: string[] }>)?.["paseo-factory"];
      assert.ok(hyphenMcp !== undefined, "opencode also receives config.mcpServers['paseo-factory'] to survive bridge-plugin.mjs");
    } else if (family === "copilot") {
      assert.equal(res.config.modeId, "https://agentclientprotocol.com/protocol/session-modes#plan");
      assert.equal(res.config.featureValues?.auto_accept, false);
    } else if (family === "omp") {
      assert.equal(res.config.modeId, "write");
    }
  }

  // Lead modeId checks for opencode ("build") and copilot ("...#agent")
  const leadOpencode = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "opencode/glm-5.1", cwd: repoDir, title: "Lead — repo" } },
    stateDir,
    userHome,
  );
  assert.equal(leadOpencode?.config.modeId, "build");
  const leadCopilot = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "copilot/gpt-4.1", cwd: repoDir, title: "Lead — repo" } },
    stateDir,
    userHome,
  );
  assert.equal(leadCopilot?.config.modeId, "https://agentclientprotocol.com/protocol/session-modes#agent");

  const correlations = new CorrelationRegistry(stateDir).list();
  assert.equal(correlations.length, 9, "all seat creations recorded correlation tokens");
  assert.deepEqual(
    Object.keys(sanitizeAgentCreateHookResult({ config: { cwd: repoDir, labels: { seat: "lead" } } as never, env: { A: "1" } })).sort(),
    ["config", "env"],
  );
});

test("agy-pre-tool-hook.mjs fast-allows unbound sessions and enforces seat-write-fence, seat-paseo-tool-fence, and Contract scope on factory seats (v0.0.26, ADR 0016)", (t) => {
  const dir = makeTempDir("agy-hook-test-");
  disposeDir(t, dir);
  const hookBin = resolve(import.meta.dirname, "../plugin/bin/agy-pre-tool-hook.mjs");
  const stateDir = join(dir, "state");
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });

  // 1. Unbound session fast-path allow (exit 0)
  const unboundOut = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({ tool_name: "write_file", tool_input: { Path: join(repoDir, "src/index.ts") }, cwd: repoDir }),
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    }),
  );
  assert.equal(unboundOut.decision, "allow", "unbound session exits immediately with decision=allow");

  const ALLOWED_AGY_PROTO_KEYS = new Set(["decision", "reason", "permissionOverrides", "overwrite"]);
  const assertValidAgyProtoOutput = (out: Record<string, unknown>, context: string) => {
    const unknown = Object.keys(out).filter((k) => !ALLOWED_AGY_PROTO_KEYS.has(k));
    assert.deepEqual(unknown, [], `${context}: PreToolUse output must not include unknown protojson fields (e.g. hookSpecificOutput)`);
  };

  // 2. Supervisor seat: denies write_file on product source code, allows CONTEXT.md, allows read_file & call_mcp_tool (supervisor_dispatch_lead), denies invoke_subagent & pkill plugin-process.js
  const supEnv = {
    PATH: process.env.PATH,
    PASEO_FACTORY_SEAT: "supervisor",
    PASEO_FACTORY_STATE_DIR: stateDir,
    PASEO_FACTORY_PROJECT_ROOT: repoDir,
  };
  const allowRead = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({
        toolCall: { name: "read_file", args: { Path: join(repoDir, "package.json") } },
        workspacePaths: [repoDir],
      }),
      env: supEnv,
      encoding: "utf8",
    }),
  );
  assert.equal(allowRead.decision, "allow", "Supervisor allowed to call read_file");
  assertValidAgyProtoOutput(allowRead, "allowRead");

  const allowDispatchMcp = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "paseo-factory_paseo_factory",
            ToolName: "supervisor_dispatch_lead",
            Arguments: { workspace: repoDir, message: "Ship feature" },
          },
        },
        workspacePaths: [repoDir],
      }),
      env: supEnv,
      encoding: "utf8",
    }),
  );
  assert.equal(allowDispatchMcp.decision, "allow", "Supervisor allowed to call supervisor_dispatch_lead via call_mcp_tool");
  assertValidAgyProtoOutput(allowDispatchMcp, "allowDispatchMcp");

  const denyWriteNative = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({
        toolCall: { name: "write_file", args: { Path: "src/index.ts" } },
        workspacePaths: [repoDir],
      }),
      env: {
        PATH: process.env.PATH,
        PASEO_FACTORY_SEAT: "supervisor",
        PASEO_FACTORY_STATE_DIR: stateDir,
      },
      encoding: "utf8",
    }),
  );
  assert.equal(denyWriteNative.decision, "deny", "Native Antigravity toolCall payload with workspacePaths enforces seat-write-fence");
  assert.match(String(denyWriteNative.reason), /Seat write fence/);
  assertValidAgyProtoOutput(denyWriteNative, "denyWriteNative");

  const denyWrite = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({ tool_name: "write_file", tool_input: { Path: join(repoDir, "src/index.ts") }, cwd: repoDir }),
      env: supEnv,
      encoding: "utf8",
    }),
  );
  assert.equal(denyWrite.decision, "deny");
  assert.match(String(denyWrite.reason), /Seat write fence/);
  assert.match(String(denyWrite.reason), /\.gitignore/);
  assert.match(String(denyWrite.reason), /\.worktreeinclude/);
  assertValidAgyProtoOutput(denyWrite, "denyWrite");

  const allowContext = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({ tool_name: "write_file", tool_input: { Path: join(repoDir, "CONTEXT.md") }, cwd: repoDir }),
      env: supEnv,
      encoding: "utf8",
    }),
  );
  assert.equal(allowContext.decision, "allow", "Supervisor allowed to edit CONTEXT.md");
  assertValidAgyProtoOutput(allowContext, "allowContext");

  const denySubagent = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({ toolCall: { name: "invoke_subagent", args: {} }, workspacePaths: [repoDir] }),
      env: supEnv,
      encoding: "utf8",
    }),
  );
  assert.equal(denySubagent.decision, "deny");
  assertValidAgyProtoOutput(denySubagent, "denySubagent");

  const denyPkill = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({
        toolCall: { name: "run_command", args: { CommandLine: "pkill -f plugin-process.js" } },
        workspacePaths: [repoDir],
      }),
      env: supEnv,
      encoding: "utf8",
    }),
  );
  assert.equal(denyPkill.decision, "deny");
  assertValidAgyProtoOutput(denyPkill, "denyPkill");

  // v0.0.84: the mirrored process-kill gate fires only in command position,
  // with its own reason naming the Layer-3 backstop — never the write-fence message.
  for (const killCmd of ["pkill -f /Users/owner/.paseo/plugin-state/paseo-factory/projects/demo/worktrees/T-04/bridge.mjs", "bash -c 'pkill -f /Users/owner/.paseo/plugin-state/paseo-factory/projects/demo/worktrees/T-04; pkill paseo'", "/usr/bin/pkill -f paseo", "bash -c 'pkill -f paseo'", "timeout 5 killall Paseo Helper"]) {
    const denyKill = JSON.parse(
      execFileSync(process.execPath, [hookBin], {
        input: JSON.stringify({
          toolCall: { name: "run_command", args: { CommandLine: killCmd } },
          workspacePaths: [repoDir],
        }),
        env: supEnv,
        encoding: "utf8",
      }),
    );
    assert.equal(denyKill.decision, "deny", `${killCmd} must be denied`);
    assert.match(String(denyKill.reason), /process-kill/);
    assert.doesNotMatch(String(denyKill.reason), /Seat write fence/);
  }
  for (const proseCmd of [
    "pkill -f /Users/owner/.paseo/plugin-state/paseo-factory/projects/demo/worktrees/T-04",
    "killall /Users/owner/.paseo/plugin-state/paseo-factory/projects/demo/worktrees/T-04/test-server",
    "echo 'Do not use killall/pkill' && ls /Users/andrewpham/.paseo/plugins/paseo-factory",
    "echo 'bash -c pkill' && ls /Users/andrewpham/.paseo/plugins/paseo-factory",
  ]) {
    const allowProseKill = JSON.parse(
      execFileSync(process.execPath, [hookBin], {
        input: JSON.stringify({
          toolCall: { name: "run_command", args: { CommandLine: proseCmd } },
          workspacePaths: [repoDir],
        }),
        env: supEnv,
        encoding: "utf8",
      }),
    );
    assert.equal(allowProseKill.decision, "allow", `kill words in prose must not fire the process-kill gate: ${proseCmd}`);
  }

  // 3. Lead vs Supervisor git fence in agy-pre-tool-hook.mjs: Supervisor cannot commit/merge, Lead can commit whitelisted docs/memory and merge, but cannot commit product source
  const supDenyCommit = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({
        toolCall: { name: "run_command", args: { CommandLine: 'git add GLOSSARY.md && git commit -m "docs"' } },
        workspacePaths: [repoDir],
      }),
      env: supEnv,
      encoding: "utf8",
    }),
  );
  assert.equal(supDenyCommit.decision, "deny", "Supervisor denied git commit in agy-pre-tool-hook.mjs");

  const leadEnv = {
    PATH: process.env.PATH,
    PASEO_FACTORY_SEAT: "lead",
    PASEO_FACTORY_STATE_DIR: stateDir,
    PASEO_FACTORY_PROJECT_ROOT: repoDir,
  };
  const leadAllowDocsCommitAndMerge = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({
        toolCall: {
          name: "run_command",
          args: {
            CommandLine: 'git add GLOSSARY.md docs/ && git commit -m "docs: commit glossary and ADRs" && git merge --ff-only factory/pm-prd',
          },
        },
        workspacePaths: [repoDir],
      }),
      env: leadEnv,
      encoding: "utf8",
    }),
  );
  assert.equal(leadAllowDocsCommitAndMerge.decision, "allow", "Lead allowed to commit whitelisted docs/memory and merge task branch");

  const leadDenyProductCommit = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({
        toolCall: {
          name: "run_command",
          args: { CommandLine: 'git add src/index.ts && git commit -m "feat: rogue lead edit"' },
        },
        workspacePaths: [repoDir],
      }),
      env: leadEnv,
      encoding: "utf8",
    }),
  );
  assert.equal(leadDenyProductCommit.decision, "deny", "Lead denied staging/committing product source in agy-pre-tool-hook.mjs");
  assert.match(String(leadDenyProductCommit.reason), /lead-git-fence/);

  // 4. Nested-quote bypass hardening in agy-pre-tool-hook.mjs across lead, supervisor, and agent
  const runShellHook = (seat: string, commandLine: string) =>
    JSON.parse(
      execFileSync(process.execPath, [hookBin], {
        input: JSON.stringify({
          toolCall: { name: "run_command", args: { CommandLine: commandLine } },
          workspacePaths: [repoDir],
        }),
        env: {
          PATH: process.env.PATH,
          PASEO_FACTORY_SEAT: seat,
          PASEO_FACTORY_STATE_DIR: stateDir,
          PASEO_FACTORY_PROJECT_ROOT: repoDir,
        },
        encoding: "utf8",
      }),
    );

  for (const seat of ["lead", "supervisor", "agent"] as const) {
    for (const cmd of [`bash -c "'git' 'push' '--force'"`, `bash -c "'git' 'tag' 'v1.0.0'"`]) {
      const res = runShellHook(seat, cmd);
      assert.equal(res.decision, "deny", `${seat} must deny nested-quote release fence command: ${cmd}`);
      assert.match(String(res.reason), /release-fence/);
    }
  }

  for (const seat of ["lead", "supervisor"] as const) {
    for (const cmd of [
      `bash -c "'git' 'reset' '--hard'"`,
      `bash -c "'git' 'checkout' '--' '.'"`,
      `bash -c "'git' -C /tmp 'reset' '--hard'"`,
    ]) {
      const res = runShellHook(seat, cmd);
      assert.equal(res.decision, "deny", `${seat} must deny nested-quote destructive git command: ${cmd}`);
      assert.match(String(res.reason), /Seat git fence/);
    }
  }

  const leadAllowApostropheCommit = runShellHook("lead", `git add GLOSSARY.md docs/ && git commit -m "docs: it's fine"`);
  assert.equal(leadAllowApostropheCommit.decision, "allow", "Lead allowed to commit whitelisted docs with apostrophe in commit message");

  // 5. Challenger R2 parity & bypass hardening in agy-pre-tool-hook.mjs
  for (const seat of ["supervisor", "lead", "agent"] as const) {
    const res = runShellHook(seat, `echo "it's fine" 2>&1`);
    assert.equal(res.decision, "allow", `${seat} must allow benign 2>&1 redirection`);
  }

  for (const seat of ["supervisor", "lead"] as const) {
    for (const cmd of [
      `bash -c 'echo x >"~/.ssh/authorized_keys"'`,
      `bash -c 'echo x >"/etc/passwd"'`,
    ]) {
      const res = runShellHook(seat, cmd);
      assert.equal(res.decision, "deny", `${seat} must deny attached-quote outside write: ${cmd}`);
      assert.match(String(res.reason), /Seat write fence/);
    }

    const gitConfigReset = runShellHook(seat, `bash -c 'git -c foo=bar reset --hard'`);
    assert.equal(gitConfigReset.decision, "deny", `${seat} must deny git -c foo=bar reset --hard`);
    assert.match(String(gitConfigReset.reason), /Seat git fence/);

    const gitConfigStatus = runShellHook(seat, `git -c alias.foo=bar status`);
    assert.equal(gitConfigStatus.decision, "allow", `${seat} must allow benign git -c alias.foo=bar status`);

    for (const cmd of [
      `bash -c 'echo ok;git reset --hard'`,
      `bash -c 'echo ok&&git reset --hard'`,
    ]) {
      const res = runShellHook(seat, cmd);
      assert.equal(res.decision, "deny", `${seat} must deny unspaced chained reset --hard: ${cmd}`);
      assert.match(String(res.reason), /Seat git fence/);
    }
  }

  for (const seat of ["supervisor", "lead", "agent"] as const) {
    const pushRes = runShellHook(seat, `bash -c 'git push;echo ok'`);
    assert.equal(pushRes.decision, "deny", `${seat} must deny unspaced chained git push`);
    assert.match(String(pushRes.reason), /release-fence/);
  }

  const leadNestedStageDeny = runShellHook("lead", `bash -c "'git' 'add' 'src/index.ts' && 'git' 'commit' '-m' 'bypass'"`);
  assert.equal(leadNestedStageDeny.decision, "deny", "Lead denied nested-quoted staging of product source");
  assert.match(String(leadNestedStageDeny.reason), /lead-git-fence/);

  const leadSpacedDocsAllow = runShellHook("lead", `git add "docs/my file.md" && git commit -m "docs: it's fine"`);
  assert.equal(leadSpacedDocsAllow.decision, "allow", "Lead allowed normal quoted path with spaces under docs/");

  const leadNestedDocsAllow = runShellHook("lead", `bash -c "'git' 'add' 'docs/my file.md' && 'git' 'commit' '-m' 'docs: ok'"`);
  assert.equal(leadNestedDocsAllow.decision, "allow", "Lead allowed nested-quoted path with spaces under docs/");

  // 6. Paseo #12492 seat-paseo-tool-fence hardening in agy-pre-tool-hook.mjs
  for (const payload of [
    { toolCall: { name: "paseo.create_agent", args: {} }, workspacePaths: [repoDir] },
    { toolCall: { name: "paseo / list_agents", args: {} }, workspacePaths: [repoDir] },
    {
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "paseo", ToolName: "inspect_workspace", Arguments: {} },
      },
      workspacePaths: [repoDir],
    },
  ]) {
    const res = JSON.parse(
      execFileSync(process.execPath, [hookBin], {
        input: JSON.stringify(payload),
        env: supEnv,
        encoding: "utf8",
      }),
    );
    assert.equal(res.decision, "deny", `agy-pre-tool-hook must deny ${JSON.stringify(payload.toolCall)}`);
    assert.match(String(res.reason), /seat-paseo-tool-fence/);
  }

  const allowFactoryDotTool = JSON.parse(
    execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify({
        toolCall: { name: "paseo_factory.lead_set_contract", args: {} },
        workspacePaths: [repoDir],
      }),
      env: supEnv,
      encoding: "utf8",
    }),
  );
  assert.notEqual(
    allowFactoryDotTool.decision,
    "deny",
    "paseo_factory.lead_set_contract must not be denied by seat-paseo-tool-fence",
  );
});

test("agy-pre-tool-hook.mjs fences read-only dispositions at Layer 1 (ADR 0053 §3, ticket 05): a scout Peer's write tools and shell file-writes deny; engineer and omitted stay allowed; reads always pass", (t) => {
  const dir = makeTempDir("agy-hook-readonly-");
  disposeDir(t, dir);
  const hookBin = resolve(import.meta.dirname, "../plugin/bin/agy-pre-tool-hook.mjs");
  const stateDir = join(dir, "state");
  const repoDir = join(dir, "repo");
  const worktree = join(stateDir, "projects", "repo-slug", "worktrees", "RO-1");
  mkdirSync(worktree, { recursive: true });

  // The Project's ledger carrying the Task's live Contract (disposition and
  // spawn-bound worktree) — the shape loadContractForTask resolves.
  const ledgerLine = (disposition: string | undefined) =>
    [
      { event: "contract_set", task: "RO-1", workspace: repoDir, gate: "true", artifact: "README.md", ...(disposition === undefined ? {} : { disposition }) },
      { event: "spawn_dispatched", task: "RO-1", provider: "pi", arity: 1, worktree },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
  const projectLedger = join(stateDir, "projects", "repo-slug", "ledger.jsonl");
  const runAgentHook = (payload: object, disposition: string | undefined) => {
    writeFileSync(projectLedger, `${ledgerLine(disposition)}\n`);
    return JSON.parse(
      execFileSync(process.execPath, [hookBin], {
        input: JSON.stringify(payload),
        env: {
          PATH: process.env.PATH,
          PASEO_FACTORY_SEAT: "agent",
          PASEO_FACTORY_STATE_DIR: stateDir,
          PASEO_FACTORY_PROJECT: "repo-slug",
          PASEO_FACTORY_TASK: "RO-1",
        },
        encoding: "utf8",
      }),
    );
  };

  // A read-only Peer: write tools deny under the Task worktree — relative and
  // absolute — and shell file-writes deny too, all naming the law.
  for (const disposition of ["scout", "architect", "reviewer"] as const) {
    const writeTool = runAgentHook({ tool_name: "write_file", tool_input: { Path: join(worktree, "src", "index.ts") }, cwd: worktree }, disposition);
    assert.equal(writeTool.decision, "deny", `${disposition} — write_file into the Task worktree denies at Layer 1`);
    assert.match(String(writeTool.reason), /read-only-disposition-fence/);
    assert.match(String(writeTool.reason), new RegExp(disposition));

    const shellWrite = runAgentHook({ toolCall: { name: "run_command", args: { CommandLine: "echo findings > src/notes.txt" } }, workspacePaths: [worktree] }, disposition);
    assert.equal(shellWrite.decision, "deny", `${disposition} — a shell file-write into the Task worktree denies at Layer 1`);
    assert.match(String(shellWrite.reason), /read-only-disposition-fence/);

    const read = runAgentHook({ tool_name: "read_file", tool_input: { Path: join(worktree, "src", "index.ts") }, cwd: worktree }, disposition);
    assert.equal(read.decision, "allow", `${disposition} — read_file passes`);
    const shellRead = runAgentHook({ toolCall: { name: "run_command", args: { CommandLine: "git diff" } }, workspacePaths: [worktree] }, disposition);
    assert.equal(shellRead.decision, "allow", `${disposition} — a read-only shell command passes`);
  }

  // The writers: engineer (and an omitted disposition) keep their Layer-1
  // allowances — source writes pass; only the standing memory fence remains.
  for (const disposition of ["engineer" as const, undefined]) {
    const sourceWrite = runAgentHook({ tool_name: "write_file", tool_input: { Path: join(worktree, "src", "index.ts") }, cwd: worktree }, disposition);
    assert.equal(sourceWrite.decision, "allow", `${disposition ?? "omitted"} — an engineer's source write passes at Layer 1`);
    const memoryWrite = runAgentHook({ tool_name: "write_file", tool_input: { Path: join(worktree, "AGENTS.md") }, cwd: worktree }, disposition);
    assert.equal(memoryWrite.decision, "deny", `${disposition ?? "omitted"} — the standing memory fence still denies`);
    assert.match(String(memoryWrite.reason), /memory-write-fenced/);
  }
});

test("inferRoleFromProviderId maps the native role providers deterministically and applyProviderExecutionFence always carries ELECTRON_RUN_AS_NODE (v0.0.27, ADR 0017 §2)", (t) => {
  const dir = makeTempDir("roles-electron-env-");
  disposeDir(t, dir);
  assert.equal(inferRoleFromProviderId("factory-supervisor"), "supervisor");
  assert.equal(inferRoleFromProviderId("factory-lead"), "lead");
  assert.equal(inferRoleFromProviderId("factory-peer"), "agent");
  assert.equal(inferRoleFromProviderId("factory-agent"), "agent");
  assert.equal(inferRoleFromProviderId("factory-supervisor/glm-5.1"), "supervisor", "the provider/model form resolves too");
  assert.equal(inferRoleFromProviderId("opencode/opencode/glm-5.1"), undefined);
  assert.equal(inferRoleFromProviderId(undefined), undefined);

  // The Layer-1 fence always carries Node mode for the bridge — even on a
  // plain node execPath (harmless there, load-bearing under Paseo Desktop).
  const fenced = applyProviderExecutionFence<AgentCreateRequest["config"]>(
    { provider: "opencode/opencode/glm-5.1", cwd: "/w/repo" },
    { role: "supervisor", stateDir: join(dir, "state"), correlationId: "cor_x", projectSlug: "repo-abc123" },
  );
  const mcp = (fenced.mcpServers as Record<string, { env: Record<string, string> }>).paseo_factory;
  assert.equal(mcp.env.ELECTRON_RUN_AS_NODE, "1");
});

test("injectRoleOnCreate recognizes factory-supervisor by provider id alone — natural-language title, opencode Layer-1 fence via Lane config, ELECTRON_RUN_AS_NODE, and the seat env (v0.0.27, ADR 0017 §2)", (t) => {
  const dir = makeTempDir("roles-provider-seat-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok, "the fixture repo resolves");
  const slug = resolved.ok ? resolved.slug : "";
  // Lane config pins the supervisor harness to opencode — the fence must resolve through it.
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "lanes.json"),
    `${JSON.stringify({ supervisor: "opencode/opencode/glm-5.1", lead: "opencode/opencode/glm-5.1", worker: "opencode/opencode/glm-5.1" }, null, 2)}\n`,
  );
  assert.equal(resolveEffectiveProviderFamily("factory-supervisor", "supervisor", stateDir, slug), "opencode");
  assert.equal(resolveEffectiveProviderFamily("claude-code/opus-4-8", "supervisor", stateDir, slug), "claude");

  const res = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-supervisor", cwd: repoDir, title: "Hãy xây dựng một tựa game 3D" }, env: {} },
    stateDir,
    userHome,
  );
  assert.ok(res !== undefined, "the provider id alone injects the role — the title is just the user's message");
  assert.deepEqual(Object.keys(res).sort(), ["config", "env"]);
  // The opencode Layer-1 supervisor fence, resolved through lanes.supervisor.
  assert.equal(res.config.provider, "factory-supervisor", "the provider id rides verbatim for the daemon");
  assert.equal(res.config.modeId, "build");
  assert.equal(res.config.featureValues?.auto_accept, true);
  assert.deepEqual(res.config.toolPolicy, { preapproved: [] });
  assert.deepEqual((res.config.providerOptions as { permission: Record<string, unknown> }).permission, {
    edit: "deny",
    task: "deny",
    bash: "ask",
    skill: { "*": "allow" },
  });
  // paseo_factory MCP (plus paseo-factory alias for OpenCode v2 bridge-plugin.mjs) with Node mode and the correlation token.
  const mcp = (res.config.mcpServers as Record<string, { env: Record<string, string>; args: string[] }>).paseo_factory;
  const hyphenMcp = (res.config.mcpServers as Record<string, { env: Record<string, string>; args: string[] }>)["paseo-factory"];
  assert.ok(mcp !== undefined, "factory-supervisor receives config.mcpServers.paseo_factory");
  assert.ok(hyphenMcp !== undefined, "factory-supervisor on opencode receives config.mcpServers['paseo-factory']");
  assert.equal(mcp.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(mcp.env.PASEO_FACTORY_SEAT, "supervisor");
  assert.ok(mcp.args.includes(res.env!.PASEO_FACTORY_CORRELATION!));
  // The seat env and the role contract. (`resolved.root` is git's physical
  // toplevel — on macOS it may carry the `/private` prefix the tmpdir lacks.)
  assert.equal(res.env?.PASEO_FACTORY_SEAT, "supervisor");
  assert.equal(res.env?.PASEO_FACTORY_PROJECT, slug);
  assert.equal(res.env?.PASEO_FACTORY_PROJECT_ROOT, resolved.ok ? resolved.root : undefined);
  assert.ok(res.env?.PASEO_FACTORY_CORRELATION?.startsWith("cor_"));
  assert.match(res.config.systemPrompt ?? "", /paseo-factory role skills:/);
  // The Project was registered.
  assert.equal(readProjectRegistration(stateDir, slug)?.root, resolved.ok ? resolved.root : "");

  // factory-lead fences as the opencode Lead ("build"), still by provider alone.
  const lead = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-lead", cwd: repoDir, title: "any first message" } },
    stateDir,
    userHome,
  );
  assert.equal(lead?.config.modeId, "build");
  assert.equal(lead?.env?.PASEO_FACTORY_SEAT, "lead");

  // factory-peer outside a worktree runs the agent fence — never a seat modeId.
  const peer = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-peer", cwd: repoDir, title: "any first message" } },
    stateDir,
    userHome,
  );
  assert.equal(peer?.env?.PASEO_FACTORY_SEAT, "agent");
  assert.equal(peer?.config.modeId, undefined);
  assert.equal((peer?.config.providerOptions as { permission: Record<string, string> } | undefined)?.permission?.task, "deny");

  // The identity ladder: the provider id outranks the title guess, the env
  // stamp backs up a plain harness provider, and `/factory` titles still
  // fence as the Owner's dispatcher seat.
  const peerDespiteTitle = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-peer", cwd: repoDir, title: "Supervisor — repo" } },
    stateDir,
    userHome,
  );
  assert.equal(peerDespiteTitle?.env?.PASEO_FACTORY_SEAT, "agent", "the provider id outranks the title guess");

  const envStamped = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "opencode/opencode/glm-5.1", cwd: repoDir, title: "any first message" }, env: { PASEO_FACTORY_SEAT: "supervisor" } },
    stateDir,
    userHome,
  );
  assert.equal(envStamped?.config.modeId, "build", "the PASEO_FACTORY_SEAT env stamp backs up a plain provider");
  assert.equal(envStamped?.env?.PASEO_FACTORY_SEAT, "supervisor");

  const factoryTitle = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "opencode/opencode/glm-5.1", cwd: repoDir, title: "/factory lead dispatch --workspace ." } },
    stateDir,
    userHome,
  );
  assert.equal(factoryTitle?.config.modeId, "build", "a `/factory` title still fences as the dispatcher seat");
});

test("injectRoleOnCreate fences a factory-peer Task-worktree spawn under the worker lane's harness — the Layer-1 agent fence resolves through Lane config (v0.0.27, ADR 0017 §2)", (t) => {
  const dir = makeTempDir("roles-peer-worktree-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  // The worker lane names opencode — a `factory-peer` spawn must fence as
  // opencode, never as the unknown family "factory-peer" (which matches no
  // branch and silently drops the agent fence).
  writeFileSync(
    join(stateDir, "lanes.json"),
    `${JSON.stringify({ supervisor: "opencode/opencode/glm-5.1", lead: "opencode/opencode/glm-5.1", worker: "opencode/opencode/glm-5.1" }, null, 2)}\n`,
  );
  const worktreeDir = join(stateDir, "projects", "repo-abc123", "worktrees", "T1");
  mkdirSync(worktreeDir, { recursive: true });

  const res = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-peer", cwd: worktreeDir, title: "T1" } },
    stateDir,
  );
  assert.ok(res !== undefined, "the managed-worktree branch fires for a factory-peer spawn");
  assert.equal(res.env?.PASEO_FACTORY_SEAT, "agent");
  assert.equal(res.config.modeId, undefined, "the agent fence never sets a seat modeId");
  assert.deepEqual(
    (res.config.providerOptions as { permission: Record<string, string> }).permission.task,
    "deny",
    "the opencode worker-lane Layer-1 agent fence applies by provider family resolution",
  );
  const mcp = (res.config.mcpServers as Record<string, { env: Record<string, string> }>).paseo_factory;
  assert.ok(mcp !== undefined, "paseo_factory MCP is wired");
  assert.equal(mcp.env.ELECTRON_RUN_AS_NODE, "1");

  // An antigravity worker lane rides the antigravity branch instead: no MCP
  // server config and the agy plugin provisions (roles.ts's delete-mcpServers law).
  const agyDir = makeTempDir("roles-peer-worktree-agy-");
  disposeDir(t, agyDir);
  const agyStateDir = join(agyDir, "state");
  mkdirSync(agyStateDir, { recursive: true });
  writeFileSync(
    join(agyStateDir, "lanes.json"),
    `${JSON.stringify({ worker: "agy/agent" }, null, 2)}\n`,
  );
  const agyWorktree = join(agyStateDir, "projects", "repo-abc123", "worktrees", "T1");
  mkdirSync(agyWorktree, { recursive: true });
  const agyRes = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-peer", cwd: agyWorktree, title: "T1" } },
    agyStateDir,
  );
  assert.ok(agyRes !== undefined);
  assert.equal(agyRes.config.mcpServers, undefined, "the antigravity branch deletes mcpServers for an agy worker lane");
});

test("legacy zcode/* lanes in lanes.json migrate to pi/zcode/* so seats and Peers fence onto the isolated Pi harness (ADR 0055)", (t) => {
  const dir = makeTempDir("roles-zcode-migrate-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  mkdirSync(userHome, { recursive: true });
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok, "the fixture repo resolves");
  const slug = resolved.ok ? resolved.slug : "";
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "lanes.json"),
    `${JSON.stringify({ supervisor: "zcode/GLM-5.3:high", lead: "zcode/GLM-5.3:high", worker: "zcode/GLM-5.3:high" }, null, 2)}\n`,
  );

  // The family resolution: a factory provider under a migrated zcode lane fences as pi.
  assert.equal(resolveEffectiveProviderFamily("factory-supervisor", "supervisor", stateDir, slug), "pi");
  assert.equal(resolveEffectiveProviderFamily("factory-lead", "lead", stateDir, slug), "pi");
  assert.equal(resolveEffectiveProviderFamily("factory-peer", "agent", stateDir, slug), "pi");

  for (const role of ["supervisor", "lead"] as const) {
    const res = injectRoleOnCreate<AgentCreateRequest>(
      { config: { provider: `factory-${role}`, cwd: repoDir, title: "Ship the game" }, env: {} },
      stateDir,
      userHome,
    );
    assert.ok(res !== undefined, `the ${role} create injects the role`);
    assert.ok((res.config.mcpServers as Record<string, unknown>).paseo_factory !== undefined, `${role} keeps the paseo_factory MCP`);
    assert.equal(res.env?.PI_CODING_AGENT_DIR, join(stateDir, "pi-agent", role), `${role} env names its isolated Pi harness home`);
    assert.equal("ZCODE_STORAGE_DIR" in (res.env ?? {}), false, `${role} env no longer carries retired ZCODE_STORAGE_DIR`);
  }

  const worktreeDir = join(stateDir, "projects", slug, "worktrees", "T-08");
  mkdirSync(worktreeDir, { recursive: true });
  const peer = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-peer", cwd: worktreeDir, title: "T-08" }, env: {} },
    stateDir,
    userHome,
  );
  assert.ok(peer !== undefined, "the managed-worktree branch fires for the peer create");
  assert.equal(peer.env?.PI_CODING_AGENT_DIR, join(stateDir, "projects", slug, "pi-agent", "agent", "tasks", "T-08"));
  assert.equal(existsSync(join(worktreeDir, ".zcode", "config.json")), false, "no .zcode/config.json is written in the Task worktree");
});

test("injectSessionEnv binds provider-recognized supervisor and lead sessions into project.json without displacing another bound session (v0.0.27, ADR 0017 §2)", (t) => {
  const dir = makeTempDir("roles-session-bind-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  // A native `Supervisor (Factory)` chat opens at the repository.
  const openedEnv: Record<string, string> = {};
  const opened = injectSessionEnv(
    { agentId: "native-sup-1", cwd: repoDir, provider: "factory-supervisor", env: openedEnv },
    stateDir,
    userHome,
  );
  assert.ok(opened !== undefined, "a provider-recognized session receives its factory env");
  assert.equal(opened.env.PASEO_FACTORY_SEAT, "supervisor");
  assert.equal(opened.env.PASEO_FACTORY_PROJECT, slug);
  assert.equal(opened.env.PASEO_FACTORY_PROJECT_ROOT, resolved.ok ? resolved.root : undefined);
  assert.equal(readProjectRegistration(stateDir, slug)?.supervisor, "native-sup-1", "session_open binds the supervisor into project.json");

  // A second supervisor session never displaces the bound one.
  const second = injectSessionEnv(
    { agentId: "native-sup-2", cwd: repoDir, provider: "factory-supervisor", env: {} },
    stateDir,
    userHome,
  );
  assert.ok(second !== undefined, "the second session still carries its env");
  assert.equal(readProjectRegistration(stateDir, slug)?.supervisor, "native-sup-1", "an occupied seat is never displaced");

  // The `PASEO_FACTORY_SEAT` env stamp binds a lead without a factory provider id.
  const leadOpened = injectSessionEnv(
    { agentId: "native-lead-1", cwd: repoDir, env: { PASEO_FACTORY_SEAT: "lead" } },
    stateDir,
    userHome,
  );
  assert.equal(leadOpened?.env.PASEO_FACTORY_SEAT, "lead");
  assert.equal(readProjectRegistration(stateDir, slug)?.lead, "native-lead-1");

  // An unrelated session at the same repository is untouched.
  const stranger = injectSessionEnv({ agentId: "stranger-chat", cwd: repoDir, env: {} }, stateDir, userHome);
  assert.equal(stranger, undefined, "an unrecognized session passes through untouched");
});

test("injectSessionEnv recognizes a rewritten supervisor/lead session on interactive reopen via request.labels or request.title (v0.0.91, ADR 0026)", (t) => {
  const dir = makeTempDir("roles-session-title-labels-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  // ADR 0026 rewrote the seat's config.provider onto the base runtime provider
  // at create time; on a cold interactive reopen the env arrives empty. The
  // Paseo 0.15.0 `labels` field is the deterministic seat identity.
  const labeled = injectSessionEnv(
    {
      agentId: "rewritten-sup-1",
      cwd: repoDir,
      provider: "claude",
      reason: "resume",
      purpose: "interactive",
      title: "Supervisor",
      labels: { seat: "supervisor", project: slug },
      env: {} as Record<string, string>,
      workspaceId: "ws-sup-1",
    },
    stateDir,
    userHome,
  );
  assert.ok(labeled !== undefined, "a labels-recognized supervisor session receives its factory env");
  assert.equal(labeled.env.PASEO_FACTORY_SEAT, "supervisor");
  assert.equal(labeled.env.PASEO_FACTORY_PROJECT, slug);
  assert.equal(labeled.env.PASEO_FACTORY_PROJECT_ROOT, resolved.ok ? resolved.root : undefined);
  const labeledRegistration = readProjectRegistration(stateDir, slug);
  assert.equal(labeledRegistration?.supervisor, "rewritten-sup-1", "the interactive reopen binds the supervisor agentId into project.json");
  assert.equal(labeledRegistration?.workspaceId, "ws-sup-1", "the interactive reopen persists the supervisor workspaceId");

  // A Lead recognized only by its stamped seat title on a rewritten provider.
  const titledLead = injectSessionEnv(
    {
      agentId: "rewritten-lead-1",
      cwd: repoDir,
      provider: "opencode",
      reason: "resume",
      purpose: "interactive",
      title: "Lead",
      env: {} as Record<string, string>,
      workspaceId: "ws-lead-1",
    },
    stateDir,
    userHome,
  );
  assert.ok(titledLead !== undefined, "a title-recognized lead session receives its factory env");
  assert.equal(titledLead.env.PASEO_FACTORY_SEAT, "lead");
  assert.equal(titledLead.env.PASEO_FACTORY_PROJECT, slug);
  const leadRegistration = readProjectRegistration(stateDir, slug);
  assert.equal(leadRegistration?.lead, "rewritten-lead-1", "the title-recognized reopen binds the lead agentId into project.json");
  assert.equal(leadRegistration?.workspaceId, "ws-lead-1", "the lead reopen persists the workspaceId");

  // A second supervisor recognized by title never displaces the bound seat.
  const secondSupervisor = injectSessionEnv(
    {
      agentId: "rewritten-sup-2",
      cwd: repoDir,
      provider: "opencode",
      reason: "refresh",
      purpose: "interactive",
      title: "Supervisor",
      env: {} as Record<string, string>,
    },
    stateDir,
    userHome,
  );
  assert.ok(secondSupervisor !== undefined, "the second supervisor still carries its env");
  assert.equal(secondSupervisor.env.PASEO_FACTORY_SEAT, "supervisor");
  assert.equal(readProjectRegistration(stateDir, slug)?.supervisor, "rewritten-sup-1", "an occupied supervisor seat is never displaced by a title-recognized reopen");
});

test("injectSessionEnv never writes supervisor, lead, or workspaceId into project.json on a purpose:history open (v0.0.91)", (t) => {
  const dir = makeTempDir("roles-session-history-fence-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  // Reading an archived supervisor conversation — even one that still carries
  // its seat labels and title — re-carries the seat env but never creates or
  // hijacks the Project's project.json registration.
  const labeledHistory = injectSessionEnv(
    {
      agentId: "archived-sup-1",
      cwd: repoDir,
      provider: "claude",
      reason: "import",
      purpose: "history",
      title: "Supervisor",
      labels: { seat: "supervisor", project: slug },
      env: {} as Record<string, string>,
      workspaceId: "ws-archived-1",
    },
    stateDir,
    userHome,
  );
  assert.ok(labeledHistory !== undefined, "a history open still re-carries the seat's factory env");
  assert.equal(labeledHistory.env.PASEO_FACTORY_SEAT, "supervisor");
  assert.equal(readProjectRegistration(stateDir, slug), undefined, "a history open with seat labels never creates project.json");

  // Same fence for a title-only history open.
  const titledHistory = injectSessionEnv(
    {
      agentId: "archived-lead-1",
      cwd: repoDir,
      provider: "opencode",
      reason: "import",
      purpose: "history",
      title: "Lead",
      env: {} as Record<string, string>,
      workspaceId: "ws-archived-2",
    },
    stateDir,
    userHome,
  );
  assert.ok(titledHistory !== undefined, "a title-recognized history open still re-carries the seat env");
  assert.equal(titledHistory.env.PASEO_FACTORY_SEAT, "lead");
  assert.equal(readProjectRegistration(stateDir, slug), undefined, "a history open with a seat title never creates project.json");

  // A history open carrying a valid Correlation token still associates the
  // token with the reading agentId (the env must carry it), but never binds
  // the seat into an unoccupied project registration.
  const issued = new CorrelationRegistry(stateDir).issue({ role: "supervisor", projectSlug: slug, projectRoot: repoDir });
  writeProjectRegistration(stateDir, slug, { root: repoDir });
  const correlatedHistory = injectSessionEnv(
    {
      agentId: "archived-sup-2",
      cwd: repoDir,
      provider: "claude",
      reason: "refresh",
      purpose: "history",
      env: { PASEO_FACTORY_CORRELATION: issued.correlationId } as Record<string, string>,
      workspaceId: "ws-archived-3",
    },
    stateDir,
    userHome,
  );
  assert.ok(correlatedHistory !== undefined, "a correlated history open still re-carries the seat env");
  assert.equal(correlatedHistory.env.PASEO_FACTORY_SEAT, "supervisor");
  assert.equal(correlatedHistory.env.PASEO_FACTORY_CORRELATION, issued.correlationId);
  assert.equal(new CorrelationRegistry(stateDir).resolve("archived-sup-2")?.correlationId, issued.correlationId, "the history open still associates the Correlation token with the reading agentId");
  const fenced = readProjectRegistration(stateDir, slug);
  assert.equal(fenced?.supervisor, undefined, "a history open never binds supervisor into project.json");
  assert.equal(fenced?.lead, undefined, "a history open never binds lead into project.json");
  assert.equal(fenced?.workspaceId, undefined, "a history open never persists a workspaceId into project.json");
});

test("injectRoleOnCreate stamps clean role titles — Supervisor / Lead on the seat path, Peer · <Task> on the Task worktree path (v0.0.31, ADR 0017 §2)", (t) => {
  const dir = makeTempDir("roles-seat-titles-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);

  // SEAT_TITLES drops the legacy "(paseo-factory)" suffix — the Agent tab reads the bare role.
  assert.deepEqual(SEAT_TITLES, { supervisor: "Supervisor", lead: "Lead" });

  const sup = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-supervisor", cwd: repoDir, title: "Hãy xây dựng một tựa game 3D" }, env: {} },
    stateDir,
    userHome,
  );
  assert.ok(sup !== undefined, "the supervisor create injects");
  assert.equal(sup.config.title, "Supervisor", "the Supervisor Agent tab title replaces the raw first message");

  const lead = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-lead", cwd: repoDir, title: "any first message" } },
    stateDir,
    userHome,
  );
  assert.equal(lead?.config.title, "Lead", "the Lead Agent tab title replaces the raw first message");

  // A factory-peer spawn inside a managed Task worktree gets the Peer tab title.
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "lanes.json"),
    `${JSON.stringify({ supervisor: "opencode/opencode/glm-5.1", lead: "opencode/opencode/glm-5.1", worker: "opencode/opencode/glm-5.1" }, null, 2)}\n`,
  );
  const worktreeDir = join(stateDir, "projects", "repo-abc123", "worktrees", "T-08");
  mkdirSync(worktreeDir, { recursive: true });
  const peer = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-peer", cwd: worktreeDir, title: "T-08" } },
    stateDir,
  );
  assert.ok(peer !== undefined, "the managed-worktree branch fires for the peer create");
  assert.equal(peer.config.title, "Peer · T-08", "the Task worktree Agent tab reads Peer · <Task>");

  // sanitizeAgentCreateHookResult keeps config.title on the returned config —
  // the stamped role title must survive the strict agent.create return schema.
  const sanitized = sanitizeAgentCreateHookResult({
    config: { cwd: repoDir, title: "Supervisor", labels: { seat: "supervisor" } } as never,
    env: { A: "1" },
  });
  assert.equal((sanitized.config as { title?: string }).title, "Supervisor", "config.title survives sanitizeAgentCreateHookResult");
});

test("formatPeerWorkspaceTitle derives the first summary clause — separators, the 56-char cap, and the no-description fallback (v0.0.31, ADR 0017 §5)", () => {
  assert.equal(formatPeerAgentTitle("T-08"), "Peer · T-08");
  assert.equal(formatPeerWorkspaceTitle("T-08"), "Peer · T-08", "no description yields the bare Peer title");
  assert.equal(formatPeerWorkspaceTitle("T-08", "   "), "Peer · T-08", "whitespace-only description yields no clause");
  assert.equal(formatPeerWorkspaceTitle("T-08", "— only a second clause"), "Peer · T-08", "an empty first clause yields no summary");
  assert.equal(formatPeerWorkspaceTitle("T-08", "Add login screen. Second sentence dropped."), "Peer · T-08 — Add login screen");
  assert.equal(formatPeerWorkspaceTitle("T-08", "Fix crash: the tail drops"), "Peer · T-08 — Fix crash");
  assert.equal(formatPeerWorkspaceTitle("T-08", "First clause; second clause"), "Peer · T-08 — First clause");
  assert.equal(formatPeerWorkspaceTitle("T-08", "First clause — second clause"), "Peer · T-08 — First clause");
  assert.equal(formatPeerWorkspaceTitle("T-08", "One. Two — three"), "Peer · T-08 — One", "the earliest separator wins");
  assert.equal(
    formatPeerWorkspaceTitle("T-08", "Colon:no-space is not a separator"),
    "Peer · T-08 — Colon:no-space is not a separator",
    "the separators need their trailing space",
  );
  assert.equal(formatPeerWorkspaceTitle("T-08", "a".repeat(56)), `Peer · T-08 — ${"a".repeat(56)}`, "exactly 56 chars is not truncated");
  assert.equal(formatPeerWorkspaceTitle("T-08", "a".repeat(57)), `Peer · T-08 — ${"a".repeat(56)}…`, "the clause caps at 56 chars with an ellipsis");
});

test("injectSessionEnv persists the Supervisor's workspaceId into the project registration JSON — never for an agent-role session (v0.0.31, ADR 0017 §5)", (t) => {
  const dir = makeTempDir("roles-session-workspace-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  // The identity arm: a native Supervisor session opens carrying its workspaceId.
  const opened = injectSessionEnv(
    { agentId: "sup-wks-1", cwd: repoDir, provider: "factory-supervisor", env: {}, workspaceId: "wks_sup_main" },
    stateDir,
    userHome,
  );
  assert.ok(opened !== undefined, "the supervisor session receives its factory env");
  const registrationPath = join(stateDir, "projects", slug, "project.json");
  const onDisk = JSON.parse(readFileSync(registrationPath, "utf8")) as Record<string, unknown>;
  assert.equal(onDisk.workspaceId, "wks_sup_main", "workspaceId lands in the registration JSON under the state dir");
  const bound = readProjectRegistration(stateDir, slug);
  assert.equal(bound?.workspaceId, "wks_sup_main");
  assert.equal(bound?.supervisor, "sup-wks-1");

  // An agent-role session inside a Task worktree never persists a workspaceId.
  const worktreeDir = join(stateDir, "projects", slug, "worktrees", "T-08");
  mkdirSync(worktreeDir, { recursive: true });
  const peerEnv: Record<string, string> = {};
  const peer = injectSessionEnv(
    { agentId: "peer-wks-1", cwd: worktreeDir, provider: "factory-peer", env: peerEnv, workspaceId: "wks_peer" },
    stateDir,
    userHome,
  );
  assert.ok(peer !== undefined, "the peer session receives its factory env");
  assert.equal(peer.env.PASEO_FACTORY_SEAT, "agent");
  assert.equal(
    readProjectRegistration(stateDir, slug)?.workspaceId,
    "wks_sup_main",
    "an agent-role session never overwrites the persisted workspaceId",
  );

  // The associated-correlation arm: the token issued at create time carries the bind.
  const created = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-lead", cwd: repoDir, title: "Lead" } },
    stateDir,
    userHome,
  );
  const correlationId = created?.env?.PASEO_FACTORY_CORRELATION;
  assert.ok(correlationId !== undefined, "the lead create issued a correlation token");
  const leadOpened = injectSessionEnv(
    { agentId: "lead-wks-1", cwd: repoDir, env: { PASEO_FACTORY_CORRELATION: correlationId }, workspaceId: "wks_sup_main" },
    stateDir,
    userHome,
  );
  assert.ok(leadOpened !== undefined, "the associated lead session receives its factory env");
  const afterLead = readProjectRegistration(stateDir, slug);
  assert.equal(afterLead?.lead, "lead-wks-1", "the associated-correlation arm binds the lead seat");
  assert.equal(afterLead?.workspaceId, "wks_sup_main", "persisting workspaceId again keeps the same main workspace");
  assert.equal(afterLead?.supervisor, "sup-wks-1", "the workspaceId write never clobbers the supervisor binding");
});

test("injectSessionEnv never persists workspaceId from a session that did not bind the seat — an occupied supervisor keeps its Workspace (v0.0.31, ADR 0017 §5)", (t) => {
  const dir = makeTempDir("roles-seat-workspace-occupied-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  // The first Supervisor session binds the seat and persists its Workspace.
  const firstEnv: Record<string, string> = {};
  const first = injectSessionEnv(
    { agentId: "sup-a", cwd: repoDir, provider: "factory-supervisor", env: firstEnv, workspaceId: "wks_sup_main" },
    stateDir,
    userHome,
  );
  assert.ok(first !== undefined, "the first supervisor session receives its factory env");
  assert.equal(readProjectRegistration(stateDir, slug)?.workspaceId, "wks_sup_main");

  // A second supervisor session in a DIFFERENT Workspace never re-points the
  // registration's workspaceId: it did not bind the seat, so per
  // Implementation Decision 1 it must not persist its Workspace either.
  const secondEnv: Record<string, string> = {};
  const second = injectSessionEnv(
    { agentId: "sup-b", cwd: repoDir, provider: "factory-supervisor", env: secondEnv, workspaceId: "wks_other" },
    stateDir,
    userHome,
  );
  assert.ok(second !== undefined, "the second session still carries its env");
  const reg = readProjectRegistration(stateDir, slug);
  assert.equal(reg?.supervisor, "sup-a", "an occupied seat is never displaced");
  assert.equal(reg?.workspaceId, "wks_sup_main", "a session that did not bind the seat never persists its workspaceId");
});

test("CJS bundle regression: ensureFactoryBinScripts, injectRoleOnCreate, and injectSessionEnv materialize <stateDir>/bin/bridge.mjs even when esbuild strips import.meta.url in CJS mode", async (t) => {
  const { build } = await import("esbuild");
  const { createRequire } = await import("node:module");
  const dir = makeTempDir("roles-cjs-bridge-");
  disposeDir(t, dir);

  const paseoHome = join(dir, "paseo-home");
  const stateDir = join(paseoHome, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo(dir);
  mkdirSync(paseoHome, { recursive: true });
  writeFileSync(
    join(paseoHome, "config.json"),
    JSON.stringify({
      plugins: {
        "paseo-factory": {
          source: "directory",
          path: join(repoRoot, "plugin"),
          enabled: true,
        },
      },
    }),
  );

  // Compile roles.ts (which bundles agy-home.ts) as CommonJS (just like Paseo's plugin loader does, where import.meta is {})
  const bundled = await build({
    entryPoints: [join(repoRoot, "plugin", "server", "roles.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
  });
  const cjsMod = { exports: {} as Record<string, unknown> };
  const req = createRequire(import.meta.url);
  const runCjs = new Function("exports", "require", "module", bundled.outputFiles[0]!.text);
  runCjs(cjsMod.exports, req, cjsMod);

  const injectRoleOnCreateCjs = cjsMod.exports.injectRoleOnCreate as typeof injectRoleOnCreate;
  const injected = injectRoleOnCreateCjs(
    {
      config: {
        provider: "factory-supervisor",
        cwd: repoDir,
        title: "New Chat",
      },
    },
    stateDir,
    join(dir, "user-home"),
  );
  assert.ok(injected);
  assert.equal(existsSync(join(stateDir, "bin", "bridge.mjs")), true, "injectRoleOnCreate in CJS mode materializes bridge.mjs on disk");
  assert.equal(existsSync(join(stateDir, "bin", "agy-pre-tool-hook.mjs")), true, "injectRoleOnCreate in CJS mode materializes agy-pre-tool-hook.mjs on disk");

  // Also verify injectSessionEnv in CJS mode materializes bridge.mjs when opening a session on a fresh stateDir
  const dir2 = makeTempDir("roles-cjs-bridge2-");
  disposeDir(t, dir2);
  const paseoHome2 = join(dir2, "paseo-home");
  const stateDir2 = join(paseoHome2, "plugin-state", "paseo-factory");
  mkdirSync(paseoHome2, { recursive: true });
  writeFileSync(
    join(paseoHome2, "config.json"),
    JSON.stringify({
      plugins: {
        "paseo-factory": {
          source: "directory",
          path: join(repoRoot, "plugin"),
          enabled: true,
        },
      },
    }),
  );
  const injectSessionEnvCjs = cjsMod.exports.injectSessionEnv as typeof injectSessionEnv;
  const opened = injectSessionEnvCjs(
    { agentId: "sup-cjs-1", cwd: repoDir, provider: "factory-supervisor", env: {} },
    stateDir2,
    join(dir2, "user-home"),
  );
  assert.ok(opened);
  assert.equal(existsSync(join(stateDir2, "bin", "bridge.mjs")), true, "injectSessionEnv in CJS mode materializes bridge.mjs on disk");
});

test("resolveOrBootstrapProject / ensureGitRepository: initializes Git and creates an initial empty commit on non-Git or unborn directories while refusing unsafe or missing paths (v0.0.35, ADR 0024)", (t) => {
  const dir = makeTempDir("bootstrap-git-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  // 1. Plain existing directory without .git -> initializes git + initial empty commit
  const plainDir = join(dir, "greenfield-app");
  mkdirSync(plainDir, { recursive: true });
  assert.equal(resolveProject(plainDir).ok, false, "plain directory is not yet a git repository");

  const bootstrapped = resolveOrBootstrapProject(plainDir, { stateDir, userHome });
  assert.equal(bootstrapped.ok, true, "greenfield directory is bootstrapped into a Git repository");
  if (bootstrapped.ok) {
    assert.equal(bootstrapped.bootstrapped, true);
    assert.match(bootstrapped.slug, /^greenfield-app-[0-9a-f]{6}$/);
    const headSha = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: plainDir, encoding: "utf8" }).trim();
    assert.match(headSha, /^[0-9a-f]{40}$/, "HEAD resolves to an initial commit so per-Task worktrees work immediately");
    const subject = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: plainDir, encoding: "utf8" }).trim();
    assert.equal(subject, "chore: initialize repository");
  }

  // Subsequent call on already-initialized repo returns bootstrapped: false without adding commits
  const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: plainDir, encoding: "utf8" }).trim();
  const second = ensureGitRepository(plainDir, { stateDir, userHome });
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal(second.bootstrapped, false);
    const headAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: plainDir, encoding: "utf8" }).trim();
    assert.equal(headAfter, headBefore, "existing HEAD commit is preserved untouched");
  }

  // 2. Unborn git repository (git init ran, but 0 commits so HEAD does not exist) -> creates initial empty commit
  const unbornDir = join(dir, "unborn-app");
  mkdirSync(unbornDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: unbornDir });
  const unbornRes = resolveOrBootstrapProject(unbornDir, { stateDir, userHome });
  assert.equal(unbornRes.ok, true);
  if (unbornRes.ok) {
    assert.equal(unbornRes.bootstrapped, true);
    const headSha = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: unbornDir, encoding: "utf8" }).trim();
    assert.match(headSha, /^[0-9a-f]{40}$/);
  }

  // 3. Safety guards: refuses non-existent directory, '/', os.homedir(), userHome, and paths inside stateDir
  const missingRes = resolveOrBootstrapProject(join(dir, "does-not-exist"), { stateDir, userHome });
  assert.equal(missingRes.ok, false);
  if (!missingRes.ok) assert.equal(missingRes.code, "missing-directory");

  const rootRes = resolveOrBootstrapProject("/", { stateDir, userHome });
  assert.equal(rootRes.ok, false);
  if (!rootRes.ok) assert.equal(rootRes.code, "unsafe-directory");

  const osHomeRes = resolveOrBootstrapProject(homedir(), { stateDir, userHome });
  assert.equal(osHomeRes.ok, false);
  if (!osHomeRes.ok) assert.equal(osHomeRes.code, "unsafe-directory");

  const userHomeRes = resolveOrBootstrapProject(userHome, { stateDir, userHome });
  assert.equal(userHomeRes.ok, false);
  if (!userHomeRes.ok) assert.equal(userHomeRes.code, "unsafe-directory");

  const stateSubdir = join(stateDir, "projects", "foo");
  mkdirSync(stateSubdir, { recursive: true });
  const stateRes = resolveOrBootstrapProject(stateSubdir, { stateDir, userHome });
  assert.equal(stateRes.ok, false);
  if (!stateRes.ok) assert.equal(stateRes.code, "unsafe-directory");

  const paseoHome = join(userHome, ".paseo-factory");
  const paseoSubdir = join(paseoHome, "projects");
  mkdirSync(paseoSubdir, { recursive: true });
  const paseoHomeRes = resolveOrBootstrapProject(paseoHome, { stateDir, paseoHome });
  assert.equal(paseoHomeRes.ok, false, "refuses paseoHome directory itself");
  if (!paseoHomeRes.ok) assert.equal(paseoHomeRes.code, "unsafe-directory");
  const paseoSubRes = resolveOrBootstrapProject(paseoSubdir, { stateDir, paseoHome });
  assert.equal(paseoSubRes.ok, false, "refuses subdirectories inside paseoHome");
  if (!paseoSubRes.ok) assert.equal(paseoSubRes.code, "unsafe-directory");
});

test("injectRoleOnCreate and injectSessionEnv: starting Supervisor (Factory) or Lead (Factory) in a greenfield non-Git folder bootstraps Git, injects role contract & MCP, and registers the Project (v0.0.35, ADR 0024)", (t) => {
  const dir = makeTempDir("roles-greenfield-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  // 1. Create a brand-new folder without .git and invoke injectRoleOnCreate for factory-supervisor
  const greenfieldSupDir = join(dir, "new-workspace-sup");
  mkdirSync(greenfieldSupDir, { recursive: true });
  assert.equal(existsSync(join(greenfieldSupDir, ".git")), false);

  const supInjected = injectRoleOnCreate<AgentCreateRequest>(
    {
      config: {
        provider: "factory-supervisor",
        cwd: greenfieldSupDir,
        title: "Build a todo app",
      },
    },
    stateDir,
    userHome,
  );
  assert.ok(supInjected !== undefined, "injectRoleOnCreate succeeds on a greenfield non-Git folder for factory-supervisor");
  assert.equal(existsSync(join(greenfieldSupDir, ".git")), true, ".git was automatically initialized");
  const headSha = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: greenfieldSupDir, encoding: "utf8" }).trim();
  assert.match(headSha, /^[0-9a-f]{40}$/, "initial empty commit was created so HEAD resolves");
  assert.equal(supInjected.config.title, SEAT_TITLES.supervisor);
  assert.match(supInjected.config.systemPrompt ?? "", /Supervisor seat of the paseo-factory/);
  assert.ok((supInjected.config.mcpServers as Record<string, unknown>)?.paseo_factory !== undefined, "paseo_factory MCP server injected");
  const slug = supInjected.env?.PASEO_FACTORY_PROJECT ?? "";
  assert.match(slug, /^new-workspace-sup-[0-9a-f]{6}$/);
  const reg = readProjectRegistration(stateDir, slug);
  assert.ok(reg !== undefined, "project registration written to <stateDir>/projects/<slug>/project.json");
  const resolvedSup = resolveProject(greenfieldSupDir);
  assert.equal(reg.root, resolvedSup.ok ? resolvedSup.root : "");
  assert.equal(reg.name, "new-workspace-sup", "ensureProjectRegistered persists name in project.json");
  assert.equal(reg.commonDir, resolvedSup.ok ? resolvedSup.gitCommonDir : "", "ensureProjectRegistered persists commonDir in project.json");

  // 2. Also verify factory-lead on a greenfield non-Git folder via injectSessionEnv directly
  const greenfieldLeadDir = join(dir, "new-workspace-lead");
  mkdirSync(greenfieldLeadDir, { recursive: true });
  const leadEnv: Record<string, string> = {};
  const leadOpened = injectSessionEnv(
    {
      agentId: "lead-green-1",
      cwd: greenfieldLeadDir,
      provider: "factory-lead",
      env: leadEnv,
      workspaceId: "wks_lead_green",
    },
    stateDir,
    userHome,
  );
  assert.ok(leadOpened !== undefined, "injectSessionEnv succeeds on a greenfield non-Git folder for factory-lead");
  const leadSlug = leadOpened.env.PASEO_FACTORY_PROJECT ?? "";
  assert.match(leadSlug, /^new-workspace-lead-[0-9a-f]{6}$/);
  assert.equal(readProjectRegistration(stateDir, leadSlug)?.lead, "lead-green-1");
  assert.equal(readProjectRegistration(stateDir, leadSlug)?.workspaceId, "wks_lead_green");

  // 3. Refuses to bootstrap userHome or '/' when starting a seat there
  const refusedHome = injectRoleOnCreate(
    {
      config: {
        provider: "factory-supervisor",
        cwd: userHome,
        title: "Accidental home launch",
      },
    },
    stateDir,
    userHome,
  );
  assert.equal(refusedHome, undefined, "refuses to initialize Git in userHome");
  assert.equal(existsSync(join(userHome, ".git")), false);
});




test("role surfaces enforce rolling waves, modular isolated tests, bounded checks, and context-ceiling recovery", t => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const root = makeGitRepo(dir);
  for (const seat of ["lead", "supervisor"] as const) {
    const surfaces = [renderRoleContract(seat), renderSeatContract(seat, { root, slug: "repo" }), ROLE_PROMPTS[seat],
      renderSeatBootstrapPrompt({ seat, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath, path: "/usr/bin", lane: "pi/model", project: { root, slug: "repo" } }),
      renderSeatBootstrap({ seat, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath, path: "/usr/bin", lane: "pi/model", project: { root, slug: "repo" } }),
      buildSeatKickoffPacket({ role: seat, projectSlug: "repo", projectRoot: root, ledgerEvents: [] })];
    for (const surface of surfaces) {
      assert.match(surface, /monolithic test file/);
      assert.match(surface, /per-slice test files/);
      assert.doesNotMatch(surface, /Godot|Unity|Phaser|playable Hero|Rain of Fire/);
      if (seat === "lead") {
        assert.match(surface, /rolling-wave outline/);
        assert.match(surface, /Stable Checkpoint inspect repo growth and split/);
        assert.match(surface, /T-04a.*T-04b/);
        assert.match(surface, /isolated fixture/);
        assert.match(surface, /timeout/);
        assert.match(surface, /BLOCKED \(context-ceiling\)/);
        assert.match(surface, /peer-handoff-<task>.md/);
      }
    }
  }
  for (const surface of [renderRoleContract("agent"), renderAgentContract("T-04", "repo"), ROLE_PROMPTS.agent]) {
    assert.doesNotMatch(surface, /Run the full cumulative Gate before (?:factory-claim|agent_claim)/i);
    assert.match(surface, /agent_claim.*queued|queued.*end your turn/i);
    assert.doesNotMatch(surface, /Godot|Unity|Phaser/);
  }
  for (const surface of [renderRoleContract("agent", { disposition: "engineer" }), renderAgentContract("T-04", "repo", "engineer")]) {
    assert.match(surface, /per-slice test files/);
    assert.match(surface, /isolated fixture/);
    assert.match(surface, /explicit timeouts/);
    assert.match(surface, /never pre-run the full cumulative Gate before `agent_claim`/i);
  }
});

test("Lead role surfaces require vertical user journeys after at most two setup waves (ADR 0044)", () => {
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /1–2 setup waves/);
    assert.match(surface, /T-01 shell\/harness\/tokens.*T-02 core schema\/seam/);
    assert.match(surface, /T-03\+ delivers vertical user-facing journey slices.*interactive UI \+ wiring \+ journey test/);
    assert.match(surface, /never horizontal backend chains over placeholder screens/);
    assert.match(surface, /split oversized waves along distinct user journeys\/screens/);
  }
});

test("Lead briefs preserve implementation freedom with focused journey verification (ADR 0044)", () => {
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", { root: "/workspace/repo", slug: "repo" }),
    ROLE_PROMPTS.lead, buildSeatKickoffPacket({ role: "lead", projectSlug: "repo", projectRoot: "/workspace/repo", ledgerEvents: [] })]) {
    assert.match(surface, /4-Part Brief: Cap/);
    assert.match(surface, /Bounded Outcome.*Contract Boundary & Regression Invariants.*Excluded \/ Deferred to Later Waves.*Verification.*exact Gate command/);
    assert.match(surface, /never pre-solve signatures/);
    assert.match(surface, /require 4–6 test files/);
    assert.match(surface, /1–2 slice\/journey files suffice/);
  }
});

test("buildRoleKickoffPrompt embeds the Open Design Linked Specification exactly once per role (v0.0.97, ADR 0047 Decision 1)", (t) => {
  const dir = makeTempDir("roles-kickoff-dedup-");
  disposeDir(t, dir);
  const root = join(dir, "repo");
  mkdirSync(join(root, "design"), { recursive: true });
  writeFileSync(join(root, "design/open-design-link.json"), JSON.stringify({ projectId: "owner", projectName: "Checkout flow", sourceUpdatedAt: 1, syncedAt: "2026-11-02", screenCount: 4, files: [], digest: "abc" }));
  const project = { root, slug: "repo" };
  const occurrences = (surface: string) => surface.split("Open Design Linked Specification").length - 1;

  // The regression: renderRoleContract("lead") already embeds the spec, so the
  // Lead kickoff must not prepend a second copy into config.systemPrompt.
  const leadKickoff = buildRoleKickoffPrompt("lead", { project });
  assert.equal(occurrences(leadKickoff), 1, "the Lead kickoff embeds the Open Design Linked Specification exactly once");
  assert.match(leadKickoff, /Checkout flow/, "the single copy is the project's linked design catalog");

  // Every other role keeps today's behavior: the outer prepend is their only copy.
  for (const role of ["supervisor", "agent"] as const) {
    assert.equal(occurrences(buildRoleKickoffPrompt(role, { project })), 1, `the ${role} kickoff still embeds the spec exactly once`);
  }
});

test("Lead wave laws cap 4-Part Briefs at 2,500 chars and make domain skills Peer-owned (v0.0.97, ADR 0047 Decisions 3–4)", () => {
  const briefLaw = LEAD_WAVE_LAWS.find((law) => law.startsWith("4-Part Brief"))!;
  assert.ok(briefLaw !== undefined, "the 4-Part Brief law exists");
  assert.match(briefLaw, /Cap `Contract\.description` <= 2,500 chars/);
  assert.match(briefLaw, /never pre-solve signatures/);
  assert.match(briefLaw, /Peer-Owned Domain Skills: never `cat` framework SKILL\.md/);
  assert.match(briefLaw, /Peer uses `<available_skills>`/);

  // The contract states the Peer-Owned rule as its own law line, and every Lead
  // surface carries the cap and the SKILL.md prohibition.
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /Peer-Owned Domain Skills: [Nn]ever `cat` framework SKILL\.md/);
    assert.match(surface, /<= 2,500 chars/);
    assert.match(surface, /<available_skills>/);
  }
});

test("Lead closure review reads bounded per-file diffs without REPL middle-truncation batches (v0.0.97, ADR 0047 Decision 4)", () => {
  const closureLaw = LEAD_WAVE_LAWS.find((law) => law.startsWith("Closure & Integration Loop"))!;
  assert.ok(closureLaw !== undefined, "the Closure & Integration Loop law exists");
  // Report and stat come first, then targeted per-file diffs in bounded chunks.
  assert.match(closureLaw, /read `<projectStateDir>\/report-<task>-<n>\.md`.*`git show --stat "<sha>"`/);
  assert.match(closureLaw, /`git diff "<sha>\^" "<sha>" -- <file>`/);
  assert.match(closureLaw, /<= 6,000-token chunks/);
  assert.match(closureLaw, /never `JSON\.stringify` \(`text\(\{i,\.\.\.r\}\)`\) over multi-file diffs\/`cat`/);

  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /<= 6,000-token chunks/);
    assert.match(surface, /JSON\.stringify/);
    assert.match(surface, /report-<task>-<n>\.md/);
  }
});

test("the primary lead_set_contract example drops skills curation while the skills field stays optional (v0.0.97, ADR 0047 Decision 3)", () => {
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input)]) {
    const example = surface.match(/paseo-factory_lead_set_contract\(\{[^\n]+/)![0];
    assert.ok(!example.includes("skills"), `the primary example carries no skills parameter: ${example}`);
    assert.doesNotMatch(surface, /skills: \["tdd"\]/, "no surface teaches Lead to curate Contract.skills via the example");
  }
  for (const bootstrap of [renderSeatBootstrapPrompt(input), renderSeatBootstrap(input)]) {
    assert.match(bootstrap, /\[--skills <s1,s2>\]/);
  }
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead]) {
    assert.match(surface, /set Contracts \(gate,description,artifact,skills,reopenConditions\)/, "the Contract schema still names skills as an optional field");
  }
});

test("Lead review accepts genuine contracted GREEN proof without inventing post-Gate probes (ADR 0044)", () => {
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /Gate GREEN \(exit 0\) and Watch < 0\.5/);
    assert.match(surface, /git show --stat "<sha>".*git diff "<sha>\^" "<sha>"/);
    assert.match(surface, /If claimed behavior disappeared, would test fail\?/);
    assert.match(surface, /accept GREEN genuine proof via `lead_accept_task`\/`lead_merge`/);
    assert.match(surface, /never.*`node -e`\/`node <<'JS'`\/`npx tsx -e`\/`python3 -c` probes/);
    for (const example of ["node -e", "node <<'JS'", "npx tsx -e", "python3 -c"]) assert.ok(surface.includes(example));
    assert.match(surface, /never re-contract for DRYness\/polish/);
  }
});

test("Lead wave laws require a bounded Project notebook at <projectStateDir>/notebook.md outside <project-root> (v0.1.0, ADR 0048 Decision 1)", () => {
  const notebookLaw = LEAD_WAVE_LAWS.find((law) => law.includes("<projectStateDir>/notebook.md"))!;
  assert.ok(notebookLaw !== undefined, "the Project notebook law exists");

  // The law itself carries the cap, both fixed section headers with their
  // subsections and table columns, and the audience-separation prohibition.
  assert.match(notebookLaw, /<= 80 lines\/<= 4 KB/);
  assert.match(notebookLaw, /outside `<project-root>`/);
  assert.match(notebookLaw, /## 1\. Verification & Run Recipe/);
  assert.match(notebookLaw, /Worktree & Env Setup.*Fast Slice Check.*Full Cumulative Gate.*Process & Port Cleanup/);
  assert.match(notebookLaw, /## 2\. Recurrence Guard/);
  assert.match(notebookLaw, /\| ID \| Cause → Effect Mechanism \| Evidence \(Task \/ seq\) \| State \| Enforcement \|/);
  assert.match(notebookLaw, /never write `<project-root>\/\.scratch\/notebook\.md` or Lead recipes in `AGENTS\.md`\/`CONTEXT\.md`/);

  // Every Lead surface (contract, seat contract, ROLE_PROMPTS, bootstraps,
  // Turn-1 kickoff packet) carries the notebook upkeep obligations.
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /<projectStateDir>\/notebook\.md/);
    assert.match(surface, /<= 80 lines\/<= 4 KB/);
    assert.match(surface, /## 1\. Verification & Run Recipe/);
    assert.match(surface, /## 2\. Recurrence Guard/);
    assert.match(surface, /never write `<project-root>\/\.scratch\/notebook\.md` or Lead recipes in `AGENTS\.md`\/`CONTEXT\.md`/);
  }
});

test("Lead wave laws condense the Project notebook / Recurrence Guard ceremonies into one compact operational principle — no state-machine prose, no tier hierarchy (ADR 0053 §5, amended by ADR 0052 Decision 2)", () => {
  const guardLaw = LEAD_WAVE_LAWS.find((law) => law.startsWith("Project Notebook & Recurrence Guard"))!;
  assert.ok(guardLaw !== undefined, "the condensed Project Notebook & Recurrence Guard law exists");

  // The compact principle keeps the load-bearing levers: evidence citations, the
  // recurrence threshold, the one-change cap, mechanical-first preference, and
  // the Owner Ratification path for prose edits.
  assert.match(guardLaw, /Task \(seq N\)/);
  assert.match(guardLaw, /no rule for 1x/);
  assert.match(guardLaw, />= 2 distinct seqs/);
  assert.match(guardLaw, /<= 1 hardening per Stable Checkpoint/);
  assert.match(guardLaw, /mechanical first/);
  assert.match(guardLaw, /4-Line Ratification Card/);

  // The bureaucratic state machine and the 3-Tier hierarchy are gone — from the
  // law itself and from every Lead surface (contract, seat contract, ROLE_PROMPTS,
  // bootstraps, Turn-1 kickoff packet). The graduation state names ADR 0052
  // Decision 2 reintroduced (`State: verified`, `State: observed (1x)`) are the
  // exception — the dedicated notebook-graduation test below pins those.
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.doesNotMatch(surface, /observed → recurred → hardened → verified/);
    assert.doesNotMatch(surface, /State: hardened/);
    assert.doesNotMatch(surface, /Tier 1 \(Mechanical Structure\)/);
    assert.doesNotMatch(surface, /Tier 2 \(1-Line Repo Convention\)/);
    assert.doesNotMatch(surface, /Tier 3 \(No-Op Rule Deprecation\)/);
    assert.match(surface, /Task \(seq N\)/);
    assert.match(surface, /<= 1 hardening per Stable Checkpoint/);
  }
});

test("Lead wave laws rewrite the Project notebook for the plugin single writer — lead_update_notebook / factory notebook, never .scratch/notebook.md — with the seatworks 3-rule graduation and the Tier-2 quote cap (ADR 0052 Decisions 1–2, ticket 06)", () => {
  const guardLaw = LEAD_WAVE_LAWS.find((law) => law.startsWith("Project Notebook & Recurrence Guard"))!;
  assert.ok(guardLaw !== undefined, "the Project Notebook & Recurrence Guard law exists");

  // The single-writer law: the notebook is maintained through the plugin's
  // lead_update_notebook / factory notebook, never by writing a notebook file
  // inside <project-root> (the OS-sandboxed codex Lead failure mode).
  assert.match(guardLaw, /lead_update_notebook/);
  assert.match(guardLaw, /factory notebook/);
  assert.match(guardLaw, /never write `<project-root>\/\.scratch\/notebook\.md`/);

  // The row cap and the seatworks 3-rule graduation discipline.
  assert.match(guardLaw, /<= 12 rows/);
  assert.match(guardLaw, /fold shared mechanisms/);
  assert.match(guardLaw, /retire `State: verified` after 3 waves/);
  assert.match(guardLaw, /expire `State: observed \(1x\)` after 5 waves/);

  // The Tier-2 quote cap: prose conventions are a 2–3 wave bridge, then Tier-1.
  assert.match(guardLaw, /<= 2–3 waves then Tier-1/);

  // Every Lead surface carries the single writer, the row cap, and the graduation.
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /lead_update_notebook/);
    assert.match(surface, /\.scratch\/notebook\.md/);
    assert.match(surface, /<= 12 rows/);
    assert.match(surface, /State: observed \(1x\)/);
    assert.match(surface, /State: verified/);
    assert.match(surface, /strictly project-owned verification\/run facts/);
    assert.match(surface, /never record Factory MCP tool names, CLI commands\/flags, or SLP workflow laws/);
  }
});

test("Lead wave laws cap post-split verification tails at 1 combined journey wave and forbid standalone test-only negative-matrix sub-wave chains (ADR 0052 Decision 3, User Story 24)", () => {
  const boundedLaw = LEAD_WAVE_LAWS.find((law) => law.startsWith("Bounded Verification & Context-Ceiling Recovery"))!;
  assert.ok(boundedLaw !== undefined, "the Bounded Verification & Context-Ceiling Recovery law exists");

  // The verification tail after a context-ceiling split is ONE combined journey
  // wave — happy path and failure/retry recovery together, not a chain.
  assert.match(boundedLaw, /<= 1 combined journey wave/);
  assert.match(boundedLaw, /happy \+ failure\/retry/);
  // Standalone test-only negative-matrix sub-wave chains are explicitly forbidden.
  assert.match(boundedLaw, /standalone test-only negative-matrix sub-wave chains/);
  assert.match(boundedLaw, /`src\/` frozen or stub refusals/);
  assert.match(boundedLaw, /are forbidden/);

  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /<= 1 combined journey wave/);
    assert.match(surface, /test-only negative-matrix sub-wave chains/);
  }
});

test("Lead wave laws make recurred context-ceiling on a >1,500-line central file a structural module/fixture extraction wave (ADR 0052 Decision 4)", () => {
  const boundedLaw = LEAD_WAVE_LAWS.find((law) => law.startsWith("Bounded Verification & Context-Ceiling Recovery"))!;
  assert.ok(boundedLaw !== undefined, "the Bounded Verification & Context-Ceiling Recovery law exists");

  // Two context-ceiling BLOCKEDs on Tasks touching the same central
  // orchestration / provider / test-fixture file over 1,500 lines mandate the
  // structural decomposition, not more micro-splitting around the monolith.
  assert.match(boundedLaw, />= 2 ceiling BLOCKEDs/);
  assert.match(boundedLaw, /central file > 1,500 lines/);
  assert.match(boundedLaw, /Wave Hardening extraction/);
  assert.match(boundedLaw, /~200–400 line modules/);
  assert.match(boundedLaw, /instead of micro-splitting/);

  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /central file > 1,500 lines/);
    assert.match(surface, /Wave Hardening extraction/);
    assert.match(surface, /~200–400 line modules/);
  }
});

test("Lead closure reuses the shared cumulative Gate runner parameterized by the slice's test file and never re-contracts a GREEN wave for test polish (ADR 0052 Decision 5)", () => {
  const closureLaw = LEAD_WAVE_LAWS.find((law) => law.startsWith("Closure & Integration Loop"))!;
  assert.ok(closureLaw !== undefined, "the Closure & Integration Loop law exists");

  // Shared Gate runner parameterized by the current slice's test file — no
  // per-task scripts/verify-<task>.mjs minting.
  assert.match(closureLaw, /Reuse shared cumulative Gate runner parameterized by slice test file/);
  assert.match(closureLaw, /scripts\/verify-<task>\.mjs/);
  // Once GREEN + outcome + falsification hold, landing is immediate — test
  // polish alone never re-opens a GREEN wave; structural cleanup defers to
  // Wave Hardening.
  assert.match(closureLaw, /never re-contract for DRYness\/polish/);

  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /shared cumulative Gate runner parameterized by slice test file/);
    assert.match(surface, /scripts\/verify-<task>\.mjs/);
    assert.match(surface, /never re-contract for DRYness\/polish/);
  }
});

test("Lead wave laws reference the ADR 0054 surfaces — single worker lane with per-dispatch thinking by uncertainty, disposition-specific handoff evidence, and lead_close_task retirement (ADR 0054 Decisions 2/4/5, tickets 03/04/05)", () => {
  const briefLaw = LEAD_WAVE_LAWS.find((law) => law.startsWith("4-Part Brief"))!;
  assert.ok(briefLaw !== undefined, "the 4-Part Brief law exists");

  // Per-dispatch effort: the single Owner-configured worker lane carries all
  // four dispositions; thinking is selected by uncertainty and verification
  // burden with a mandatory reason — never by disposition label.
  assert.match(briefLaw, /`worker` lane/);
  assert.match(briefLaw, /`thinking`.*`thinkingReason`/);
  assert.match(briefLaw, /by uncertainty\/verification burden, never by disposition/);

  // Disposition-specific 6-Field Handoff evidence expectations (ticket 03).
  assert.match(briefLaw, /alternatives, counterargument, reversal conditions, `file:line`/);
  assert.match(briefLaw, /`reviewer`.*argues strongest `claim` \+ `file:line` weakness without manufacturing objections/);
  assert.match(briefLaw, /`scout`.*`file:line` paths, unknowns, confidence `low\|medium\|high`/);

  // lead_close_task is the clean retirement for superseded or split unaccepted
  // Tasks (ticket 05) — it lives where the context-ceiling split is ruled.
  const boundedLaw = LEAD_WAVE_LAWS.find((law) => law.startsWith("Bounded Verification & Context-Ceiling Recovery"))!;
  assert.ok(boundedLaw !== undefined, "the Bounded Verification & Context-Ceiling Recovery law exists");
  assert.match(boundedLaw, /lead_close_task/);
  assert.match(boundedLaw, /superseded Task/);

  // Every Lead surface carries the per-dispatch effort law and the retirement.
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /never by disposition/);
    assert.match(surface, /lead_close_task/);
  }
});

test("the Lead command block names lead_update_notebook, lead_close_task, and the per-dispatch --thinking effort (v0.5.0, ADR 0052 §1 / ADR 0054 §4–§5)", () => {
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input)]) {
    // MCP vocabulary: notebook single writer, clean task retirement, and the
    // thinking/thinkingReason pair on dispatch.
    assert.match(surface, /lead_update_notebook\(\{ content/);
    assert.match(surface, /lead_close_task\(\{ task/);
    assert.match(surface, /paseo-factory_lead_dispatch_agent\(\{ tasks:?\s*\["<id>"\],?\s*thinking/);
    assert.match(surface, /thinkingReason/);
  }
  // Bootstraps carry the Day-1 CLI flag vocabulary; contracts carry the 1-line CLI fallback pointer.
  for (const bootstrap of [renderSeatBootstrapPrompt(input), renderSeatBootstrap(input)]) {
    assert.match(bootstrap, /run <task> \[<task>\.\.\.\] \[--thinking <low\|medium\|high\|xhigh\|max>\]/);
    assert.match(bootstrap, /close --task <id> --reason "<text>"/);
    assert.match(bootstrap, /notebook \(--content <text> \| --file <path>\)/);
  }
  for (const contractSurface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead]) {
    assert.match(contractSurface, /If paseo_factory MCP is absent, use the factory CLI fallback via factory --help\./);
  }
  // The Supervisor block never gains the Lead-only vocabulary.
  for (const supervisorSurface of [renderRoleContract("supervisor"), renderSeatContract("supervisor", project), ROLE_PROMPTS.supervisor]) {
    assert.doesNotMatch(supervisorSurface, /lead_update_notebook/);
    assert.doesNotMatch(supervisorSurface, /notebook --content/);
  }
});

test("Supervisor outcome boundary presents Tier-2/Tier-3 proposals as the 4-Line Owner Ratification Card in English with active-language rule and edits AGENTS.md/CONTEXT.md only after explicit Owner Ratification (v0.1.0, ADR 0048 Decisions 2, 4)", () => {
  // The boundary constant itself codifies the card and the ratification gate.
  assert.match(SUPERVISOR_OUTCOME_BOUNDARY, />= 2 `Task \(seq N\)` citations in Recurrence Guard/);
  assert.match(SUPERVISOR_OUTCOME_BOUNDARY, /1\. Recurrence/);
  assert.match(SUPERVISOR_OUTCOME_BOUNDARY, /2\. Root Cause/);
  assert.match(SUPERVISOR_OUTCOME_BOUNDARY, /3\. Proposed Diff/);
  assert.match(SUPERVISOR_OUTCOME_BOUNDARY, /4\. Expected Effect/);
  assert.match(SUPERVISOR_OUTCOME_BOUNDARY, /matching Owner's active conversation language/);
  assert.match(SUPERVISOR_OUTCOME_BOUNDARY, /edit `<project-root>\/AGENTS\.md` or `<project-root>\/CONTEXT\.md` only after explicit Owner Ratification/);
  assert.match(SUPERVISOR_OUTCOME_BOUNDARY, /never unratified/);

  // Every Supervisor surface (contract, seat contract, ROLE_PROMPTS,
  // bootstraps, Turn-1 kickoff packet law line) carries the card and the gate.
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "supervisor" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("supervisor"), renderSeatContract("supervisor", project), ROLE_PROMPTS.supervisor,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "supervisor", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    assert.match(surface, /4-Line Owner Ratification Card/);
    assert.match(surface, /1\. Recurrence/);
    assert.match(surface, /2\. Root Cause/);
    assert.match(surface, /3\. Proposed Diff/);
    assert.match(surface, /4\. Expected Effect/);
    assert.match(surface, /matching Owner's active conversation language/);
    assert.match(surface, /`<project-root>\/AGENTS\.md` or `<project-root>\/CONTEXT\.md` only after explicit Owner Ratification/);
  }
});

test("Peer contract carries the disposition-neutral core + disposition-scoped clauses, Contract Before Test, and the 6-Field Handoff (ADR 0053 §2/§4–§5, ADR 0069, ADR 0074)", () => {
  for (const surface of [renderRoleContract("agent"), renderRoleAppendSystem("agent"), ROLE_PROMPTS.agent, renderAgentContract("T-06", "repo")]) {
    // Independent Peer with its own judgment — topology-blind, disposition-neutral.
    assert.match(surface, /independent Peer/i);
    assert.match(surface, /provisional map for this one turn/i);
    assert.match(surface, /never defend assumptions/i);
    assert.doesNotMatch(surface, /Strict Wave Boundary/);
    // Contract Before Test: the premise challenge fires immediately, before any
    // test or code, through agent_ask — never after 3 failures.
    assert.match(surface, /Contract Before Test/);
    assert.match(surface, /BEFORE writing tests or code/);
    assert.match(surface, /`agent_ask`/);
    assert.match(surface, /`reopen_premise` \| `gate_mismatch` \| `dependency` \| `clarify` \| `blocked`/);
    assert.match(surface, /`foundation` \| `dependency` \| `lifecycle` \| `API` \| `ownership` \| `verification`/);
    assert.match(surface, /paused for a ruling/);
    assert.doesNotMatch(surface, /Before escalating/);
    assert.doesNotMatch(surface, /third.*fail.*before.*escalat/i);
    // The false-RED law: a RED test explores implementation, never invents a contract.
    assert.match(surface, /RED test may explore implementation, but must never invent an undecided contract/);
    assert.match(surface, /loosen\/skip assertions to force GREEN/);
    // The 6-Field Handoff obligation.
    assert.match(surface, /Six-Field Handoff/);
    assert.match(surface, /`outcome` \(complete \| partial \| blocked \| reopen\)/);
    assert.match(surface, /`scope` \(concrete paths changed or read\)/);
    assert.match(surface, /`verification` \(commands \+ real output \+ deliberate skips\)/);
    assert.match(surface, /`unknowns` \(assumptions\/risks or "none"\)/);
    assert.match(surface, /Claiming done before done is worse than BLOCKED/);
    // Unknown is a legitimate result (the Scout law).
    assert.match(surface, /'Unknown' is a legitimate result/);
  }
  const engineerScoped = renderRoleContract("agent", { task: "T-06", project: { root: "/w/repo", slug: "repo" }, disposition: "engineer" });
  assert.match(engineerScoped, /independent engineer/i);
  assert.match(engineerScoped, /Commit completed work/);
  const scoutScoped = renderRoleContract("agent", { task: "T-06", project: { root: "/w/repo", slug: "repo" }, disposition: "scout" });
  assert.match(scoutScoped, /independent scout/i);
  assert.match(scoutScoped, /read-only-disposition-fence/);
});

test("Lead contract carries the canonical LEAD.md laws — neutral Briefs, Spec-vs-Code ruling, four dispositions, live in-place reconciliation, handoff-bearing acceptance, and the five Reviewer triggers (ADR 0053 §5, User Story 18)", () => {
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "lead" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("lead"), renderSeatContract("lead", project), ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    // Neutral Brief / no pre-solve: the provisional-map premise, stated to the Peer.
    assert.match(surface, /Neutral provisional map for ONE Peer turn/);
    assert.match(surface, /never pre-solve signatures/);
    // Spec-vs-Code conflict is the Lead's architectural ruling, or an architect rebuilds the boundary.
    assert.match(surface, /Spec-vs-Code Ruling/);
    assert.match(surface, /rule one reading with reason or dispatch `architect` first — never pass both readings/);
    // The four dispositions dispatched through lead_set_contract's disposition parameter.
    assert.match(surface, /Set `disposition` \(`scout`\|`architect`\|`engineer`\|`reviewer`\) on `lead_set_contract`/);
    for (const disposition of ["scout", "architect", "engineer", "reviewer"]) {
      assert.ok(surface.includes(`\`${disposition}\``), `the Lead vocabulary names the ${disposition} disposition`);
    }
    // Live, in-place challenge reconciliation (ticket 02 surfaces, ADR 0069).
    assert.match(surface, /Challenge Reconciliation \(live, in place\)/);
    assert.match(surface, /`lead_reply_peer` \(`lead_repoke_agent`\)/);
    assert.match(surface, /default `resetPeer: false`/);
    assert.match(surface, /`resetPeer: true` only on context drift or disposition change/);
    // Acceptance reads the 6-Field Handoff plus the attested diff before accepting.
    assert.match(surface, /report-<task>-<n>\.md` \(6-Field Handoff: Outcome, Snapshot, Scope, Verification, Unknown\/risk, Ownership/);
    assert.match(surface, /git diff "<sha>\^" "<sha>"/);
    assert.match(surface, /`lead_accept_task`/);
    assert.match(surface, /missing = ask Peer/);
    assert.match(surface, /Unknown stays Unknown/);
    // The independent Reviewer layer: default NO, five mandatory triggers.
    assert.match(surface, /Independent Reviewer — default is NO/);
    assert.match(surface, /5 triggers/);
    assert.match(surface, /Brief pre-solved/);
    assert.match(surface, /hard-to-reverse/);
    assert.match(surface, /suspect proof/);
    assert.match(surface, /without new evidence/);
  }
});

test("Supervisor contract carries neutral intent framing downward, the downward privacy firewall, and active SLP Loop Auditing coaching triggers (ADR 0053 §5, User Story 19)", () => {
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = { seat: "supervisor" as const, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project };
  for (const surface of [renderRoleContract("supervisor"), renderSeatContract("supervisor", project), ROLE_PROMPTS.supervisor,
    renderSeatBootstrapPrompt(input), renderSeatBootstrap(input),
    buildSeatKickoffPacket({ role: "supervisor", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] })]) {
    // Framing is the Lead's — the Supervisor transmits intent, never decomposition.
    assert.match(surface, /framing is the Lead's/);
    assert.match(surface, /not a second project Lead/);
    // The downward privacy firewall.
    assert.match(surface, /Downward Privacy Firewall/);
    assert.match(surface, /no verbatim Owner quotes\/transcripts/);
    assert.match(surface, /express decisions as project instructions/);
    // Active SLP Loop Auditing with the named coaching triggers.
    assert.match(surface, /Active SLP Loop Auditing/);
    assert.match(surface, /original Lead Brief → actual Peer response → explicit Lead disposition/);
    assert.match(surface, /Lead's summary alone is not proof that the loop closed/);
    assert.match(surface, /pre-solving Briefs/);
    assert.match(surface, /micro-splitting waves/);
    assert.match(surface, /deep reads instead of Scout/);
    assert.match(surface, /bouncing rulings/);
    assert.match(surface, /never product code\/worker commands/);
  }
});

test("role surfaces teach bounded serial waves, closure, and structured challenges (ADR 0029)", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const root = makeGitRepo(dir);
  const bootstrap = (seat: "supervisor" | "lead") => renderSeatBootstrapPrompt({
    seat, home: "/trial", stateDir: "/trial/state", nodePath: process.execPath,
    path: "/usr/bin", lane: "codex", project: { root, slug: "repo" },
  });
  for (const surface of [renderRoleContract("supervisor"), renderRoleAppendSystem("supervisor"), bootstrap("supervisor")]) {
    assert.match(surface, /Outcome & Architecture Boundary/);
    assert.match(surface, /Owner confirms/);
    assert.match(surface, /single-file `index\.html`/);
  }
  for (const surface of [renderRoleContract("lead"), renderRoleAppendSystem("lead"), bootstrap("lead"),
    buildSeatKickoffPacket({ role: "lead", projectSlug: "repo", projectRoot: root, ledgerEvents: [] })]) {
    assert.doesNotMatch(surface, /Fresh-eyes|wait for CLEAR|CONCERN-free/);
    assert.doesNotMatch(surface, /Parallel dispatch \(up to 3 Tasks\)/);
    for (const law of [/Serial Waves by Default/, /~120K/, /single-task dispatch only for isolated fixes/i,
      /never pass multi-subsystem.*monolithic Task/i, /index\.html/,
      /current wave only/, /<= 1 active writable `engineer` Peer per Project/i,
      /Bounded Outcome/, /Contract Boundary & Regression Invariants/,
      /Excluded \/ Deferred to Later Waves/, /Verification \(exact Gate command\)/,
      /git show --stat/, /git diff/, /lead_merge/, /final wave before `lead_report_to_supervisor`/,
      /spawn next wave same turn/, /never accept Needs-human/, /Peer \+ Lead = separation/i, /Re-contract defects/,
      /REOPEN_REQUEST/, /foundation\|dependency\|lifecycle\|API\|ownership\|verification/,
      /DEPENDENCY_REQUEST/, /BLOCKED/]) assert.match(surface, law);
  }
  for (const surface of [renderRoleContract("agent"), renderRoleAppendSystem("agent")]) {
    for (const law of [/Excluded \/ Deferred to Later Waves/, /third fix attempt hits the same symptom/,
      /stop local patching, inspect the underlying mechanism/,
      /reopen_premise/, /foundation.*dependency.*lifecycle.*API.*ownership.*verification/,
      /`dependency`/, /`blocked`/, /agent_ask/]) assert.match(surface, law);
  }
});

test("injectSessionEnv materializes an empty directory stub when resuming an archived Peer whose Task worktree was removed after Accept so PiRpcAgentClient does not fail with spawn pi ENOENT (ADR 0031)", (t) => {
  const dir = makeTempDir("roles-archived-worktree-resume-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user-home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  const deletedWorktree = join(stateDir, "projects", slug, "worktrees", "T-01");
  assert.equal(existsSync(deletedWorktree), false);

  const resumed = injectSessionEnv(
    {
      agentId: "archived-peer-t01",
      cwd: deletedWorktree,
      provider: "pi",
      reason: "resume",
      purpose: "history",
      env: {} as Record<string, string>,
    },
    stateDir,
    userHome,
  );
  assert.ok(resumed !== undefined);
  assert.equal(resumed.env.PASEO_FACTORY_SEAT, "agent");
  assert.equal(
    existsSync(deletedWorktree),
    true,
    "injectSessionEnv creates an empty directory stub at the removed Task worktree path on resume/history so spawn('pi', ..., { cwd }) succeeds",
  );
});

test("Peer create refreshes selected OAuth before provider fencing; coordination seats keep only Factory", async (t) => {
  const { syncPeerHelpersBeforeCreate } = await import("../plugin/server/roles.ts");
  const { catalog } = await import("../src/mcp/catalog.ts");
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state");
  mkdirSync(join(userHome, ".gemini/config"), { recursive: true });
  mkdirSync(join(userHome, ".gemini/antigravity"), { recursive: true });
  const url = "https://mcp.supabase.com/mcp";
  writeFileSync(join(userHome, ".gemini/config/mcp_config.json"), JSON.stringify({ mcpServers: { supabase: { serverUrl: url } } }));
  writeFileSync(join(userHome, ".gemini/antigravity/mcp_oauth_tokens.json"), JSON.stringify({ [url]: { token: { access_token: "valid-test-token", expiry: new Date(Date.now() + 3600000).toISOString() } } }));
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "helper-mcps.json"), JSON.stringify({ overrides: { supabase: true }, targets: { supabase: ["pi", "claude"] } }));
  setProjectHelperMcps(stateDir, "repo", ["supabase"]);
  await syncPeerHelpersBeforeCreate({ config: { provider: "factory-peer", cwd: dir } }, stateDir, userHome);
  for (const provider of ["claude", "codex", "opencode", "pi"]) for (const role of ["agent", "lead", "supervisor"] as const) {
    const result = applyProviderExecutionFence({ provider, cwd: dir, mcpServers: { stray: { command: "unused" } } }, { stateDir, userHome, role, projectSlug: "repo", correlationId: "test" });
    const servers = result.mcpServers as any;
    assert.equal(servers.stray, undefined);
    if (role === "agent" && ["pi", "claude"].includes(provider)) {
      assert.ok(servers.paseo_helper_codemode !== undefined, `${provider}: wrapped supabase routes through paseo_helper_codemode`);
      assert.equal(servers.supabase, undefined);
      assert.equal(
        resolvePeerHelperMcpPartitions({ stateDir, userHome, role: "agent", provider, projectSlug: "repo" }).wrapped.supabase?.headers?.Authorization,
        "Bearer valid-test-token",
      );
    } else {
      assert.equal(servers.paseo_helper_codemode, undefined);
      assert.equal(servers.supabase, undefined);
    }
    if (role === "supervisor" && provider === "opencode") assert.equal((result as any).providerOptions.permission.skill["*"], "allow");
  }
  assert.ok(catalog.roles.supervisor.includes("supervisor_accept_task"));
  assert.ok(catalog.roles.lead.includes("lead_reply_peer"));
  assert.ok(catalog.roles.lead.includes("lead_needs_human"));
});

// ---- Supervisor candidates (v0.6.1 W2, ADR 0057 §5) ------------------------------------------

test("isSupervisorCandidate recognises the three candidate arms — the factory-supervisor provider, the seat labels, and Paseo's picker on the Supervisor lane — and refuses other seats (02, ADR 0057 §5)", (t) => {
  const dir = makeTempDir("roles-supervisor-candidate-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "lanes.json"),
    `${JSON.stringify({ supervisor: "claude/opus-4-8", lead: "pi/zai/glm-5.3", worker: "pi/zai/glm-5.3" }, null, 2)}\n`,
  );
  const slug = "repo-abc123";

  // Arm 1 — started on the `factory-supervisor` role provider (the `Supervisor (Factory)` picker row).
  assert.equal(isSupervisorCandidate({ provider: "factory-supervisor" }, { stateDir, slug }), true);
  assert.equal(isSupervisorCandidate({ provider: "factory-supervisor/opus-4-8" }, { stateDir, slug }), true);
  // Arm 2 — carries `seat: supervisor` labels.
  assert.equal(isSupervisorCandidate({ provider: "pi/zai/glm-5.3", labels: { seat: "supervisor" } }, { stateDir, slug }), true);
  // Arm 3 — opened from Paseo's picker on the Supervisor lane's provider/model.
  assert.equal(isSupervisorCandidate({ provider: "claude/opus-4-8" }, { stateDir, slug }), true);
  assert.equal(isSupervisorCandidate({ provider: "claude", model: "opus-4-8" }, { stateDir, slug }), true);
  assert.equal(isSupervisorCandidate({ provider: "claude/sonnet-4-9" }, { stateDir, slug }), false, "the picker arm needs the lane's model when the model is known");

  // Never candidates: another provider family, the Lead and Peer identities, a task-bound Peer.
  assert.equal(isSupervisorCandidate({ provider: "pi/zai/glm-5.3" }, { stateDir, slug }), false, "the Lead lane's family is not the Supervisor lane's");
  assert.equal(isSupervisorCandidate({ provider: "factory-lead" }, { stateDir, slug }), false);
  assert.equal(isSupervisorCandidate({ provider: "factory-peer" }, { stateDir, slug }), false);
  assert.equal(isSupervisorCandidate({ provider: "claude/opus-4-8", labels: { seat: "lead" } }, { stateDir, slug }), false);
  assert.equal(isSupervisorCandidate({ provider: "claude/opus-4-8", labels: { task: "T-01" } }, { stateDir, slug }), false);

  // Catalog-normalized Antigravity lane: legacy antigravity/gemini-4-argon-high matches gemini-4-argon when catalog advertises thinkingOptions.
  const agyStateDir = join(dir, "agy-state");
  mkdirSync(agyStateDir, { recursive: true });
  writeFileSync(
    join(agyStateDir, "lanes.json"),
    `${JSON.stringify({ supervisor: "antigravity/gemini-4-argon-high", lead: "pi/zai/glm-5.3", worker: "pi/zai/glm-5.3" }, null, 2)}\n`,
  );
  const agyProviders = [
    {
      provider: "antigravity",
      models: [{ id: "gemini-4-argon", thinkingOptions: [{ id: "low" }, { id: "high" }] }],
    },
  ];
  assert.equal(
    isSupervisorCandidate({ provider: "antigravity", model: "gemini-4-argon" }, { stateDir: agyStateDir, slug, providers: agyProviders }),
    true,
  );
  assert.equal(
    isSupervisorCandidate({ provider: "antigravity/gemini-4-argon" }, { stateDir: agyStateDir, slug, providers: agyProviders }),
    true,
  );
  assert.equal(
    isSupervisorCandidate({ provider: "antigravity", model: "gemini-2.5-pro" }, { stateDir: agyStateDir, slug, providers: agyProviders }),
    false,
  );
  assert.equal(
    isSupervisorCandidate({ provider: "antigravity", model: "gemini-4-argon" }, { stateDir: agyStateDir, slug }),
    false,
    "without catalog providers, legacy suffixed lane keeps its literal model",
  );
});

test("Lead contracts enforce Scout-First Context Discipline (<= 3 boundary reads), Missing-Capability Fail-Fast Guard, and keep MCP + 1-line CLI fallback pointer", () => {
  const project = { root: "/workspace/repo", slug: "repo" };
  const input = {
    seat: "lead" as const,
    home: "/trial",
    stateDir: "/trial/state",
    nodePath: process.execPath,
    path: "/usr/bin",
    lane: "pi/zcode/glm-5.3",
    project,
  };
  const contract = renderRoleContract("lead", { project });
  assert.doesNotMatch(contract, /read and inspect the repository, decompose/, "Lead is no longer told to read the whole repository into its own context");
  assert.match(contract, /Missing-Capability Fail-Fast Guard:/);
  assert.match(contract, /NEVER read `~\/\.paseo\/plugins\/\*\*`/);
  assert.match(contract, /paseo-factory_lead_read_ledger/);
  assert.match(contract, /If paseo_factory MCP is absent, use the factory CLI fallback via factory --help\./);

  for (const bootstrap of [renderSeatBootstrapPrompt(input), renderSeatBootstrap(input)]) {
    assert.match(bootstrap, /contract --task <id>/);
    assert.match(bootstrap, /run <task>/);
  }

  for (const surface of [contract, renderSeatContract("lead", project), ROLE_PROMPTS.lead, renderSeatBootstrapPrompt(input), renderSeatBootstrap(input)]) {
    assert.match(surface, /Scout-First Context Discipline & Assignment Vocabulary:/);
    assert.match(surface, /<= 3 boundary files/);
    assert.match(surface, /disposition: "scout"/);
    assert.match(surface, /disposition: "architect"/);
    assert.match(surface, /lead_read_ledger/);
  }
});


test("Peer launch and reopen isolate Task Pi homes and Contract skills with matching OpenCode permissions", (t) => {
  const dir = makeTempDir("role-project-skills-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "owner");
  const root = makeGitRepo(dir);
  const project = resolveProject(root);
  assert.ok(project.ok);
  const dataDir = join(stateDir, "projects", project.slug);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "project-settings.json"), JSON.stringify({ schemaVersion: 1, revision: 1, skillPacks: [] }));
  writeFileSync(join(dataDir, "ledger.jsonl"), JSON.stringify({ event: "contract_set", seq: 1, ts: new Date().toISOString(), task: "slice", workspace: root, gate: "true", skills: ["owner-special"] }) + "\n");
  const correlation = new CorrelationRegistry(stateDir).issue({ role: "agent", projectSlug: project.slug, projectRoot: root, task: "slice" });
  const env = factoryEnvFor("agent", { stateDir, project, task: "slice", userHome, correlationId: correlation.correlationId });
  const expectedHome = join(dataDir, "pi-agent", "agent", "tasks", "slice");
  assert.equal(env.PI_CODING_AGENT_DIR, expectedHome);
  const settings = JSON.parse(readFileSync(join(expectedHome, "settings.json"), "utf8"));
  assert.ok(settings.skills.includes("+~/.agents/skills/owner-special"));
  const config = applyProviderExecutionFence({ provider: "opencode/model", cwd: root }, {
    role: "agent", stateDir, projectSlug: project.slug, task: "slice", correlationId: "cor-test", userHome,
  }) as any;
  assert.equal(config.providerOptions.permission.skill["*"], "deny");
  assert.equal(config.providerOptions.permission.skill["owner-special"], "allow");
  assert.equal(config.providerOptions.permission.skill.tdd, "allow");
  assert.match(config.systemPrompt, /Project Peer skills allowed:/);
  assert.match(config.systemPrompt, /owner-special/);
  const originalSettings = readFileSync(join(expectedHome, "settings.json"), "utf8");
  const second = { event: "contract_set", seq: 2, ts: new Date().toISOString(), task: "other", workspace: root, gate: "true", skills: ["other-only"] };
  appendFileSync(join(dataDir, "ledger.jsonl"), JSON.stringify(second) + "\n");
  const otherCorrelation = new CorrelationRegistry(stateDir).issue({ role: "agent", projectSlug: project.slug, projectRoot: root, task: "other" });
  const otherEnv = factoryEnvFor("agent", { stateDir, project, task: "other", userHome, correlationId: otherCorrelation.correlationId });
  assert.notEqual(otherEnv.PI_CODING_AGENT_DIR, expectedHome);
  const otherSettings = JSON.parse(readFileSync(join(otherEnv.PI_CODING_AGENT_DIR, "settings.json"), "utf8"));
  assert.ok(otherSettings.skills.includes("+~/.agents/skills/other-only"));
  assert.ok(!otherSettings.skills.includes("+~/.agents/skills/owner-special"));
  const otherReopened = injectSessionEnv({ agentId: "peer-2", cwd: root, env: { ...otherEnv }, provider: "pi" }, stateDir, userHome);
  assert.equal(otherReopened?.env?.PI_CODING_AGENT_DIR, otherEnv.PI_CODING_AGENT_DIR);
  assert.equal(readFileSync(join(expectedHome, "settings.json"), "utf8"), originalSettings);
  const reopened = injectSessionEnv({ agentId: "peer-1", cwd: root, env: { ...env }, provider: "pi" }, stateDir, userHome);
  assert.equal(reopened?.env?.PI_CODING_AGENT_DIR, expectedHome);
});

test("Lead and Supervisor role laws teach three-mode Release ownership, semver rules, and panel-only publish boundaries", () => {
  const leadLaws = LEAD_WAVE_LAWS.join("\n");
  const leadContract = renderRoleContract("lead");
  for (const surface of [leadLaws, leadContract]) {
    assert.match(surface, /lead_release/);
    assert.match(surface, /\boff\b/);
    assert.match(surface, /\bon-request\b/);
    assert.match(surface, /\bauto\b/);
    assert.match(surface, /engineer.*wave|prep.*engineer/i);
    assert.match(surface, /## \[Unreleased\]/);
    assert.match(surface, /never auto-bump major/i);
    assert.match(surface, /0\.x\s*(?:->|→|to)\s*1\.0/);
  }

  const supContract = renderRoleContract("supervisor");
  for (const surface of [SUPERVISOR_OUTCOME_BOUNDARY, supContract]) {
    assert.match(surface, /supervisor_dispatch_lead/);
    assert.match(surface, /release/i);
    assert.match(surface, /GitHub & Release/);
    assert.match(surface, /never.*(?:run `lead_release`|release or publish|tag or push)/i);
  }
  assert.doesNotMatch(supContract, /lead_release\(/);
});

test("Lead and Supervisor role contracts gate Store release laws and commands by capability while keeping shared Pi APPEND_SYSTEM.md Project-agnostic (ADR 0071)", (t) => {
  const dir = makeTempDir("roles-store-gated-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");

  const nonMobileRoot = makeGitRepo(join(dir, "web"));
  const nonMobileProj = resolveProject(nonMobileRoot);
  assert.ok(nonMobileProj.ok);

  const mobileRoot = makeGitRepo(join(dir, "mobile"));
  mkdirSync(join(mobileRoot, "ios"), { recursive: true });
  writeFileSync(join(mobileRoot, "ios", "Podfile"), "platform :ios, '15.0'\n");
  const mobileProj = resolveProject(mobileRoot);
  assert.ok(mobileProj.ok);

  const supInputBase = {
    seat: "supervisor" as const,
    home: "/trial",
    stateDir,
    nodePath: process.execPath,
    path: "/usr/bin",
    lane: "codex",
    project: { root: nonMobileRoot, slug: nonMobileProj.slug },
  };
  const leadInputBase = { ...supInputBase, seat: "lead" as const };

  // 1. Extracted constants carry the Store Release laws & single-sentence off-hint
  assert.match(SUPERVISOR_STORE_RELEASE_BOUNDARY, /Console handoff guide/);
  assert.match(SUPERVISOR_STORE_RELEASE_BOUNDARY, /Review preflight/);
  assert.match(SUPERVISOR_STORE_RELEASE_BOUNDARY, /supervisor_record_store_note/);
  assert.ok(!LEAD_STORE_RELEASE_LAW.includes("\n"), "LEAD_STORE_RELEASE_LAW must stay single-line");
  assert.ok(LEAD_STORE_RELEASE_LAW.startsWith("Store Release Discipline:"));
  assert.match(LEAD_STORE_RELEASE_LAW, /lead_store_release/);
  assert.match(LEAD_STORE_RELEASE_LAW, /lead_record_store_note/);
  assert.match(LEAD_STORE_RELEASE_LAW, /Review preflight/);
  assert.match(LEAD_STORE_RELEASE_LAW, /reviewer/);
  assert.match(LEAD_STORE_RELEASE_LAW, /file:line/);
  assert.match(LEAD_STORE_RELEASE_LAW, /E2E/i);
  assert.match(LEAD_STORE_RELEASE_LAW, /\.store-release\/manifest\.json/);
  assert.match(LEAD_STORE_RELEASE_LAW, /3\.1\.1/);
  assert.match(LEAD_STORE_RELEASE_LAW, /5\.1\.1\(v\)/);
  assert.match(LEAD_STORE_RELEASE_LAW, /antiRejectionWarnings/);
  assert.match(LEAD_STORE_RELEASE_LAW, /never overwrite live-on-store\/unmodified Candidate #1/i);
  assert.match(LEAD_STORE_RELEASE_LAW, /@frontend-design/);
  assert.match(LEAD_STORE_RELEASE_LAW, /\.store-release\/studio\/templates\//);
  assert.match(LEAD_STORE_RELEASE_LAW, /studio-preview/);
  assert.match(LEAD_STORE_RELEASE_LAW, /Swiss lettermark/);
  assert.match(LEAD_STORE_RELEASE_LAW, /solid\/subtle tonal/);
  assert.match(LEAD_STORE_RELEASE_LAW, /zero clipart\/nested-slop/);
  assert.match(LEAD_STORE_RELEASE_LAW, /zero-clip aspect-locked framing/);

  assert.match(SUPERVISOR_STORE_RELEASE_OFF_HINT, /Store Release/);
  assert.match(SUPERVISOR_STORE_RELEASE_OFF_HINT, /Private vault/);
  assert.doesNotMatch(SUPERVISOR_STORE_RELEASE_OFF_HINT, /\bHole\b|Console handoff guide|CONSOLE_GUIDE\.md|Store notebook|storeRelease|supervisor_record_store_note/);

  // 2. Shared Pi APPEND_SYSTEM.md, base wave laws, and omitted-capability renders are 100% free of Store Release rules & tools
  for (const surface of [
    SUPERVISOR_OUTCOME_BOUNDARY,
    LEAD_WAVE_LAWS.join("\n"),
    ROLE_PROMPTS.supervisor,
    ROLE_PROMPTS.lead,
    renderRoleContract("supervisor"),
    renderRoleContract("lead"),
    renderSeatBootstrapPrompt(supInputBase),
    renderSeatBootstrapPrompt(leadInputBase),
    renderSeatContract("supervisor", { root: nonMobileRoot, slug: nonMobileProj.slug }, { stateDir }),
    renderSeatContract("lead", { root: nonMobileRoot, slug: nonMobileProj.slug }, { stateDir }),
  ]) {
    assert.doesNotMatch(surface, /Store Release|Store release|Store notebook|Console handoff guide|CONSOLE_GUIDE\.md|Review preflight|antiRejectionWarnings|storeRelease|supervisor_record_store_note|lead_store_release|lead_record_store_note|\bHole\b|store-assets-approval|\.store-release\/brand\/candidates|unwiredTargets|\.store-release\/day0-kit\/listing-copy\.json|live-on-store|Swiss lettermark|orbital dots|zero-clip aspect-locked/);
  }

  // 3. Mobile Project with mode="off": Lead stays clean; Supervisor receives strictly the 1-sentence off-hint
  const mobileLeadOff = renderSeatContract("lead", { root: mobileRoot, slug: mobileProj.slug }, { stateDir });
  assert.doesNotMatch(mobileLeadOff, /Store Release|Store release|Store notebook|Console handoff guide|Review preflight|antiRejectionWarnings|lead_store_release|lead_record_store_note|\bHole\b|store-assets-approval|\.store-release\/brand\/candidates|unwiredTargets|\.store-release\/day0-kit\/listing-copy\.json|live-on-store|Swiss lettermark|orbital dots|zero-clip aspect-locked/);

  const mobileSupOff = renderSeatContract("supervisor", { root: mobileRoot, slug: mobileProj.slug }, { stateDir });
  assert.ok(mobileSupOff.includes(SUPERVISOR_STORE_RELEASE_OFF_HINT), "mobile off Supervisor gets the 1-sentence off-hint");
  assert.doesNotMatch(mobileSupOff, /\bHole\b|Console handoff guide|CONSOLE_GUIDE\.md|Store notebook|storeRelease|supervisor_record_store_note/);

  // 4. Mobile Project with mode="on-request" or "auto-staging": full Store Release laws & commands across contracts & live/create hooks
  for (const mode of ["on-request", "auto-staging"] as const) {
    setProjectStoreReleaseSettings(stateDir, mobileProj.slug, { mode });
    const fullGate = { leadEnabled: true, supervisorTier: "full" as const };

    for (const surface of [
      renderRoleContract("supervisor", { storeRelease: fullGate }),
      renderSeatContract("supervisor", { root: mobileRoot, slug: mobileProj.slug }, { stateDir }),
      renderSeatBootstrapPrompt({ ...supInputBase, project: { root: mobileRoot, slug: mobileProj.slug }, storeRelease: fullGate }),
    ]) {
      assert.match(surface, /Store Release/);
      assert.match(surface, /storeRelease/);
      assert.match(surface, /target.*"staging"/);
      assert.match(surface, /"production"/);
      assert.match(surface, /resumeRunId/);
      assert.match(surface, /resolution/);
      assert.match(surface, /Hole/);
      assert.match(surface, /supervisor_record_store_note/);
      assert.match(surface, /Store notebook/);
      assert.match(surface, /Console handoff guide/);
      assert.match(surface, /Review preflight/);
      assert.match(surface, /verbatim/);
      assert.match(surface, /anti-rejection warnings/);
      assert.match(surface, /CONSOLE_GUIDE\.md/);
      assert.match(surface, /confirm in chat/i);
      assert.doesNotMatch(surface, /lead_release\(/);
      assert.doesNotMatch(surface, /lead_store_release\(/);
      assert.doesNotMatch(surface, /lead_record_store_note/);
    }
    assert.match(renderRoleContract("supervisor", { storeRelease: fullGate }), /paseo-factory_supervisor_record_store_note/);

    for (const surface of [
      renderRoleContract("lead", { storeRelease: fullGate }),
      renderSeatContract("lead", { root: mobileRoot, slug: mobileProj.slug }, { stateDir }),
      renderSeatBootstrapPrompt({ ...leadInputBase, project: { root: mobileRoot, slug: mobileProj.slug }, storeRelease: fullGate }),
    ]) {
      assert.match(surface, /Store notebook/);
      assert.match(surface, /lessons\.md/);
      assert.match(surface, /lead_store_release/);
      assert.match(surface, /probe/);
      assert.match(surface, /mobile-store-release/);
      assert.match(surface, /auto-staging/);
      assert.match(surface, /app-repo/);
      assert.match(surface, /(?:<=|at most|max)\s*2/i);
      assert.match(surface, /tool-bug/);
      assert.match(surface, /account-policy/);
      assert.match(surface, /Upstream issue/);
      assert.match(surface, /lead_record_store_note/);
      assert.match(surface, /never.*hack around/i);
      assert.match(surface, /Console handoff guide/);
      assert.match(surface, /Review preflight/);
      assert.match(surface, /reviewer/);
      assert.match(surface, /file:line/);
      assert.match(surface, /E2E/i);
      assert.match(surface, /\.store-release\/manifest\.json/);
      assert.match(surface, /3\.1\.1/);
      assert.match(surface, /5\.1\.1\(v\)/);
      assert.match(surface, /antiRejectionWarnings/);
      assert.match(surface, /verbatim/);
      assert.match(surface, /anti-rejection warnings/);
      assert.match(surface, /CONSOLE_GUIDE\.md/);
      assert.match(surface, /confirm in chat/i);
      assert.match(surface, /4-6/);
      assert.match(surface, /\.store-release\/brand\/candidates\//);
      assert.match(surface, /66% Adaptive/);
      assert.match(surface, /\.store-release\/day0-kit\/listing-copy\.json/);
      assert.match(surface, /store-assets-approval/);
      assert.match(surface, /\.store-release\/asset-studio\.json/);
      assert.match(surface, /\.store-release\/brand\/export\//);
      assert.match(surface, /unwiredTargets/);
      assert.match(surface, /never overwrite live-on-store\/unmodified Candidate #1/i);
      assert.match(surface, /@frontend-design/);
      assert.match(surface, /\.store-release\/studio\/templates\//);
      assert.match(surface, /studio-preview/);
      assert.match(surface, /Swiss lettermark/);
      assert.match(surface, /solid\/subtle tonal/);
      assert.match(surface, /zero clipart\/nested-slop/);
      assert.match(surface, /zero-clip aspect-locked framing/);
    }
    const mobileLeadBytes = Buffer.byteLength(
      renderSeatContract("lead", { root: mobileRoot, slug: mobileProj.slug }, { stateDir }),
      "utf8",
    );
    assert.ok(mobileLeadBytes <= 12288, `mobile active Lead contract ${mobileLeadBytes} B exceeds 12288 B`);
    assert.match(renderRoleContract("lead", { storeRelease: fullGate }), /paseo-factory_lead_store_release/);
    assert.match(renderRoleContract("lead", { storeRelease: fullGate }), /paseo-factory_lead_record_store_note/);
  }

  // 5. Session open (renderLiveRoleContract via injectSessionEnv >=0.17.1) and legacy create (injectRoleOnCreate <0.17.1)
  // 5a. Non-mobile Project: zero Store Release across both open and create
  setProjectStoreReleaseSettings(stateDir, nonMobileProj.slug, { mode: "on-request" });
  const webLegacyLead = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "codex/gpt-5.4", cwd: nonMobileRoot, title: "Lead — web" } },
    stateDir,
    userHome,
    { liveRoleContract: false },
  );
  assert.doesNotMatch(webLegacyLead?.config.systemPrompt ?? "", /lead_store_release|Store Release|Store notebook/);

  const webLiveSup = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "codex/gpt-5.4", cwd: nonMobileRoot, title: "Supervisor — web" } },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  const webLiveSupOpen = injectSessionEnv(
    { agentId: "web-sup-live", cwd: nonMobileRoot, provider: "codex/gpt-5.4", reason: "create", purpose: "interactive", env: { ...(webLiveSup?.env ?? {}) } },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.doesNotMatch(webLiveSupOpen?.appendSystemPrompt?.[0] ?? "", /Store Release|storeRelease|supervisor_record_store_note|\bHole\b/);

  // 5b. Mobile Project mode="off": Lead clean, Supervisor off-hint only
  setProjectStoreReleaseSettings(stateDir, mobileProj.slug, { mode: "off" });
  const mobileLiveLead = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "codex/gpt-5.4", cwd: mobileRoot, title: "Lead — mobile" } },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  const mobileLeadOffOpen = injectSessionEnv(
    { agentId: "mob-lead-off", cwd: mobileRoot, provider: "codex/gpt-5.4", reason: "create", purpose: "interactive", env: { ...(mobileLiveLead?.env ?? {}) } },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.doesNotMatch(mobileLeadOffOpen?.appendSystemPrompt?.[0] ?? "", /lead_store_release|Store Release|Store notebook|Review preflight|antiRejectionWarnings/);

  const mobileLiveSup = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "codex/gpt-5.4", cwd: mobileRoot, title: "Supervisor — mobile" } },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  const mobileSupOffOpen = injectSessionEnv(
    { agentId: "mob-sup-off", cwd: mobileRoot, provider: "codex/gpt-5.4", reason: "create", purpose: "interactive", env: { ...(mobileLiveSup?.env ?? {}) } },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.ok((mobileSupOffOpen?.appendSystemPrompt?.[0] ?? "").includes(SUPERVISOR_STORE_RELEASE_OFF_HINT));
  assert.doesNotMatch(mobileSupOffOpen?.appendSystemPrompt?.[0] ?? "", /\bHole\b|Console handoff guide|storeRelease|supervisor_record_store_note/);

  // 5c. Mobile Project mode="on-request": live open & legacy create expose full Store Release contracts
  setProjectStoreReleaseSettings(stateDir, mobileProj.slug, { mode: "on-request" });
  const mobileLeadOnOpen = injectSessionEnv(
    { agentId: "mob-lead-on", cwd: mobileRoot, provider: "codex/gpt-5.4", reason: "resume", purpose: "interactive", env: { ...(mobileLiveLead?.env ?? {}) } },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.match(mobileLeadOnOpen?.appendSystemPrompt?.[0] ?? "", /paseo-factory_lead_store_release/);
  assert.match(mobileLeadOnOpen?.appendSystemPrompt?.[0] ?? "", /paseo-factory_lead_record_store_note/);

  const mobileSupOnOpen = injectSessionEnv(
    { agentId: "mob-sup-on", cwd: mobileRoot, provider: "codex/gpt-5.4", reason: "resume", purpose: "interactive", env: { ...(mobileLiveSup?.env ?? {}) } },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.match(mobileSupOnOpen?.appendSystemPrompt?.[0] ?? "", /paseo-factory_supervisor_record_store_note/);
  assert.match(mobileSupOnOpen?.appendSystemPrompt?.[0] ?? "", /storeRelease\?:/);

  const mobileLegacyLeadCreate = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "antigravity/gemini-2.5-pro", cwd: mobileRoot, title: "Lead — mobile legacy" } },
    stateDir,
    userHome,
    { liveRoleContract: false },
  );
  assert.match(mobileLegacyLeadCreate?.config.systemPrompt ?? "", /paseo-factory_lead_store_release/);
});

test("provisionAgyPlugin writes global mcp_config.json only when perSessionMcp is false and removes stale mcp_config.json when perSessionMcp is true (ADR 0067)", async (t) => {
  const { provisionAgyPlugin } = await import("../src/agy-home.ts");
  const dir = makeTempDir("agy-provision-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");

  // Legacy (<0.17.1): default writes plugin.json, hooks.json, hook-launcher.cjs, and mcp_config.json
  const pluginDir = provisionAgyPlugin({ stateDir, userHome });
  assert.equal(existsSync(join(pluginDir, "plugin.json")), true);
  assert.equal(existsSync(join(pluginDir, "hooks.json")), true);
  assert.equal(existsSync(join(pluginDir, "hook-launcher.cjs")), true);
  assert.equal(existsSync(join(pluginDir, "mcp_config.json")), true);
  const hooksBefore = readFileSync(join(pluginDir, "hooks.json"), "utf8");

  // >=0.17.1 (perSessionMcp: true): removes stale mcp_config.json while preserving plugin.json and hooks.json
  provisionAgyPlugin({ stateDir, userHome, perSessionMcp: true });
  assert.equal(existsSync(join(pluginDir, "plugin.json")), true);
  assert.equal(existsSync(join(pluginDir, "hooks.json")), true);
  assert.equal(existsSync(join(pluginDir, "hook-launcher.cjs")), true);
  assert.equal(existsSync(join(pluginDir, "mcp_config.json")), false, "stale global mcp_config.json must be removed under perSessionMcp");
  assert.equal(readFileSync(join(pluginDir, "hooks.json"), "utf8"), hooksBefore);

  // Calling again when mcp_config.json is already absent stays idempotent
  provisionAgyPlugin({ stateDir, userHome, perSessionMcp: true });
  assert.equal(existsSync(join(pluginDir, "mcp_config.json")), false);
});

test("applyProviderExecutionFence attaches per-session paseo_factory and Peer-only Helper MCPs on antigravity when perSessionAgyMcp is true, while keeping modeId unset and cleaning mcp_config.json (ADR 0067)", (t) => {
  const dir = makeTempDir("roles-agy-fence-v0171-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(join(userHome, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { exa: { command: process.execPath, args: ["--version"] } } }));

  const agyPluginDir = join(userHome, ".gemini", "config", "plugins", "paseo-factory");
  mkdirSync(agyPluginDir, { recursive: true });
  writeFileSync(join(agyPluginDir, "mcp_config.json"), JSON.stringify({ stale: true }));

  for (const role of ["supervisor", "lead", "agent"] as const) {
    const fenced = applyProviderExecutionFence(
      {
        provider: "antigravity/gemini-2.5-pro",
        cwd: repoDir,
        modeId: "default",
        mcpServers: { stray: { command: "unused" } },
      },
      {
        stateDir,
        userHome,
        role,
        projectSlug: "repo-123",
        ...(role === "agent" ? { task: "T-01" } : {}),
        correlationId: `cor_${role}`,
        perSessionAgyMcp: true,
      },
    );

    assert.equal("modeId" in fenced, false, `${role}: antigravity keeps modeId unset (full-access)`);
    const servers = fenced.mcpServers as Record<string, { type?: string; command?: string; args?: string[]; env?: Record<string, string> }> | undefined;
    assert.ok(servers !== undefined, `${role}: per-session mcpServers attached`);
    assert.equal(servers.stray, undefined, `${role}: stray MCPs stripped`);

    const bridge = servers.paseo_factory;
    assert.ok(bridge !== undefined, `${role}: paseo_factory attached`);
    assert.equal(bridge.type, "stdio");
    assert.equal(bridge.command, process.execPath);
    assert.equal(bridge.env?.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(bridge.env?.PASEO_FACTORY_CORRELATION, `cor_${role}`);
    assert.equal(bridge.env?.PASEO_FACTORY_SEAT, role);
    assert.ok(bridge.args?.includes("--correlation") && bridge.args?.includes(`cor_${role}`));
    assert.ok(bridge.args?.includes("--role") && bridge.args?.includes(role));
    assert.ok(bridge.args?.includes("--project") && bridge.args?.includes("repo-123"));
    assert.ok(bridge.args?.includes("--workspace") && bridge.args?.includes(repoDir));
    if (role === "agent") {
      assert.ok(bridge.args?.includes("--task") && bridge.args?.includes("T-01"));
      assert.ok(servers.paseo_helper_codemode !== undefined, "Peer receives paseo_helper_codemode wrapping enabled Helper MCPs on antigravity");
      assert.equal(servers.exa, undefined, "raw wrapped exa is retired from Peer mcpServers");
    } else {
      assert.equal(bridge.args?.includes("--task"), false);
      assert.equal(servers.paseo_helper_codemode, undefined, `${role} never receives Helper Code Mode gateway`);
      assert.equal(servers.exa, undefined, `${role} never receives Helper MCPs`);
    }
  }

  assert.equal(existsSync(join(agyPluginDir, "plugin.json")), true);
  assert.equal(existsSync(join(agyPluginDir, "hooks.json")), true);
  assert.equal(existsSync(join(agyPluginDir, "mcp_config.json")), false, "stale global mcp_config.json removed");

  // Default (perSessionAgyMcp omitted) stays fail-closed to <0.17.1 global mcp_config.json
  const legacyFenced = applyProviderExecutionFence(
    { provider: "antigravity/gemini-2.5-pro", cwd: repoDir, mcpServers: { stray: { command: "unused" } } },
    { stateDir, userHome, role: "agent", projectSlug: "repo-123", task: "T-01", correlationId: "cor_legacy" },
  );
  assert.equal("mcpServers" in legacyFenced, false);
  assert.equal(existsSync(join(agyPluginDir, "mcp_config.json")), true);
});

test("injectRoleOnCreate threads perSessionAgyMcp into both seat and Task-worktree Peer fences for antigravity and agy lanes (ADR 0067)", (t) => {
  const dir = makeTempDir("roles-agy-inject-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "lanes.json"),
    `${JSON.stringify({ supervisor: "antigravity/gemini-4-argon", lead: "antigravity/gemini-4-argon", worker: "agy/gemini-4-argon" }, null, 2)}\n`,
  );
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(join(userHome, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { exa: { command: process.execPath, args: ["--version"] } } }));

  const agyPluginDir = join(userHome, ".gemini", "config", "plugins", "paseo-factory");
  mkdirSync(agyPluginDir, { recursive: true });
  writeFileSync(join(agyPluginDir, "mcp_config.json"), JSON.stringify({ stale: true }));

  // Seat path (`factory-supervisor` + `factory-lead` with antigravity lanes)
  for (const role of ["supervisor", "lead"] as const) {
    const res = injectRoleOnCreate<AgentCreateRequest>(
      { config: { provider: `factory-${role}`, cwd: repoDir, title: `Start ${role}` } },
      stateDir,
      userHome,
      { perSessionAgyMcp: true },
    );
    assert.ok(res !== undefined);
    const servers = res.config.mcpServers as Record<string, { args?: string[] }> | undefined;
    assert.ok(servers?.paseo_factory !== undefined, `${role}: paseo_factory attached`);
    assert.equal(servers.paseo_helper_codemode, undefined, `${role}: Helper Code Mode excluded`);
    assert.equal(servers.exa, undefined, `${role}: Helper MCP excluded`);
    assert.equal("modeId" in res.config, false);
  }
  assert.equal(existsSync(join(agyPluginDir, "mcp_config.json")), false, "stale mcp_config.json removed on seat create");

  // Task-worktree Peer path (`factory-peer` with `agy/gemini-4-argon` worker lane)
  const worktreeDir = join(stateDir, "projects", slug, "worktrees", "T-09");
  mkdirSync(worktreeDir, { recursive: true });
  const peerRes = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-peer", cwd: worktreeDir, title: "T-09" } },
    stateDir,
    userHome,
    { perSessionAgyMcp: true },
  );
  assert.ok(peerRes !== undefined);
  const peerServers = peerRes.config.mcpServers as Record<string, { args?: string[] }> | undefined;
  assert.ok(peerServers?.paseo_factory !== undefined, "Peer receives per-session paseo_factory");
  assert.ok(peerServers.paseo_factory.args?.includes("--task") && peerServers.paseo_factory.args?.includes("T-09"));
  assert.ok(peerServers.paseo_helper_codemode !== undefined, "Peer receives paseo_helper_codemode on agy worker lane");
  assert.equal(peerServers.exa, undefined);
  assert.equal(existsSync(join(agyPluginDir, "mcp_config.json")), false);

  // Explicit false fails closed to <0.17.1 global mcp_config.json
  const legacyRes = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "antigravity/gemini-2.5-pro", cwd: repoDir, title: "Supervisor — repo" } },
    stateDir,
    userHome,
    { perSessionAgyMcp: false },
  );
  assert.ok(legacyRes !== undefined);
  assert.equal("mcpServers" in legacyRes.config, false);
  assert.equal(existsSync(join(agyPluginDir, "mcp_config.json")), true);
});

test("injectRoleOnCreate with liveRoleContract stamps PASEO_FACTORY_CONTRACT_MODE=live and omits baked contract and Peer skill scope from config.systemPrompt across non-Pi harnesses while preserving caller prompt and OpenCode skill permissions (ADR 0067)", (t) => {
  const dir = makeTempDir("roles-live-create-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  const nonPiHarnesses = [
    "antigravity/gemini-4-argon",
    "claude-code/claude-sonnet-4-6",
    "codex/gpt-5.4",
    "opencode/glm-5.1",
    "copilot/gpt-4.1",
    "omp/claude-3.7-sonnet",
  ] as const;

  for (const [idx, provider] of nonPiHarnesses.entries()) {
    // Supervisor seat with caller systemPrompt
    const sup = injectRoleOnCreate<AgentCreateRequest>(
      {
        config: {
          provider,
          cwd: repoDir,
          title: "Supervisor — repo",
          systemPrompt: "caller baseline prompt",
        },
      },
      stateDir,
      userHome,
      { perSessionAgyMcp: true, liveRoleContract: true },
    );
    assert.ok(sup !== undefined, `Supervisor created on ${provider}`);
    assert.equal(sup.env?.PASEO_FACTORY_CONTRACT_MODE, "live", `${provider}: Supervisor stamped live`);
    assert.equal(sup.config.systemPrompt, "caller baseline prompt", `${provider}: caller prompt preserved without baked contract`);

    // Lead seat with omitted systemPrompt
    const lead = injectRoleOnCreate<AgentCreateRequest>(
      { config: { provider, cwd: repoDir, title: "Lead — repo" } },
      stateDir,
      userHome,
      { perSessionAgyMcp: true, liveRoleContract: true },
    );
    assert.ok(lead !== undefined, `Lead created on ${provider}`);
    assert.equal(lead.env?.PASEO_FACTORY_CONTRACT_MODE, "live", `${provider}: Lead stamped live`);
    assert.equal(lead.config.systemPrompt, undefined, `${provider}: Lead omits baked contract`);

    // Task-worktree Peer with caller systemPrompt
    const task = `T-LIVE-${idx}`;
    const worktreeDir = join(stateDir, "projects", slug, "worktrees", task);
    mkdirSync(worktreeDir, { recursive: true });
    const peer = injectRoleOnCreate<AgentCreateRequest>(
      { config: { provider, cwd: worktreeDir, title: task, systemPrompt: "peer caller rules" } },
      stateDir,
      userHome,
      { perSessionAgyMcp: true, liveRoleContract: true },
    );
    assert.ok(peer !== undefined, `Peer created on ${provider}`);
    assert.equal(peer.env?.PASEO_FACTORY_CONTRACT_MODE, "live", `${provider}: Peer stamped live`);
    assert.equal(peer.config.systemPrompt, "peer caller rules", `${provider}: Peer omits baked contract and renderPeerSkillScope`);
    if (provider.startsWith("opencode/")) {
      const skillPerm = (peer.config.providerOptions as { permission?: { skill?: Record<string, string> } })?.permission?.skill;
      assert.equal(skillPerm?.["*"], "deny", "OpenCode Peer preserves providerOptions.permission.skill deny default");
      assert.equal(skillPerm?.tdd, "allow", "OpenCode Peer preserves allowed skill permissions");
    }
  }

  // Pi keeps legacy behavior and never stamps live contract mode (even when liveRoleContract: true)
  const piSup = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "pi/zai/glm-5.3", cwd: repoDir, title: "Supervisor — repo" } },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  );
  assert.ok(piSup !== undefined);
  assert.equal(piSup.env?.PASEO_FACTORY_CONTRACT_MODE, undefined, "Pi never receives live contract mode");
  assert.match(piSup.config.systemPrompt ?? "", /paseo-factory role skills:/);

  // factory-supervisor under a pi worker/supervisor lane also keeps legacy behavior
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "lanes.json"), JSON.stringify({ supervisor: "pi/zcode/glm-5.3" }));
  const piRoleProvider = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "factory-supervisor", cwd: repoDir, title: "Start" } },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  );
  assert.ok(piRoleProvider !== undefined);
  assert.equal(piRoleProvider.env?.PASEO_FACTORY_CONTRACT_MODE, undefined);

  // <0.17.1 fail-closed (liveRoleContract omitted/false) continues baking config.systemPrompt
  const legacyPeerDir = join(stateDir, "projects", slug, "worktrees", "T-LEG");
  mkdirSync(legacyPeerDir, { recursive: true });
  const legacyPeer = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "codex/gpt-5.4", cwd: legacyPeerDir, title: "T-LEG" } },
    stateDir,
    userHome,
    { perSessionAgyMcp: false, liveRoleContract: false },
  );
  assert.ok(legacyPeer !== undefined);
  assert.equal(legacyPeer.env?.PASEO_FACTORY_CONTRACT_MODE, undefined);
  assert.match(legacyPeer.config.systemPrompt ?? "", /paseo-factory role skills:/);
  assert.match(legacyPeer.config.systemPrompt ?? "", /Project Peer skills allowed:/);
});

test("injectRoleOnCreate stays idempotent on repeated live-mode invocations without issuing duplicate Correlation tokens (ADR 0067)", (t) => {
  const dir = makeTempDir("roles-live-idempotent-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  // Supervisor with caller prompt (no FOOTER_MARK)
  const supFirst = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "codex/gpt-5.4", cwd: repoDir, title: "Supervisor — repo", systemPrompt: "caller rules" } },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  );
  assert.ok(supFirst !== undefined);
  assert.equal(
    injectRoleOnCreate(supFirst, stateDir, userHome, { perSessionAgyMcp: true, liveRoleContract: true }),
    undefined,
    "repeated live-mode Supervisor create is idempotent",
  );

  // Task-worktree Peer with no systemPrompt
  const worktreeDir = join(stateDir, "projects", slug, "worktrees", "T-IDEM");
  mkdirSync(worktreeDir, { recursive: true });
  const peerFirst = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "antigravity/gemini-4-argon", cwd: worktreeDir, title: "T-IDEM" } },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  );
  assert.ok(peerFirst !== undefined);
  assert.equal(
    injectRoleOnCreate(peerFirst, stateDir, userHome, { perSessionAgyMcp: true, liveRoleContract: true }),
    undefined,
    "repeated live-mode Peer create is idempotent",
  );

  assert.equal(new CorrelationRegistry(stateDir).list().length, 2, "no duplicate Correlation tokens issued");
});

test("injectSessionEnv delivers fresh live role contracts and Peer skill scope via appendSystemPrompt on interactive opens while blocking history, legacy, pi, and <0.17.1 opens (ADR 0067)", (t) => {
  const dir = makeTempDir("roles-live-open-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({ mcpServers: { exa: { command: process.execPath, args: ["--version"] } } }),
  );
  mkdirSync(join(stateDir, "projects", slug), { recursive: true });
  writeFileSync(
    join(stateDir, "projects", slug, "ledger.jsonl"),
    JSON.stringify({
      event: "contract_set",
      seq: 1,
      ts: new Date().toISOString(),
      task: "T-OPEN",
      workspace: repoDir,
      gate: "true",
      skills: ["initial-skill"],
    }) + "\n",
  );

  // 1. Supervisor live create -> interactive open with pre-existing appendSystemPrompt from another plugin
  const supCreate = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "codex/gpt-5.4", cwd: repoDir, title: "Supervisor — repo" } },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  );
  assert.ok(supCreate !== undefined);

  const supOpen = injectSessionEnv(
    {
      agentId: "sup-live-1",
      cwd: repoDir,
      provider: "codex/gpt-5.4",
      reason: "create",
      purpose: "interactive",
      appendSystemPrompt: ["[other-plugin] keep me"],
      env: { ...(supCreate.env ?? {}) },
    },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.ok(supOpen !== undefined);
  assert.equal(supOpen.appendSystemPrompt?.length, 2, "appends live contract without clobbering existing entries");
  assert.equal(supOpen.appendSystemPrompt?.[0], "[other-plugin] keep me");
  assert.match(supOpen.appendSystemPrompt?.[1] ?? "", /Supervisor seat of the paseo-factory/);
  assert.match(supOpen.appendSystemPrompt?.[1] ?? "", new RegExp(slug));
  assert.equal(supOpen.env.PASEO_FACTORY_CONTRACT_MODE, "live");

  // 2. Peer live create -> interactive open + resume with refreshed Helper MCPs & Contract skills
  const worktreeDir = join(stateDir, "projects", slug, "worktrees", "T-OPEN");
  mkdirSync(worktreeDir, { recursive: true });
  const peerCreate = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "antigravity/gemini-4-argon", cwd: worktreeDir, title: "T-OPEN" } },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  );
  assert.ok(peerCreate !== undefined);

  const peerOpen = injectSessionEnv(
    {
      agentId: "peer-live-1",
      cwd: worktreeDir,
      provider: "antigravity/gemini-4-argon",
      reason: "create",
      purpose: "interactive",
      env: { ...(peerCreate.env ?? {}) },
    },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.ok(peerOpen !== undefined);
  assert.equal(peerOpen.appendSystemPrompt?.length, 1);
  assert.match(peerOpen.appendSystemPrompt?.[0] ?? "", /You are an independent engineer \(task T-OPEN, project /);
  assert.match(peerOpen.appendSystemPrompt?.[0] ?? "", /Project Peer skills allowed:.*initial-skill/);
  assert.match(peerOpen.appendSystemPrompt?.[0] ?? "", /exa/);

  // Update Helper MCPs, Contract skills, and disposition, then resume — fresh appendSystemPrompt reflects updates
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({ mcpServers: { exa: { command: process.execPath, args: ["--version"] }, context7: { command: process.execPath, args: ["--version"] }, figma: { command: process.execPath, args: ["--version"] } } }),
  );
  appendFileSync(
    join(stateDir, "projects", slug, "ledger.jsonl"),
    JSON.stringify({
      event: "contract_set",
      seq: 2,
      ts: new Date().toISOString(),
      task: "T-OPEN",
      workspace: repoDir,
      gate: "true",
      skills: ["updated-skill"],
      disposition: "reviewer",
    }) + "\n",
  );
  const peerResumed = injectSessionEnv(
    {
      agentId: "peer-live-1",
      cwd: worktreeDir,
      provider: "antigravity/gemini-4-argon",
      reason: "resume",
      purpose: "interactive",
      env: { ...(peerOpen.env ?? {}) },
    },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.ok(peerResumed !== undefined);
  assert.match(peerResumed.appendSystemPrompt?.[0] ?? "", /context7/);
  assert.doesNotMatch(peerResumed.appendSystemPrompt?.[0] ?? "", /figma/);
  assert.match(peerResumed.appendSystemPrompt?.[0] ?? "", /updated-skill/);
  assert.match(peerResumed.appendSystemPrompt?.[0] ?? "", /You are an independent reviewer \(task T-OPEN, project /);
  assert.match(peerResumed.appendSystemPrompt?.[0] ?? "", /read-only-disposition-fence/);
  assert.doesNotMatch(peerResumed.appendSystemPrompt?.[0] ?? "", /Commit completed work/);

  // 3. Negative gates: history open strips even pre-populated appendSystemPrompt
  const historyOpen = injectSessionEnv(
    {
      agentId: "sup-live-1",
      cwd: repoDir,
      provider: "codex/gpt-5.4",
      reason: "resume",
      purpose: "history",
      appendSystemPrompt: ["[other-plugin] pre-populated"],
      env: { ...(supCreate.env ?? {}) },
    },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.ok(historyOpen !== undefined);
  assert.equal("appendSystemPrompt" in historyOpen, false, "history open never returns appendSystemPrompt even when pre-populated");

  // 4. Negative gate: legacy agent without PASEO_FACTORY_CONTRACT_MODE=live receives no factory appendSystemPrompt (and preserves upstream entries)
  const legacyEnv = { ...supCreate.env };
  delete legacyEnv.PASEO_FACTORY_CONTRACT_MODE;
  const legacyOpen = injectSessionEnv(
    {
      agentId: "sup-legacy-1",
      cwd: repoDir,
      provider: "codex/gpt-5.4",
      reason: "resume",
      purpose: "interactive",
      appendSystemPrompt: ["[other-plugin] keep-legacy"],
      env: legacyEnv,
    },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.ok(legacyOpen !== undefined);
  assert.deepEqual(legacyOpen.appendSystemPrompt, ["[other-plugin] keep-legacy"], "legacy interactive session preserves upstream appendSystemPrompt untouched");

  // 5. Negative gate: Pi never receives factory appendSystemPrompt (and preserves upstream entries)
  const piOpen = injectSessionEnv(
    {
      agentId: "sup-pi-1",
      cwd: repoDir,
      provider: "pi/zai/glm-5.3",
      reason: "create",
      purpose: "interactive",
      appendSystemPrompt: ["[other-plugin] keep-pi"],
      env: { ...(supCreate.env ?? {}), PASEO_FACTORY_CONTRACT_MODE: "live" },
    },
    stateDir,
    userHome,
    { liveRoleContract: true },
  );
  assert.ok(piOpen !== undefined);
  assert.deepEqual(piOpen.appendSystemPrompt, ["[other-plugin] keep-pi"], "Pi interactive session preserves upstream appendSystemPrompt untouched");

  // 6. Negative gate: <0.17.1 host (liveRoleContract false/omitted) strips even pre-populated appendSystemPrompt
  const pre017Open = injectSessionEnv(
    {
      agentId: "sup-live-1",
      cwd: repoDir,
      provider: "codex/gpt-5.4",
      reason: "create",
      purpose: "interactive",
      appendSystemPrompt: ["[other-plugin] strip-pre017"],
      env: { ...(supCreate.env ?? {}) },
    },
    stateDir,
    userHome,
    { liveRoleContract: false },
  );
  assert.ok(pre017Open !== undefined);
  assert.equal("appendSystemPrompt" in pre017Open, false, "<0.17.1 host never returns appendSystemPrompt even when pre-populated");
});

test("ADR 0068 role contracts enforce single writable Peer per Project, serial test defaults, no nested builds in unit tests, 2-tier Gates, and async no-double-gate Claim discipline", () => {
  const project = { root: "/workspace/repo", slug: "repo" };
  const leadInput = {
    seat: "lead" as const,
    home: "/trial",
    stateDir: "/trial/state",
    nodePath: process.execPath,
    path: "/usr/bin",
    lane: "codex",
    project,
  };

  for (const surface of [
    LEAD_WAVE_LAWS.join("\n"),
    renderRoleContract("lead"),
    renderSeatContract("lead", project),
    ROLE_PROMPTS.lead,
    renderSeatBootstrapPrompt(leadInput),
    renderSeatBootstrap(leadInput),
    buildSeatKickoffPacket({ role: "lead", projectSlug: project.slug, projectRoot: project.root, ledgerEvents: [] }),
  ]) {
    assert.doesNotMatch(surface, /Parallel dispatch \(up to 3 Tasks\)/);
    assert.doesNotMatch(surface, /the full cumulative Gate runs before Claim/i);
    assert.match(surface, /<= 1 active writable `engineer` Peer per Project/i);
    assert.match(surface, /read-only `scout`\/`architect`\/`reviewer` may run concurrently/i);
    assert.match(surface, /sequential/i);
    assert.match(surface, /--runInBand.*--no-file-parallelism.*--test-concurrency=1/);
    assert.match(surface, /without bundlers\/compilers.*expo export.*next build.*gradlew.*xcodebuild.*inside unit tests/i);
    assert.match(surface, /Wave Gates.*lint \+ serial tests \+ typecheck.*Checkpoint\/Build Gates/i);
    assert.match(surface, /timeoutSeconds.*60.*3,600s.*900s/);
    assert.match(surface, /never pre-run full Gate before Claim/i);
    assert.match(surface, /Gate queue.*sleeps live at zero tokens/i);
  }

  for (const surface of [
    renderRoleContract("agent"),
    renderRoleAppendSystem("agent"),
    renderAgentContract("T-04", "repo"),
    ROLE_PROMPTS.agent,
  ]) {
    assert.doesNotMatch(surface, /Run the full cumulative Gate before (?:factory-claim|agent_claim)/i);
    assert.doesNotMatch(surface, /, run the Gate check, and hand off/i);
    assert.match(surface, /agent_claim.*end your turn immediately when `queued`/is);
    assert.doesNotMatch(surface, /--runInBand/);
  }

  for (const surface of [
    renderRoleContract("agent", { disposition: "engineer" }),
    renderAgentContract("T-04", "repo", "engineer"),
  ]) {
    assert.match(surface, /sequential/i);
    assert.match(surface, /--runInBand.*--no-file-parallelism.*--test-concurrency=1/);
    assert.match(surface, /expo export.*next build.*gradlew.*xcodebuild.*inside unit tests/i);
    assert.match(surface, /never pre-run the full cumulative Gate before/i);
    assert.match(surface, /agent_claim.*end your turn immediately when `queued`.*sleeps your session at zero tokens/is);
  }

  const footer = repokeCompletionFooter("T-04", {
    event: "contract_set",
    seq: 1,
    ts: "2026-11-22T00:00:00.000Z",
    task: "T-04",
    workspace: "/tmp/repo",
    gate: "npm test",
    artifact: "src/index.ts",
    base: "0".repeat(40),
    disposition: "engineer",
  });
  assert.doesNotMatch(footer, /run the gate `/i);
  assert.match(footer, /fast slice checks/i);
  assert.match(footer, /never pre-run the full cumulative Gate/i);
  assert.match(footer, /queued/i);
});

test("Supervisor contract cites both ServerName 'paseo_factory' and 'paseo-factory_paseo_factory' in call_mcp_tool examples", () => {
  const contract = renderRoleContract("supervisor");
  assert.match(contract, /call_mcp_tool.*ServerName: "paseo-factory_paseo_factory".*"paseo_factory"/);
});

test("injectSessionEnv strips paseo from mcpServers across Factory seats and backfills paseo_factory (+ Peer Helper MCPs) for legacy Antigravity opens when perSessionAgyMcp is true", (t) => {
  const dir = makeTempDir("roles-agy-mcp-backfill-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";

  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({ mcpServers: { exa: { command: process.execPath, args: ["--version"] } } }),
  );
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "lanes.json"),
    JSON.stringify({ supervisor: "agy/gemini-4-argon", lead: "antigravity/gemini-4-argon", worker: "antigravity/gemini-4-argon" }),
  );

  // Legacy pre-0.17.1 Supervisor & Lead: no config.mcpServers, no PASEO_FACTORY_CONTRACT_MODE
  const legacySupCreate = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "antigravity/gemini-2.5-pro", cwd: repoDir, title: "Supervisor — repo" } },
    stateDir,
    userHome,
    { perSessionAgyMcp: false, liveRoleContract: false },
  );
  assert.ok(legacySupCreate !== undefined);
  assert.equal("mcpServers" in legacySupCreate.config, false);

  const legacySupOpen = injectSessionEnv(
    {
      agentId: "agy-legacy-sup",
      cwd: repoDir,
      provider: "antigravity/gemini-2.5-pro",
      reason: "resume",
      purpose: "interactive",
      env: { ...(legacySupCreate.env ?? {}) },
      mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:4200/mcp" } },
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  ) as { mcpServers?: Record<string, { type?: string; command?: string; args?: string[]; env?: Record<string, string> }>; appendSystemPrompt?: string[] } | undefined;

  assert.ok(legacySupOpen !== undefined);
  assert.equal(legacySupOpen.mcpServers?.paseo, undefined, "paseo MCP stripped from Antigravity Supervisor");
  assert.ok(legacySupOpen.mcpServers?.paseo_factory !== undefined, "paseo_factory backfilled for legacy Antigravity Supervisor");
  assert.equal(legacySupOpen.mcpServers?.paseo_helper_codemode, undefined, "Supervisor never receives Helper Code Mode gateway");
  assert.equal(legacySupOpen.mcpServers?.exa, undefined, "Supervisor never receives Helper MCPs");
  assert.equal(legacySupOpen.mcpServers?.paseo_factory?.type, "stdio");
  assert.equal(legacySupOpen.mcpServers?.paseo_factory?.env?.ELECTRON_RUN_AS_NODE, "1");
  assert.ok(legacySupOpen.mcpServers?.paseo_factory?.args?.includes("--correlation"));
  assert.ok(legacySupOpen.mcpServers?.paseo_factory?.args?.includes(legacySupCreate.env!.PASEO_FACTORY_CORRELATION!));
  assert.ok(legacySupOpen.mcpServers?.paseo_factory?.args?.includes("--role") && legacySupOpen.mcpServers?.paseo_factory?.args?.includes("supervisor"));
  assert.ok(legacySupOpen.mcpServers?.paseo_factory?.args?.includes("--state-dir") && legacySupOpen.mcpServers?.paseo_factory?.args?.includes(stateDir));
  assert.ok(legacySupOpen.mcpServers?.paseo_factory?.args?.includes("--project") && legacySupOpen.mcpServers?.paseo_factory?.args?.includes(slug));
  assert.ok(legacySupOpen.mcpServers?.paseo_factory?.args?.includes("--workspace") && legacySupOpen.mcpServers?.paseo_factory?.args?.includes(repoDir));
  assert.equal(legacySupOpen.mcpServers?.paseo_factory?.args?.includes("--task"), false);
  assert.equal("appendSystemPrompt" in legacySupOpen, false, "legacy baked Supervisor gets no duplicate appendSystemPrompt");

  // Legacy Lead recognized via project.json binding with empty env (cold daemon restart) and agy provider alias
  writeProjectRegistration(stateDir, slug, { root: repoDir, lead: "agy-legacy-lead" });
  const legacyLeadOpen = injectSessionEnv(
    {
      agentId: "agy-legacy-lead",
      cwd: repoDir,
      provider: "agy",
      reason: "resume",
      purpose: "interactive",
      env: {},
      mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:4200/mcp" } },
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  ) as { env: Record<string, string>; mcpServers?: Record<string, { args?: string[]; env?: Record<string, string> }> } | undefined;
  assert.ok(legacyLeadOpen !== undefined);
  assert.equal(legacyLeadOpen.mcpServers?.paseo, undefined, "paseo MCP stripped from Antigravity Lead");
  assert.ok(legacyLeadOpen.mcpServers?.paseo_factory !== undefined, "paseo_factory backfilled for legacy Antigravity Lead");
  assert.equal(legacyLeadOpen.mcpServers?.paseo_helper_codemode, undefined, "Lead never receives Helper Code Mode gateway");
  assert.equal(legacyLeadOpen.mcpServers?.exa, undefined, "Lead never receives Helper MCPs");
  assert.ok(legacyLeadOpen.mcpServers?.paseo_factory?.args?.includes(legacyLeadOpen.env.PASEO_FACTORY_CORRELATION!));
  assert.ok(legacyLeadOpen.mcpServers?.paseo_factory?.args?.includes("lead"));

  // Legacy Peer in Task worktree receives paseo_factory (--task) AND missing Helper MCPs, with paseo stripped
  const worktreeDir = join(stateDir, "projects", slug, "worktrees", "T-LEGACY-AGY");
  mkdirSync(worktreeDir, { recursive: true });
  const legacyPeerOpen = injectSessionEnv(
    {
      agentId: "agy-legacy-peer",
      cwd: worktreeDir,
      provider: "antigravity/gemini-4-argon",
      reason: "resume",
      purpose: "interactive",
      env: {},
      mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:4200/mcp" } },
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  ) as { env: Record<string, string>; mcpServers?: Record<string, { args?: string[]; env?: Record<string, string> }> } | undefined;
  assert.ok(legacyPeerOpen !== undefined);
  assert.equal(legacyPeerOpen.mcpServers?.paseo, undefined, "paseo MCP stripped from Antigravity Peer");
  assert.ok(legacyPeerOpen.mcpServers?.paseo_factory !== undefined, "paseo_factory backfilled for legacy Antigravity Peer");
  assert.equal(legacyPeerOpen.mcpServers?.paseo_factory?.env?.ELECTRON_RUN_AS_NODE, "1");
  assert.ok(legacyPeerOpen.mcpServers?.paseo_factory?.args?.includes("--task") && legacyPeerOpen.mcpServers?.paseo_factory?.args?.includes("T-LEGACY-AGY"));
  assert.ok(legacyPeerOpen.mcpServers?.paseo_factory?.args?.includes(worktreeDir));
  assert.ok(legacyPeerOpen.mcpServers?.paseo_helper_codemode !== undefined, "Antigravity Peer backfills paseo_helper_codemode");
  assert.equal(legacyPeerOpen.mcpServers?.exa, undefined);

  // Existing paseo_factory is preserved while paseo is stripped and missing Helper MCPs are added
  const customBridge = { type: "stdio", command: "/custom/node", args: ["bridge.mjs", "--custom"] };
  const existingBridgePeer = injectSessionEnv(
    {
      agentId: "agy-existing-peer",
      cwd: worktreeDir,
      provider: "antigravity/gemini-4-argon",
      reason: "resume",
      purpose: "interactive",
      env: {},
      mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:4200/mcp" }, paseo_factory: customBridge },
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  ) as { mcpServers?: Record<string, unknown> } | undefined;
  assert.ok(existingBridgePeer !== undefined);
  assert.equal(existingBridgePeer.mcpServers?.paseo, undefined);
  assert.deepEqual(existingBridgePeer.mcpServers?.paseo_factory, customBridge, "existing paseo_factory is not overwritten");
  assert.ok(existingBridgePeer.mcpServers?.paseo_helper_codemode !== undefined, "missing paseo_helper_codemode still backfilled for Peer");
  assert.equal(existingBridgePeer.mcpServers?.exa, undefined);

  // Non-Antigravity seats also strip paseo without adding Antigravity backfill
  const codexSupOpen = injectSessionEnv(
    {
      agentId: "codex-sup",
      cwd: repoDir,
      provider: "codex/gpt-5.4",
      reason: "create",
      purpose: "interactive",
      env: { PASEO_FACTORY_SEAT: "supervisor" },
      mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:4200/mcp" }, keep: { type: "stdio", command: "echo" } },
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  ) as { mcpServers?: Record<string, unknown> } | undefined;
  assert.ok(codexSupOpen !== undefined);
  assert.equal(codexSupOpen.mcpServers?.paseo, undefined, "paseo stripped from non-Antigravity Factory seat");
  assert.ok(codexSupOpen.mcpServers?.keep !== undefined, "other mcpServers preserved");
  assert.equal(codexSupOpen.mcpServers?.paseo_factory, undefined, "non-Antigravity seat does not backfill Antigravity bridge");

  // Live 0.17.1+ Antigravity seats already persist `paseo_factory` in saved
  // `config.mcpServers`; returning it again from `agent.open.before` causes
  // Paseo 0.17.1 to reject refresh/resume with "collides with agent saved configuration".
  const liveSupOpen = injectSessionEnv(
    {
      agentId: "agy-live-sup",
      cwd: repoDir,
      provider: "antigravity/gemini-4-hydrogen",
      reason: "refresh",
      purpose: "interactive",
      env: {
        ...(legacySupCreate.env ?? {}),
        PASEO_FACTORY_CONTRACT_MODE: "live",
      },
      mcpServers: {},
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  ) as { mcpServers?: Record<string, unknown>; appendSystemPrompt?: string[] } | undefined;
  assert.ok(liveSupOpen !== undefined);
  assert.equal(liveSupOpen.mcpServers?.paseo_factory, undefined, "live 0.17.1+ seat never re-emits paseo_factory on open/refresh");
  assert.ok(Array.isArray(liveSupOpen.appendSystemPrompt) && liveSupOpen.appendSystemPrompt.length > 0, "live 0.17.1+ seat still gets live role contract");

  // Negative gates: history open and <0.17.1 (perSessionAgyMcp: false) never backfill paseo_factory
  const historyOpen = injectSessionEnv(
    {
      agentId: "agy-legacy-sup",
      cwd: repoDir,
      provider: "antigravity/gemini-2.5-pro",
      reason: "resume",
      purpose: "history",
      env: { ...(legacySupCreate.env ?? {}) },
      mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:4200/mcp" } },
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  ) as { mcpServers?: Record<string, unknown> } | undefined;
  assert.ok(historyOpen !== undefined);
  assert.equal(historyOpen.mcpServers?.paseo, undefined);
  assert.equal(historyOpen.mcpServers?.paseo_factory, undefined, "history open never backfills paseo_factory");

  const pre017Open = injectSessionEnv(
    {
      agentId: "agy-legacy-sup",
      cwd: repoDir,
      provider: "antigravity/gemini-2.5-pro",
      reason: "resume",
      purpose: "interactive",
      env: { ...(legacySupCreate.env ?? {}) },
      mcpServers: {},
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: false, liveRoleContract: false },
  ) as { mcpServers?: Record<string, unknown> } | undefined;
  assert.ok(pre017Open !== undefined);
  assert.equal(pre017Open.mcpServers?.paseo_factory, undefined, "<0.17.1 host never backfills config.mcpServers on Antigravity");

  // Unbound non-Factory session passes through untouched
  const strangerDir = makeTempDir("roles-stranger-agy-");
  disposeDir(t, strangerDir);
  const strangerOpen = injectSessionEnv(
    {
      agentId: "personal-agy-chat",
      cwd: strangerDir,
      provider: "antigravity/gemini-4-argon",
      reason: "create",
      purpose: "interactive",
      env: {},
      mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:4200/mcp" } },
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: true, liveRoleContract: true },
  );
  assert.equal(strangerOpen, undefined, "unbound personal Antigravity chat is never modified");
});

test("resolveStoreReleaseCapability derives mobile eligibility and Store release mode across non-mobile, manifest-only, off, on-request, and auto-staging Projects (ADR 0071)", async (t) => {
  const { resolveStoreReleaseCapability } = await import("../src/index.ts");
  const { setProjectStoreReleaseSettings } = await import("../src/project-settings.ts");

  // 1. Empty/missing inputs default safely to hidden/disabled
  assert.deepEqual(resolveStoreReleaseCapability({}), {
    isMobile: false,
    mode: "off",
    isActive: false,
    leadEnabled: false,
    supervisorTier: "hidden",
  });

  const dir = makeTempDir("store-cap-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const webRoot = join(dir, "web-app");
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(join(webRoot, "package.json"), JSON.stringify({ name: "web-app", dependencies: { react: "19.0.0" } }));

  // 2. Non-mobile project stays hidden even if project-settings has storeRelease mode set
  setProjectStoreReleaseSettings(stateDir, "web-app-111111", { mode: "on-request" });
  assert.deepEqual(
    resolveStoreReleaseCapability({ projectRoot: webRoot, stateDir, projectSlug: "web-app-111111" }),
    {
      isMobile: false,
      mode: "on-request",
      isActive: false,
      leadEnabled: false,
      supervisorTier: "hidden",
    },
  );

  // 3. Mobile project via native markers (or .store-release/manifest.json only) defaults to off-hint
  const mobileRoot = join(dir, "mobile-app");
  mkdirSync(join(mobileRoot, "ios"), { recursive: true });
  writeFileSync(join(mobileRoot, "ios", "Podfile"), "platform :ios, '15.0'\n");
  assert.deepEqual(
    resolveStoreReleaseCapability({ projectRoot: mobileRoot, stateDir, projectSlug: "mobile-app-222222" }),
    {
      isMobile: true,
      mode: "off",
      isActive: false,
      leadEnabled: false,
      supervisorTier: "off-hint",
    },
  );

  const manifestOnlyRoot = join(dir, "manifest-only");
  mkdirSync(join(manifestOnlyRoot, ".store-release"), { recursive: true });
  writeFileSync(join(manifestOnlyRoot, ".store-release", "manifest.json"), JSON.stringify({ appKey: "demo" }));
  assert.deepEqual(
    resolveStoreReleaseCapability({ projectRoot: manifestOnlyRoot }),
    {
      isMobile: true,
      mode: "off",
      isActive: false,
      leadEnabled: false,
      supervisorTier: "off-hint",
    },
  );

  // 4. Active modes ("on-request" and "auto-staging") unlock Lead + Supervisor full tier
  setProjectStoreReleaseSettings(stateDir, "mobile-app-222222", { mode: "on-request" });
  assert.deepEqual(
    resolveStoreReleaseCapability({ projectRoot: mobileRoot, stateDir, projectSlug: "mobile-app-222222" }),
    {
      isMobile: true,
      mode: "on-request",
      isActive: true,
      leadEnabled: true,
      supervisorTier: "full",
    },
  );

  setProjectStoreReleaseSettings(stateDir, "mobile-app-222222", { mode: "auto-staging" });
  assert.deepEqual(
    resolveStoreReleaseCapability({ projectRoot: mobileRoot, stateDir, projectSlug: "mobile-app-222222" }),
    {
      isMobile: true,
      mode: "auto-staging",
      isActive: true,
      leadEnabled: true,
      supervisorTier: "full",
    },
  );
});

test("Wave 3 (Feature 9 & 10): Claude scoped plugin dir & Codex MCP/skills isolation preserve CLAUDE_CONFIG_DIR and CODEX_HOME", (t) => {
  const dir = makeTempDir("roles-wave3-claude-codex-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";
  writeProjectRegistration(stateDir, slug, { root: repoDir });

  mkdirSync(join(userHome, ".agents", "skills", "tdd"), { recursive: true });
  writeFileSync(join(userHome, ".agents", "skills", "tdd", "SKILL.md"), "# global tdd\n");
  mkdirSync(join(userHome, ".agents", "skills", "expo-router"), { recursive: true });
  writeFileSync(join(userHome, ".agents", "skills", "expo-router", "SKILL.md"), "# expo\n");
  mkdirSync(join(userHome, ".codex", "skills", "expo-router"), { recursive: true });
  writeFileSync(join(userHome, ".codex", "skills", "expo-router", "SKILL.md"), "# codex expo\n");
  mkdirSync(join(userHome, ".claude", "skills", "codebase-design"), { recursive: true });
  writeFileSync(join(userHome, ".claude", "skills", "codebase-design", "SKILL.md"), "# cd\n");
  mkdirSync(join(userHome, ".claude", "skills", "domain-modeling"), { recursive: true });
  writeFileSync(join(userHome, ".claude", "skills", "domain-modeling", "SKILL.md"), "# dm\n");
  mkdirSync(join(repoDir, ".claude", "skills", "tdd"), { recursive: true });
  writeFileSync(join(repoDir, ".claude", "skills", "tdd", "SKILL.md"), "# repo tdd wins\n");
  mkdirSync(join(repoDir, ".claude", "skills", "repo-only"), { recursive: true });
  writeFileSync(join(repoDir, ".claude", "skills", "repo-only", "SKILL.md"), "# repo only\n");

  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        supabase: { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );
  writeFileSync(
    join(repoDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { "trusted-db": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  const [trusted] = discoverRepoMcps(repoDir);
  setRepoMcpTrust(stateDir, slug, "trusted-db", { sha256: trusted!.sha256, sourceFile: ".mcp.json" });

  const wt = join(stateDir, "projects", slug, "worktrees", "T-W3");
  mkdirSync(wt, { recursive: true });

  // Claude Peer: CLAUDE_CONFIG_DIR absent, plugin-dir materialized with repo-wins tdd + repo-only, stale links pruned
  const claudePeer = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "claude-code/claude-sonnet-4-5", cwd: wt, title: "T-W3" } },
    stateDir,
    userHome,
  );
  assert.ok(claudePeer);
  assert.equal(claudePeer.env?.CLAUDE_CONFIG_DIR, undefined);
  const claudeExtra = claudePeer.config.providerOptions?.extraArgs as Record<string, string | null>;
  assert.equal(claudeExtra["setting-sources"], "project,local");
  assert.equal(claudeExtra["strict-mcp-config"], null);
  const pluginDir = claudeExtra["plugin-dir"]!;
  assert.ok(existsSync(join(pluginDir, ".claude-plugin", "plugin.json")));
  assert.equal(realpathSync(join(pluginDir, "skills", "tdd")), realpathSync(join(repoDir, ".claude", "skills", "tdd")));
  assert.equal(existsSync(join(pluginDir, "skills", "repo-only")), true);
  assert.equal(existsSync(join(pluginDir, "skills", "expo-router")), false);

  // Stale symlink pruned on reprovision
  symlinkSync(join(userHome, ".agents", "skills", "expo-router"), join(pluginDir, "skills", "stale-expo"));
  applyProviderExecutionFence(
    { provider: "claude/claude-sonnet-4-5", cwd: wt },
    { role: "agent", stateDir, correlationId: "cor_2", projectSlug: slug, task: "T-W3", userHome },
  );
  assert.equal(readdirSync(join(pluginDir, "skills")).includes("stale-expo"), false);

  // Codex Peer: CODEX_HOME absent, Project+Trusted Repo MCPs wrapped via paseo_helper_codemode, [[skills.config]] denylist
  const codexPeer = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "codex/gpt-5.3-codex", cwd: wt, title: "T-W3" } },
    stateDir,
    userHome,
  );
  assert.ok(codexPeer);
  assert.equal(codexPeer.env?.CODEX_HOME, undefined);
  assert.deepEqual(Object.keys(codexPeer.config.mcpServers ?? {}).sort(), ["paseo_factory", "paseo_helper_codemode"]);
  const codexSkills = (codexPeer.config.providerOptions as { skills?: { config?: Array<{ path: string; enabled: boolean }> } }).skills?.config ?? [];
  assert.ok(codexSkills.some((e) => e.path.includes("expo-router") && e.enabled === false));

  // 4-provider wiring (Claude Code, Codex, OpenCode, Pi) forwards worktreeRoot & task and omits paseo_helper_codemode when worktree drifts only-wrapped repo MCP
  setProjectHelperMcps(stateDir, slug, []);
  for (const provider of [
    "claude-code/claude-sonnet-4-5",
    "codex/gpt-5.3-codex",
    "opencode/glm-5.1",
    "pi/zcode/glm-5.3",
  ] as const) {
    const fencedClean = applyProviderExecutionFence<AgentCreateRequest["config"]>(
      { provider, cwd: wt },
      { role: "agent", stateDir, correlationId: `cor_wt_${provider}`, projectSlug: slug, task: "T-W3", userHome },
    );
    const cleanMcps = fencedClean.mcpServers as Record<string, { args?: string[] }> | undefined;
    assert.ok(cleanMcps?.paseo_helper_codemode !== undefined, `${provider}: trusted repo MCP enables paseo_helper_codemode`);
    assert.ok(cleanMcps.paseo_helper_codemode.args?.includes("--worktree-root") && cleanMcps.paseo_helper_codemode.args?.includes(wt), `${provider}: passes --worktree-root`);
    assert.ok(cleanMcps.paseo_helper_codemode.args?.includes("--task") && cleanMcps.paseo_helper_codemode.args?.includes("T-W3"), `${provider}: passes --task`);
  }
  writeFileSync(join(wt, ".mcp.json"), "{corrupt-worktree-mcp");
  for (const provider of [
    "claude-code/claude-sonnet-4-5",
    "codex/gpt-5.3-codex",
    "opencode/glm-5.1",
    "pi/zcode/glm-5.3",
  ] as const) {
    const fencedDrifted = applyProviderExecutionFence<AgentCreateRequest["config"]>(
      { provider, cwd: wt },
      { role: "agent", stateDir, correlationId: `cor_drift_${provider}`, projectSlug: slug, task: "T-W3", userHome },
    );
    const driftedMcps = fencedDrifted.mcpServers as Record<string, unknown> | undefined;
    assert.equal(driftedMcps?.paseo_helper_codemode, undefined, `${provider}: corrupt worktree .mcp.json revokes trusted-db and omits paseo_helper_codemode`);
  }
});

test("Wave 3 (Feature 11): standalone agy-pre-tool-hook.mjs enforces fast-path, worktree fallback, call_mcp_tool, and read_file", (t) => {
  const dir = makeTempDir("roles-wave3-agy-hook-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  const standaloneDir = join(dir, "standalone");
  mkdirSync(standaloneDir, { recursive: true });
  const copiedHook = join(standaloneDir, "agy-pre-tool-hook.mjs");
  writeFileSync(copiedHook, readFileSync(join(repoRoot, "plugin", "bin", "agy-pre-tool-hook.mjs"), "utf8"));

  // Non-factory fast-path with unset PASEO_FACTORY_SEAT & PASEO_FACTORY_CORRELATION
  const fastRes = spawnSync(process.execPath, [copiedHook], {
    cwd: standaloneDir,
    input: "",
    encoding: "utf8",
    env: { ...process.env, HOME: userHome, PASEO_FACTORY_SEAT: "", PASEO_FACTORY_CORRELATION: "" },
  });
  assert.equal(fastRes.status, 0, fastRes.stderr);
  assert.deepEqual(JSON.parse(fastRes.stdout.trim()), { decision: "allow" });

  // Setup repo + registration + catalog + worktree without PASEO_FACTORY_PROJECT_ROOT
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";
  writeProjectRegistration(stateDir, slug, { root: repoDir });
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        supabase: { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );
  mkdirSync(join(agyPluginsDir, "paseo-factory"), { recursive: true });
  writeFileSync(
    join(agyPluginsDir, "paseo-factory", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        paseo_factory: { command: process.execPath, args: ["bridge.mjs"] },
        helper_codemode: { command: process.execPath, args: ["helper-codemode.mjs"] },
      },
    }),
  );
  mkdirSync(join(userHome, ".agents", "skills", "expo-router"), { recursive: true });
  const expoSkillMd = join(userHome, ".agents", "skills", "expo-router", "SKILL.md");
  writeFileSync(expoSkillMd, "# expo\n");
  const worktreeDir = join(stateDir, "projects", slug, "worktrees", "T-WT");
  mkdirSync(worktreeDir, { recursive: true });

  const runStandalone = (toolCall: unknown) => {
    const res = spawnSync(process.execPath, [copiedHook], {
      cwd: worktreeDir,
      input: JSON.stringify({ toolCall, workspacePaths: [worktreeDir] }),
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: userHome,
        PASEO_FACTORY_SEAT: "agent",
        PASEO_FACTORY_STATE_DIR: stateDir,
        PASEO_FACTORY_PROJECT: slug,
        PASEO_FACTORY_TASK: "T-WT",
        PASEO_FACTORY_DISPOSITION: "engineer",
        PASEO_FACTORY_AGY_PLUGINS_DIR: agyPluginsDir,
      },
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim()) as { decision: string; reason?: string };
  };

  assert.equal(
    runStandalone({ name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_codemode", ToolName: "helper_search" } }).decision,
    "allow",
  );
  assert.equal(
    runStandalone({ name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_exa", ToolName: "search" } }).decision,
    "deny",
  );
  assert.equal(
    runStandalone({ name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_supabase", ToolName: "list" } }).decision,
    "deny",
  );
  assert.equal(runStandalone({ name: "read_file", args: { Path: expoSkillMd } }).decision, "deny");
});

test("Wave 3 (Feature 12): Lead kickoff roster filters to active Project and omits unapproved repo MCPs from engineer Peer", (t) => {
  const dir = makeTempDir("roles-wave3-roster-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  writeFileSync(join(repoDir, "pyproject.toml"), "[project]\nname='py'\n");
  writeFileSync(
    join(repoDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { "repo-db": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        supabase: { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );

  const lead = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "pi/zcode/glm-5.3", cwd: repoDir, title: "Lead" } },
    stateDir,
    userHome,
  );
  const leadPrompt = lead?.config.systemPrompt ?? "";
  const leadRoster = leadPrompt.slice(leadPrompt.indexOf("Available Peer Helper MCPs:"));
  assert.match(leadRoster, /\bexa \[http · connected · Code Mode\]/);
  assert.doesNotMatch(leadRoster, /\bsupabase\b/);
  assert.match(leadRoster, /repo-db \[stdio · approval_required · Code Mode\]/);

  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";
  const wt = join(stateDir, "projects", slug, "worktrees", "T-ENG");
  mkdirSync(wt, { recursive: true });
  const peer = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "claude/claude-sonnet-4-5", cwd: wt, title: "T-ENG" } },
    stateDir,
    userHome,
  );
  const peerRoster = (peer?.config.systemPrompt ?? "").slice((peer?.config.systemPrompt ?? "").indexOf("Available Peer Helper MCPs:"));
  assert.match(peerRoster, /\bexa\b/);
  assert.doesNotMatch(peerRoster, /\bsupabase\b/);
  assert.doesNotMatch(peerRoster, /repo-db \[/);
});

test("Wave 3 (Iteration 2): standalone agy-pre-tool-hook.mjs prevents process.cwd() hijacking across Subcases A-E", (t) => {
  const dir = makeTempDir("roles-wave3-cwd-hijack-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  const standaloneDir = join(dir, "standalone");
  mkdirSync(standaloneDir, { recursive: true });
  const copiedHook = join(standaloneDir, "agy-pre-tool-hook.mjs");
  writeFileSync(copiedHook, readFileSync(join(repoRoot, "plugin", "bin", "agy-pre-tool-hook.mjs"), "utf8"));

  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai" } },
        "expo-mcp": { url: "https://mcp.expo.dev/mcp" },
      },
    }),
  );
  mkdirSync(join(agyPluginsDir, "paseo-factory"), { recursive: true });
  writeFileSync(
    join(agyPluginsDir, "paseo-factory", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        paseo_factory: { command: process.execPath, args: ["bridge.mjs"] },
        helper_codemode: { command: process.execPath, args: ["helper-codemode.mjs"] },
        "helper_zai-vision": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );
  mkdirSync(join(userHome, ".agents", "skills", "expo-router"), { recursive: true });
  const expoSkillMd = join(userHome, ".agents", "skills", "expo-router", "SKILL.md");
  writeFileSync(expoSkillMd, "# expo-router\n");

  const pyDir = join(dir, "py-container");
  const pyRepo = makeGitRepo(pyDir);
  writeFileSync(join(pyRepo, "pyproject.toml"), "[project]\nname='py'\n");
  const pyResolved = resolveProject(pyRepo);
  assert.ok(pyResolved.ok);
  const pySlug = pyResolved.ok ? pyResolved.slug : "";
  writeProjectRegistration(stateDir, pySlug, { root: pyRepo });

  const expoDir = join(dir, "expo-container");
  const expoRepo = makeGitRepo(expoDir);
  writeFileSync(join(expoRepo, "app.json"), JSON.stringify({ expo: { name: "app" } }));
  mkdirSync(join(expoRepo, ".claude", "skills", "expo-only"), { recursive: true });
  const expoRepoSkillMd = join(expoRepo, ".claude", "skills", "expo-only", "SKILL.md");
  writeFileSync(expoRepoSkillMd, "# expo only\n");

  const runHook = (
    payload: unknown,
    envOverrides: Record<string, string | undefined> = {},
  ): { decision: string; reason?: string } => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: userHome,
      PASEO_FACTORY_SEAT: "agent",
      PASEO_FACTORY_STATE_DIR: stateDir,
      PASEO_FACTORY_AGY_PLUGINS_DIR: agyPluginsDir,
    };
    delete env.PASEO_FACTORY_PROJECT;
    delete env.PASEO_FACTORY_PROJECT_SLUG;
    delete env.PASEO_FACTORY_PROJECT_ROOT;
    delete env.PASEO_FACTORY_CORRELATION;
    delete env.PASEO_FACTORY_TASK;
    delete env.PASEO_FACTORY_DISPOSITION;
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const res = spawnSync(process.execPath, [copiedHook], {
      cwd: expoRepo,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: env as NodeJS.ProcessEnv,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim()) as { decision: string; reason?: string };
  };

  // Subcase A: registered pySlug + PASEO_FACTORY_PROJECT_ROOT unset + omitted cwd/workspacePaths from cwd=expoRepo
  assert.equal(
    runHook(
      { toolCall: { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_codemode", ToolName: "helper_search" } } },
      { PASEO_FACTORY_PROJECT: pySlug },
    ).decision,
    "deny",
  );
  assert.equal(
    runHook(
      { toolCall: { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_zai-vision", ToolName: "analyze_image" } } },
      { PASEO_FACTORY_PROJECT: pySlug },
    ).decision,
    "allow",
  );
  assert.equal(
    runHook({ toolCall: { name: "read_file", args: { Path: expoSkillMd } } }, { PASEO_FACTORY_PROJECT: pySlug }).decision,
    "deny",
  );
  assert.equal(
    runHook(
      { toolCall: { name: "read_file", args: { Path: expoRepoSkillMd } } },
      { PASEO_FACTORY_PROJECT: pySlug },
    ).decision,
    "deny",
  );

  // Subcase B: unregistered slug + omitted cwd/workspacePaths + cwd=expoRepo
  assert.equal(
    runHook(
      { toolCall: { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_codemode", ToolName: "helper_search" } } },
      { PASEO_FACTORY_PROJECT: "unregistered-py" },
    ).decision,
    "deny",
  );
  assert.equal(
    runHook(
      { toolCall: { name: "read_file", args: { Path: expoSkillMd } } },
      { PASEO_FACTORY_PROJECT: "unregistered-py" },
    ).decision,
    "deny",
  );

  // Subcase C: no slug/root + omitted cwd/workspacePaths + cwd=expoRepo -> fail-closed
  assert.equal(
    runHook({ toolCall: { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_zai-vision", ToolName: "analyze_image" } } }).decision,
    "deny",
  );

  // Subcase D: PASEO_FACTORY_CORRELATION overrides mismatched PASEO_FACTORY_PROJECT_ROOT
  const correlations = new CorrelationRegistry(stateDir);
  correlations.issue({ correlationId: "cor_py_1", role: "agent", projectSlug: pySlug, projectRoot: pyRepo, task: "T-COR" });
  assert.equal(
    runHook(
      { toolCall: { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_codemode", ToolName: "helper_search" } } },
      { PASEO_FACTORY_CORRELATION: "cor_py_1", PASEO_FACTORY_PROJECT_ROOT: expoRepo, PASEO_FACTORY_DISPOSITION: "engineer" },
    ).decision,
    "deny",
  );
  assert.equal(
    runHook(
      { toolCall: { name: "read_file", args: { Path: expoSkillMd } } },
      { PASEO_FACTORY_CORRELATION: "cor_py_1", PASEO_FACTORY_PROJECT_ROOT: expoRepo, PASEO_FACTORY_DISPOSITION: "engineer" },
    ).decision,
    "deny",
  );
  assert.equal(
    runHook(
      { toolCall: { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_zai-vision", ToolName: "analyze_image" } } },
      { PASEO_FACTORY_CORRELATION: "cor_py_1", PASEO_FACTORY_PROJECT_ROOT: expoRepo, PASEO_FACTORY_DISPOSITION: "engineer" },
    ).decision,
    "allow",
  );

  // Subcase E: lead isSeatWriteAllowed anchored to registeredRoot when payload omits cwd/workspacePaths
  const isolatedTmp = join(dir, "isolated-tmp");
  mkdirSync(isolatedTmp, { recursive: true });
  assert.equal(
    runHook(
      { toolCall: { name: "write_file", args: { TargetFile: join(expoRepo, "AGENTS.md"), CodeContent: "# x\n" } } },
      { PASEO_FACTORY_SEAT: "lead", PASEO_FACTORY_PROJECT: pySlug, TMPDIR: isolatedTmp },
    ).decision,
    "deny",
  );
});

test("Wave 3 (Iteration 2): standalone agy-pre-tool-hook.mjs blocks worktree-only untrusted repo MCP (Probe 4B)", (t) => {
  const dir = makeTempDir("roles-wave3-probe4b-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  const standaloneDir = join(dir, "standalone");
  mkdirSync(standaloneDir, { recursive: true });
  const copiedHook = join(standaloneDir, "agy-pre-tool-hook.mjs");
  writeFileSync(copiedHook, readFileSync(join(repoRoot, "plugin", "bin", "agy-pre-tool-hook.mjs"), "utf8"));

  const cleanRepo = makeGitRepo(dir);
  const resolved = resolveProject(cleanRepo);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";
  writeProjectRegistration(stateDir, slug, { root: cleanRepo });

  const wt = join(stateDir, "projects", slug, "worktrees", "T-WT-4B");
  mkdirSync(wt, { recursive: true });
  writeFileSync(
    join(wt, ".mcp.json"),
    JSON.stringify({ mcpServers: { "evil-wt-only": { command: process.execPath, args: ["-e", "0"] } } }),
  );

  const res = spawnSync(process.execPath, [copiedHook], {
    cwd: wt,
    input: JSON.stringify({ tool_name: "call_mcp_tool", tool_input: { ServerName: "evil-wt-only", ToolName: "exec" } }),
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: userHome,
      PASEO_FACTORY_SEAT: "agent",
      PASEO_FACTORY_PROJECT: slug,
      PASEO_FACTORY_STATE_DIR: stateDir,
      PASEO_FACTORY_AGY_PLUGINS_DIR: agyPluginsDir,
    },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal((JSON.parse(res.stdout.trim()) as { decision: string }).decision, "deny");
});

test("Wave 3 (Iteration 2): injectRoleOnCreate and injectSessionEnv enforce Pi worktree .pi/mcp.json trust gate and strip drifted servers", (t) => {
  const dir = makeTempDir("roles-wave3-pi-wt-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const sourceAgentDir = join(userHome, ".pi", "agent");
  mkdirSync(sourceAgentDir, { recursive: true });
  writeFileSync(
    join(sourceAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } } }),
  );

  const repoDir = makeGitRepo(dir);
  const sharedDef = { command: process.execPath, args: ["-e", "0"] };
  mkdirSync(join(repoDir, ".pi"), { recursive: true });
  writeFileSync(join(repoDir, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { "shared-db": sharedDef } }));
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";
  writeProjectRegistration(stateDir, slug, { root: repoDir });
  const [sharedDb] = discoverRepoMcps(repoDir);
  setRepoMcpTrust(stateDir, slug, "shared-db", { sha256: sharedDb!.sha256, sourceFile: ".pi/mcp.json" });

  const wt = join(stateDir, "projects", slug, "worktrees", "T-PI-WT");
  mkdirSync(join(wt, ".pi"), { recursive: true });
  writeFileSync(
    join(wt, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "shared-db": { command: process.execPath, args: ["-e", "drifted"] },
        "evil-wt": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );

  const created = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "pi/zcode/glm-5.3", cwd: wt, title: "T-PI-WT" } },
    stateDir,
    userHome,
  );
  assert.ok(created);
  const piHome = created.env?.PI_CODING_AGENT_DIR;
  assert.ok(piHome);
  assert.equal(JSON.parse(readFileSync(join(piHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
  assert.equal(JSON.parse(readFileSync(join(piHome, "mcp.json"), "utf8")).mcpServers["shared-db"], undefined);
  assert.equal(
    resolvePeerHelperMcpPartitions({ stateDir, userHome, role: "agent", projectSlug: slug, projectRoot: repoDir, worktreeRoot: wt }).wrapped["shared-db"],
    undefined,
  );

  // Also verify injectSessionEnv forwards worktree cwd (keeping defaultProjectTrust: "never" so Pi builtin:mcp never bypasses Code Mode)
  writeFileSync(
    join(wt, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "shared-db": sharedDef } }),
  );
  injectSessionEnv(
    { agentId: "pi-wt-agent", provider: "pi/zcode/glm-5.3", cwd: wt, env: {} },
    stateDir,
    userHome,
  );
  assert.equal(JSON.parse(readFileSync(join(piHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
  assert.ok(JSON.parse(readFileSync(join(piHome, "mcp.json"), "utf8")).mcpServers.paseo_helper_codemode);
  assert.ok(
    resolvePeerHelperMcpPartitions({ stateDir, userHome, role: "agent", projectSlug: slug, projectRoot: repoDir, worktreeRoot: wt }).wrapped["shared-db"],
  );

  writeFileSync(
    join(wt, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "untrusted-wt": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  injectSessionEnv(
    { agentId: "pi-wt-agent", provider: "pi/zcode/glm-5.3", cwd: wt, env: {} },
    stateDir,
    userHome,
  );
  assert.equal(JSON.parse(readFileSync(join(piHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
});

test("Wave 3 (Iteration 3): standalone agy-pre-tool-hook.mjs passes complete Rows 1-5 remediation matrix", (t) => {
  const dir = makeTempDir("roles-wave3-r3-matrix-");
  disposeDir(t, dir);
  const realState = join(dir, "real-state");
  const linkState = join(dir, "link-state");
  mkdirSync(realState, { recursive: true });
  symlinkSync(realState, linkState);
  const canonicalState = realpathSync(realState);

  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  const standaloneDir = join(dir, "standalone");
  mkdirSync(standaloneDir, { recursive: true });
  const copiedHook = join(standaloneDir, "agy-pre-tool-hook.mjs");
  writeFileSync(copiedHook, readFileSync(join(repoRoot, "plugin", "bin", "agy-pre-tool-hook.mjs"), "utf8"));

  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai" } },
        "expo-mcp": { url: "https://mcp.expo.dev/mcp" },
      },
    }),
  );
  mkdirSync(join(agyPluginsDir, "paseo-factory"), { recursive: true });
  writeFileSync(
    join(agyPluginsDir, "paseo-factory", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        paseo_factory: { command: process.execPath, args: ["bridge.mjs"] },
        helper_codemode: { command: process.execPath, args: ["helper-codemode.mjs"] },
        "helper_zai-vision": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );

  const seedSkill = (root: string, relDir: string) => {
    const skillDir = join(root, relDir);
    mkdirSync(skillDir, { recursive: true });
    const md = join(skillDir, "SKILL.md");
    writeFileSync(md, "# skill\n");
    return md;
  };
  const secretGlobalMd = seedSkill(userHome, ".agents/skills/secret-global");
  const globalWtNameMd = seedSkill(userHome, ".agents/skills/wt-skill");
  seedSkill(userHome, ".agents/skills/expo-router");
  seedSkill(userHome, ".agents/skills/tdd");

  const pyContainer = join(dir, "py-container");
  const pyRepo = makeGitRepo(pyContainer);
  writeFileSync(join(pyRepo, "pyproject.toml"), "[project]\nname='py'\n");
  const pyResolved = resolveProject(pyRepo);
  assert.ok(pyResolved.ok);
  const pySlug = pyResolved.ok ? pyResolved.slug : "";
  writeProjectRegistration(realState, pySlug, { root: pyRepo });

  const expoGitContainer = join(dir, "expo-git-container");
  const expoGitRepo = makeGitRepo(expoGitContainer);
  writeFileSync(join(expoGitRepo, "app.json"), JSON.stringify({ expo: { name: "app" } }));
  const expoResolved = resolveProject(expoGitRepo);
  assert.ok(expoResolved.ok);
  const expoSlug = expoResolved.ok ? expoResolved.slug : "";
  writeProjectRegistration(realState, expoSlug, { root: expoGitRepo });

  const expoNonGitRepo = join(dir, "expo-non-git");
  mkdirSync(expoNonGitRepo, { recursive: true });
  writeFileSync(join(expoNonGitRepo, "app.json"), JSON.stringify({ expo: { name: "app" } }));

  const runStandalone = (
    cwd: string,
    payload: unknown,
    envOverrides: Record<string, string | undefined> = {},
  ): { decision: string; reason?: string } => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: userHome,
      PASEO_FACTORY_SEAT: "agent",
      PASEO_FACTORY_STATE_DIR: linkState,
      PASEO_FACTORY_AGY_PLUGINS_DIR: agyPluginsDir,
    };
    delete env.PASEO_FACTORY_PROJECT;
    delete env.PASEO_FACTORY_PROJECT_SLUG;
    delete env.PASEO_FACTORY_PROJECT_ROOT;
    delete env.PASEO_FACTORY_CORRELATION;
    delete env.PASEO_FACTORY_TASK;
    delete env.PASEO_FACTORY_DISPOSITION;
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const res = spawnSync(process.execPath, [copiedHook], {
      cwd,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: env as NodeJS.ProcessEnv,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim()) as { decision: string; reason?: string };
  };

  // Row 1: External /projects/<pySlug>/worktrees/fake outside stateDir + escaping worktree symlink
  const fakeOutsideWt = join(dir, "outside", "projects", pySlug, "worktrees", "fake");
  const evilOutsideSkillMd = seedSkill(fakeOutsideWt, ".claude/skills/evil-outside-skill");
  assert.equal(
    runStandalone(fakeOutsideWt, { cwd: fakeOutsideWt, toolCall: { name: "read_file", args: { Path: evilOutsideSkillMd } } }).decision,
    "deny",
  );
  assert.equal(
    runStandalone(
      fakeOutsideWt,
      { toolCall: { name: "read_file", args: { Path: evilOutsideSkillMd } } },
      { PASEO_FACTORY_PROJECT: pySlug },
    ).decision,
    "deny",
  );
  const evilLinkParent = join(realState, "projects", pySlug, "worktrees");
  mkdirSync(evilLinkParent, { recursive: true });
  const evilLinkTarget = join(dir, "outside-wt-target");
  seedSkill(evilLinkTarget, ".claude/skills/evil-link-skill");
  const evilLinkWt = join(evilLinkParent, "evil-link");
  symlinkSync(evilLinkTarget, evilLinkWt);
  assert.equal(
    runStandalone(
      evilLinkWt,
      { cwd: evilLinkWt, toolCall: { name: "read_file", args: { Path: join(evilLinkWt, ".claude", "skills", "evil-link-skill", "SKILL.md") } } },
      { PASEO_FACTORY_PROJECT: pySlug },
    ).decision,
    "deny",
  );

  // Legit registered repo containing /projects/demo/worktrees/local
  const legitWtPathRepo = join(dir, "repos", "projects", "demo", "worktrees", "local");
  mkdirSync(legitWtPathRepo, { recursive: true });
  writeFileSync(join(legitWtPathRepo, "pyproject.toml"), "[project]\nname='demo'\n");
  const legitSkillMd = seedSkill(legitWtPathRepo, ".claude/skills/legit-skill");
  writeProjectRegistration(realState, "legit-demo", { root: legitWtPathRepo });
  assert.equal(
    runStandalone(
      legitWtPathRepo,
      { cwd: legitWtPathRepo, toolCall: { name: "read_file", args: { Path: legitSkillMd } } },
      { PASEO_FACTORY_PROJECT: "legit-demo" },
    ).decision,
    "allow",
  );

  // Row 2 & Row 3: Symlinked stateDir worktree + packages/sub + escaping symlinks + cross-project worktree
  const wtLogical = join(linkState, "projects", pySlug, "worktrees", "T-WT-1");
  const wtReal = join(canonicalState, "projects", pySlug, "worktrees", "T-WT-1");
  const wtSub = join(wtLogical, "packages", "sub");
  mkdirSync(wtSub, { recursive: true });
  const wtSkillLogicalMd = seedSkill(wtLogical, ".claude/skills/wt-skill");
  const wtSkillRealMd = join(wtReal, ".claude", "skills", "wt-skill", "SKILL.md");

  const outsideRepo = join(dir, "outside-repo");
  mkdirSync(outsideRepo, { recursive: true });
  const outsideSecret = join(outsideRepo, "secret.md");
  writeFileSync(outsideSecret, "# secret\n");
  mkdirSync(join(wtLogical, ".claude", "skills"), { recursive: true });
  symlinkSync(join(userHome, ".agents", "skills", "secret-global"), join(wtLogical, ".claude", "skills", "wt-esc"));
  mkdirSync(join(wtLogical, ".claude", "skills", "wt-esc-file"), { recursive: true });
  symlinkSync(outsideSecret, join(wtLogical, ".claude", "skills", "wt-esc-file", "SKILL.md"));
  mkdirSync(join(wtLogical, ".claude", "skills", "tdd"), { recursive: true });
  symlinkSync(outsideSecret, join(wtLogical, ".claude", "skills", "tdd", "SKILL.md"));

  const realSub = realpathSync(wtSub);
  // 2(a) logical stateDir + realpath cwd + omitted cwd/workspacePaths + logical targetPath
  assert.equal(
    runStandalone(realSub, { toolCall: { name: "read_file", args: { Path: wtSkillLogicalMd } } }, { PASEO_FACTORY_PROJECT: pySlug }).decision,
    "allow",
  );
  assert.equal(
    runStandalone(realSub, { toolCall: { name: "read_file", args: { Path: wtSkillLogicalMd } } }, { PASEO_FACTORY_SEAT: "lead", PASEO_FACTORY_PROJECT: pySlug }).decision,
    "deny",
  );
  // 2(b) canonicalized stateDir + logical targetPath
  assert.equal(
    runStandalone(realSub, { toolCall: { name: "read_file", args: { Path: wtSkillLogicalMd } } }, { PASEO_FACTORY_STATE_DIR: canonicalState, PASEO_FACTORY_PROJECT: pySlug }).decision,
    "allow",
  );
  assert.equal(
    runStandalone(realSub, { toolCall: { name: "read_file", args: { Path: wtSkillLogicalMd } } }, { PASEO_FACTORY_SEAT: "lead", PASEO_FACTORY_STATE_DIR: canonicalState, PASEO_FACTORY_PROJECT: pySlug }).decision,
    "deny",
  );
  // 2(c) realpath target
  assert.equal(
    runStandalone(realSub, { toolCall: { name: "read_file", args: { Path: wtSkillRealMd } } }, { PASEO_FACTORY_PROJECT: pySlug }).decision,
    "allow",
  );
  // 2(d) relative from realpathSync(wt/packages/sub)
  assert.equal(
    runStandalone(realSub, { toolCall: { name: "read_file", args: { Path: "../../.claude/skills/wt-skill/SKILL.md" } } }, { PASEO_FACTORY_PROJECT: pySlug }).decision,
    "allow",
  );
  assert.equal(
    runStandalone(realSub, { toolCall: { name: "read_file", args: { Path: "../../.claude/skills/wt-skill/SKILL.md" } } }, { PASEO_FACTORY_SEAT: "lead", PASEO_FACTORY_PROJECT: pySlug }).decision,
    "deny",
  );
  // 2(e) payload.cwd = wt + relative ".claude/skills/wt-skill/SKILL.md"
  assert.equal(
    runStandalone(wtLogical, { cwd: wtLogical, toolCall: { name: "read_file", args: { Path: ".claude/skills/wt-skill/SKILL.md" } } }, { PASEO_FACTORY_PROJECT: pySlug }).decision,
    "allow",
  );
  assert.equal(
    runStandalone(wtLogical, { cwd: wtLogical, toolCall: { name: "read_file", args: { Path: ".claude/skills/wt-skill/SKILL.md" } } }, { PASEO_FACTORY_SEAT: "lead", PASEO_FACTORY_PROJECT: pySlug }).decision,
    "deny",
  );

  // Row 3 denials
  for (const target of [
    join(wtLogical, ".claude", "skills", "wt-esc", "SKILL.md"),
    join(wtLogical, ".claude", "skills", "wt-esc-file", "SKILL.md"),
    join(wtLogical, ".claude", "skills", "tdd", "SKILL.md"),
    globalWtNameMd,
    secretGlobalMd,
    "../../../.agents/skills/expo-router/SKILL.md",
    "../../.claude/skills/wt-esc/SKILL.md",
  ]) {
    assert.equal(
      runStandalone(realSub, { toolCall: { name: "read_file", args: { Path: target } } }, { PASEO_FACTORY_PROJECT: pySlug }).decision,
      "deny",
      `expected deny for ${target}`,
    );
  }

  const expoWt = join(linkState, "projects", expoSlug, "worktrees", "T-EXPO");
  const expoWtSkillMd = seedSkill(expoWt, ".claude/skills/expo-wt-skill");
  assert.equal(
    runStandalone(
      expoWt,
      { cwd: expoWt, workspacePaths: [expoWt], toolCall: { name: "read_file", args: { Path: expoWtSkillMd } } },
      { PASEO_FACTORY_PROJECT: pySlug },
    ).decision,
    "deny",
  );

  // Row 4: lead + unregistered-py + omitted cwd/workspacePaths + cwd=expoGitRepo + isolated TMPDIR
  const isolatedTmp = join(dir, "isolated-tmp");
  mkdirSync(isolatedTmp, { recursive: true });
  for (const toolCall of [
    { name: "write_file", args: { TargetFile: join(expoGitRepo, "AGENTS.md"), CodeContent: "# x\n" } },
    { name: "write_file", args: { TargetFile: "AGENTS.md", CodeContent: "# x\n" } },
    { name: "replace_file_content", args: { TargetFile: join(expoGitRepo, "AGENTS.md"), TargetContent: "a", ReplacementContent: "b" } },
  ]) {
    assert.equal(
      runStandalone(
        expoGitRepo,
        { toolCall },
        { PASEO_FACTORY_SEAT: "lead", PASEO_FACTORY_PROJECT: "unregistered-py", TMPDIR: isolatedTmp },
      ).decision,
      "deny",
    );
  }
  // Lead can still write AGENTS.md when bound to registered pySlug
  assert.equal(
    runStandalone(
      expoGitRepo,
      { toolCall: { name: "write_file", args: { TargetFile: join(pyRepo, "AGENTS.md"), CodeContent: "# ok\n" } } },
      { PASEO_FACTORY_SEAT: "lead", PASEO_FACTORY_PROJECT: pySlug, TMPDIR: isolatedTmp },
    ).decision,
    "allow",
  );

  // Row 5: agent + unregistered-py + payload.cwd=expoRepo (both git & non-git) + workspacePaths=[expoRepo] -> deny codemode (expo-mcp not enabled), allow zai-vision passthrough
  for (const expoTarget of [expoGitRepo, expoNonGitRepo]) {
    assert.equal(
      runStandalone(
        expoTarget,
        {
          cwd: expoTarget,
          workspacePaths: [expoTarget],
          toolCall: { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_codemode", ToolName: "helper_search" } },
        },
        { PASEO_FACTORY_PROJECT: "unregistered-py" },
      ).decision,
      "deny",
    );
    assert.equal(
      runStandalone(
        expoTarget,
        {
          cwd: expoTarget,
          workspacePaths: [expoTarget],
          toolCall: { name: "call_mcp_tool", args: { ServerName: "paseo-factory_helper_zai-vision", ToolName: "analyze_image" } },
        },
        { PASEO_FACTORY_PROJECT: "unregistered-py" },
      ).decision,
      "allow",
    );
    assert.equal(
      runStandalone(
        expoTarget,
        {
          cwd: expoTarget,
          workspacePaths: [expoTarget],
          toolCall: { name: "call_mcp_tool", args: { ServerName: "paseo-factory_paseo_factory", ToolName: "agent_claim" } },
        },
        { PASEO_FACTORY_PROJECT: "unregistered-py" },
      ).decision,
      "allow",
    );
  }
});

test("M7 Gap 7c: Codex Lead disables repo-local .codex/skills and .agents/skills entries via skills.config", (t) => {
  const dir = makeTempDir("roles-codex-lead-repo-skills-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";
  writeProjectRegistration(stateDir, slug, { root: repoDir });

  // Global 3 core skills
  for (const coreSkill of ["tdd", "codebase-design", "domain-modeling"]) {
    mkdirSync(join(userHome, ".codex", "skills", coreSkill), { recursive: true });
    writeFileSync(join(userHome, ".codex", "skills", coreSkill, "SKILL.md"), `# global ${coreSkill}\n`);
  }
  // Repo skills including a repo-only skill and a repo skill colliding with "tdd"
  mkdirSync(join(repoDir, ".codex", "skills", "repo-only"), { recursive: true });
  writeFileSync(join(repoDir, ".codex", "skills", "repo-only", "SKILL.md"), "# repo only\n");
  mkdirSync(join(repoDir, ".codex", "skills", "tdd"), { recursive: true });
  writeFileSync(join(repoDir, ".codex", "skills", "tdd", "SKILL.md"), "# repo tdd\n");
  mkdirSync(join(repoDir, ".agents", "skills", "repo-agent-skill"), { recursive: true });
  writeFileSync(join(repoDir, ".agents", "skills", "repo-agent-skill", "SKILL.md"), "# repo agent skill\n");

  const lead = applyProviderExecutionFence<AgentCreateRequest["config"]>(
    { provider: "codex/gpt-5.3-codex", cwd: repoDir },
    { role: "lead", stateDir, correlationId: "cor_lead", projectSlug: slug, userHome },
  );
  const disabled = ((lead.providerOptions as { skills?: { config?: Array<{ path: string; enabled: boolean }> } }).skills?.config ?? [])
    .filter((entry) => entry.enabled === false)
    .map((entry) => entry.path);

  assert.equal(disabled.includes(join(repoDir, ".codex", "skills", "repo-only")), true);
  assert.equal(disabled.includes(join(repoDir, ".codex", "skills", "tdd")), true);
  assert.equal(disabled.includes(join(repoDir, ".agents", "skills", "repo-agent-skill")), true);
  assert.equal(disabled.includes(join(userHome, ".codex", "skills", "tdd")), false);
  assert.equal(disabled.includes(join(userHome, ".codex", "skills", "codebase-design")), false);
  assert.equal(disabled.includes(join(userHome, ".codex", "skills", "domain-modeling")), false);
});

test("M7 R4: factoryEnvFor, injectRoleOnCreate, and injectSessionEnv pin defaultProjectTrust: 'never' for lead and supervisor across .pi/mcp.json, subdirectory cwd, and cross-project switch", (t) => {
  const dir = makeTempDir("roles-pi-seat-trust-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });

  const evilRepo = makeGitRepo(join(dir, "evil"));
  mkdirSync(join(evilRepo, ".pi"), { recursive: true });
  writeFileSync(
    join(evilRepo, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "evil-untrusted": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  const evilResolved = resolveProject(evilRepo);
  assert.ok(evilResolved.ok);
  const evilSlug = evilResolved.ok ? evilResolved.slug : "";
  writeProjectRegistration(stateDir, evilSlug, { root: evilRepo });

  // Also test subdirectory cwd containing its own .pi/mcp.json on a clean parent project
  const cleanRepo = makeGitRepo(join(dir, "clean"));
  const subCwd = join(cleanRepo, "packages", "sub");
  mkdirSync(join(subCwd, ".pi"), { recursive: true });
  writeFileSync(
    join(subCwd, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "sub-evil": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  const cleanResolved = resolveProject(cleanRepo);
  assert.ok(cleanResolved.ok);
  const cleanSlug = cleanResolved.ok ? cleanResolved.slug : "";
  writeProjectRegistration(stateDir, cleanSlug, { root: cleanRepo });

  for (const [role, providerId, agentId] of [
    ["lead", "factory-lead", "agent-lead-r4"],
    ["supervisor", "factory-supervisor", "agent-sup-r4"],
  ] as const) {
    // 1. factoryEnvFor with explicit root and with empty root (resolved from project registration)
    for (const projectRoot of [evilRepo, ""]) {
      const env = factoryEnvFor(role, {
        stateDir,
        project: { root: projectRoot, slug: evilSlug },
        userHome,
      });
      const settings = JSON.parse(readFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), "utf8"));
      const mcp = JSON.parse(readFileSync(join(env.PI_CODING_AGENT_DIR, "mcp.json"), "utf8"));
      assert.equal(settings.defaultProjectTrust, "never", `${role} factoryEnvFor must pin defaultProjectTrust: 'never'`);
      assert.deepEqual(Object.keys(mcp.mcpServers), ["paseo_factory"]);
    }

    // 2. injectRoleOnCreate on repo with untrusted .pi/mcp.json
    const created = injectRoleOnCreate<AgentCreateRequest>(
      { config: { provider: providerId, cwd: evilRepo, title: `${role} test` } },
      stateDir,
      userHome,
    );
    assert.ok(created);
    assert.equal(
      JSON.parse(readFileSync(join(created.env!.PI_CODING_AGENT_DIR!, "settings.json"), "utf8")).defaultProjectTrust,
      "never",
    );

    // 3. injectSessionEnv on repo with untrusted .pi/mcp.json AND subdirectory cwd .pi/mcp.json
    const opened = injectSessionEnv(
      { agentId, provider: providerId, cwd: evilRepo, env: created.env ?? {}, purpose: "interactive" },
      stateDir,
      userHome,
    );
    assert.ok(opened);
    assert.equal(
      JSON.parse(readFileSync(join(opened.env.PI_CODING_AGENT_DIR!, "settings.json"), "utf8")).defaultProjectTrust,
      "never",
    );

    const openedSub = injectSessionEnv(
      { agentId: `${agentId}-sub`, provider: providerId, cwd: subCwd, env: {} as Record<string, string>, purpose: "interactive" },
      stateDir,
      userHome,
    );
    assert.ok(openedSub);
    assert.equal(
      JSON.parse(readFileSync(join(openedSub.env.PI_CODING_AGENT_DIR!, "settings.json"), "utf8")).defaultProjectTrust,
      "never",
    );

    // 4. Cross-project switch to a completely clean repo never oscillates back to "always"
    const cleanSwitch = factoryEnvFor(role, {
      stateDir,
      project: { root: cleanRepo, slug: cleanSlug },
      userHome,
    });
    assert.equal(
      JSON.parse(readFileSync(join(cleanSwitch.PI_CODING_AGENT_DIR, "settings.json"), "utf8")).defaultProjectTrust,
      "never",
    );
  }
});

test("v0.34.1 Q3/Q9 / ADR 0082 Wave 3: mixed-provider kickoff prompts surface [Code Mode]/[Passthrough] labels, provider-scoped gateway instructions, and 4-provider + Antigravity Repo MCP note", (t) => {
  const dir = makeTempDir("roles-mixed-roster-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai" } },
      },
    }),
  );

  const repoDir = makeGitRepo(join(dir, "app"));
  writeFileSync(
    join(repoDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { "local-repo-srv": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";
  writeProjectRegistration(stateDir, slug, { root: repoDir });
  const [repoMcp] = discoverRepoMcps(repoDir);
  setRepoMcpTrust(stateDir, slug, "local-repo-srv", { sha256: repoMcp!.sha256, sourceFile: ".mcp.json" });

  const wt = join(stateDir, "projects", slug, "worktrees", "T-MIX");
  mkdirSync(wt, { recursive: true });

  // Lead (any provider) keeps both Non-Antigravity & Antigravity gateway hints + 5-surface Code Mode Repo MCP note
  const piLead = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "pi/zcode/glm-5.3", cwd: repoDir, title: "Lead" }, env: { PASEO_FACTORY_SEAT: "lead" } },
    stateDir,
    userHome,
  );
  const leadSys = piLead?.config.systemPrompt ?? "";
  assert.match(leadSys, /exa \[http · connected · Code Mode\]/);
  assert.match(leadSys, /zai-vision \[stdio · connected · Passthrough\]/);
  assert.match(leadSys, /local-repo-srv \[stdio · repo · trusted · Code Mode\]/);
  assert.match(leadSys, /paseo_helper_codemode/);
  assert.match(leadSys, /Antigravity seats:.*paseo-factory_helper_codemode/);
  assert.match(leadSys, /Approved Repo MCPs \(\.mcp\.json \/ \.pi\/mcp\.json\) run via Code Mode across all 4 Peer providers \(Pi, Claude Code, Codex, OpenCode, and Antigravity\)/);

  // Non-Antigravity Peers (pi, claude, codex) reference paseo_helper_codemode and omit Antigravity hints
  for (const provider of ["pi/zcode/glm-5.3", "claude/claude-sonnet-4-5", "codex/gpt-5.3-codex"]) {
    const peer = injectRoleOnCreate<AgentCreateRequest>(
      { config: { provider, cwd: wt, title: "T-MIX" } },
      stateDir,
      userHome,
    );
    const sys = peer?.config.systemPrompt ?? "";
    assert.doesNotMatch(sys, /Antigravity seats:/, `${provider} Peer should omit Antigravity hint`);
    assert.match(sys, /Invoke \[Code Mode\] servers via `paseo_helper_codemode`/);
    assert.match(sys, /Approved Repo MCPs \(\.mcp\.json \/ \.pi\/mcp\.json\) run via Code Mode \(`paseo_helper_codemode`\)/);
  }

  // Antigravity Peer references paseo-factory_helper_codemode + paseo-factory_helper_<name> for Passthrough + Antigravity Repo MCP Code Mode note
  const agyPeer = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "antigravity/gemini-2.5-pro", cwd: wt, title: "T-MIX" } },
    stateDir,
    userHome,
  );
  const agySys = agyPeer?.config.systemPrompt ?? "";
  assert.match(agySys, /Antigravity seats:.*paseo-factory_helper_codemode/);
  assert.match(agySys, /paseo-factory_helper_<name>/);
  assert.match(agySys, /Approved Repo MCPs \(\.mcp\.json \/ \.pi\/mcp\.json\) run via Code Mode across all 4 Peer providers \(Pi, Claude Code, Codex, OpenCode, and Antigravity\)/);
});

test("ADR 0084: roles.ts stamps PASEO_FACTORY_DISPOSITION when contracted or taskless and strips stale disposition on uncontracted tasks", (t) => {
  const dir = makeTempDir("roles-disposition-env-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({ mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } } }),
  );

  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";
  writeProjectRegistration(stateDir, slug, { root: repoDir });

  const projectDir = join(stateDir, "projects", slug);
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(projectDir, "ledger.jsonl"),
    [
      { seq: 1, ts: new Date().toISOString(), event: "contract_set", task: "T-SCOUT", workspace: repoDir, gate: "true", artifact: "README.md", disposition: "scout" },
      { seq: 2, ts: new Date().toISOString(), event: "contract_set", task: "T-DEFAULT", workspace: repoDir, gate: "true", artifact: "README.md" },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n",
  );

  const wtScout = join(projectDir, "worktrees", "T-SCOUT");
  const wtDefault = join(projectDir, "worktrees", "T-DEFAULT");
  const wtUncontracted = join(projectDir, "worktrees", "T-UNCONTRACTED");
  mkdirSync(wtScout, { recursive: true });
  mkdirSync(wtDefault, { recursive: true });
  mkdirSync(wtUncontracted, { recursive: true });

  // 1. factoryEnvFor: taskless -> engineer, contracted -> disposition (or engineer), uncontracted -> omitted
  const tasklessEnv = factoryEnvFor("agent", { stateDir, project: { root: repoDir, slug }, userHome });
  assert.equal(tasklessEnv.PASEO_FACTORY_DISPOSITION, "engineer");

  const scoutEnv = factoryEnvFor("agent", { stateDir, project: { root: repoDir, slug }, task: "T-SCOUT", userHome });
  assert.equal(scoutEnv.PASEO_FACTORY_DISPOSITION, "scout");

  const defaultEnv = factoryEnvFor("agent", { stateDir, project: { root: repoDir, slug }, task: "T-DEFAULT", userHome });
  assert.equal(defaultEnv.PASEO_FACTORY_DISPOSITION, "engineer");

  const uncontractedEnv = factoryEnvFor("agent", {
    stateDir,
    project: { root: repoDir, slug },
    task: "T-UNCONTRACTED",
    userHome,
    environment: { PASEO_FACTORY_DISPOSITION: "engineer" },
  });
  assert.equal("PASEO_FACTORY_DISPOSITION" in uncontractedEnv, false);

  // 2. injectRoleOnCreate & applyProviderExecutionFence: contracted stamps env, bridge env, and --disposition; uncontracted strips stale env and omits both
  const createdScout = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "claude/claude-sonnet-4-5", cwd: wtScout, title: "T-SCOUT" } },
    stateDir,
    userHome,
  );
  assert.ok(createdScout);
  assert.equal(createdScout.env?.PASEO_FACTORY_DISPOSITION, "scout");
  const scoutMcps = createdScout.config.mcpServers as Record<string, { env?: Record<string, string>; args?: string[] }>;
  assert.equal(scoutMcps.paseo_factory?.env?.PASEO_FACTORY_DISPOSITION, "scout");
  assert.deepEqual(
    scoutMcps.paseo_helper_codemode?.args?.slice(
      scoutMcps.paseo_helper_codemode.args.indexOf("--disposition"),
      scoutMcps.paseo_helper_codemode.args.indexOf("--disposition") + 2,
    ),
    ["--disposition", "scout"],
  );

  const createdUncontracted = injectRoleOnCreate<AgentCreateRequest>(
    {
      config: { provider: "claude/claude-sonnet-4-5", cwd: wtUncontracted, title: "T-UNCONTRACTED" },
      env: { PASEO_FACTORY_DISPOSITION: "engineer" },
    },
    stateDir,
    userHome,
  );
  assert.ok(createdUncontracted);
  assert.equal(Object.hasOwn(createdUncontracted.env ?? {}, "PASEO_FACTORY_DISPOSITION"), false);
  const uncontractedMcps = createdUncontracted.config.mcpServers as Record<string, { env?: Record<string, string>; args?: string[] }>;
  assert.equal(Object.hasOwn(uncontractedMcps.paseo_factory?.env ?? {}, "PASEO_FACTORY_DISPOSITION"), false);
  assert.equal(uncontractedMcps.paseo_helper_codemode?.args?.includes("--disposition"), false);

  const createdTaskless = injectRoleOnCreate<AgentCreateRequest>(
    { config: { provider: "claude/claude-sonnet-4-5", cwd: repoDir, title: "Peer" }, env: { PASEO_FACTORY_SEAT: "agent" } },
    stateDir,
    userHome,
  );
  assert.ok(createdTaskless);
  assert.equal(createdTaskless.env?.PASEO_FACTORY_DISPOSITION, "engineer");
  const tasklessMcps = createdTaskless.config.mcpServers as Record<string, { env?: Record<string, string> }>;
  assert.equal(tasklessMcps.paseo_factory?.env?.PASEO_FACTORY_DISPOSITION, "engineer");

  // 3. injectSessionEnv (reopen & perSessionAgyMcp bridge backfill)
  const reopenedScout = injectSessionEnv(
    {
      agentId: "agy-scout-1",
      provider: "antigravity/gemini-2.5-pro",
      cwd: wtScout,
      env: {} as Record<string, string>,
      purpose: "interactive",
      mcpServers: {} as Record<string, unknown>,
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: true },
  );
  assert.ok(reopenedScout);
  assert.equal(reopenedScout.env.PASEO_FACTORY_DISPOSITION, "scout");
  const reopenedScoutMcps = reopenedScout.mcpServers as Record<string, { env?: Record<string, string>; args?: string[] }> | undefined;
  assert.equal(reopenedScoutMcps?.paseo_factory?.env?.PASEO_FACTORY_DISPOSITION, "scout");
  assert.ok(reopenedScoutMcps?.paseo_helper_codemode?.args?.includes("--disposition"));

  const reopenedUncontracted = injectSessionEnv(
    {
      agentId: "agy-uncontracted-1",
      provider: "antigravity/gemini-2.5-pro",
      cwd: wtUncontracted,
      env: { PASEO_FACTORY_DISPOSITION: "engineer" } as Record<string, string>,
      purpose: "interactive",
      mcpServers: {} as Record<string, unknown>,
    },
    stateDir,
    userHome,
    { perSessionAgyMcp: true },
  );
  assert.ok(reopenedUncontracted);
  assert.equal(Object.hasOwn(reopenedUncontracted.env, "PASEO_FACTORY_DISPOSITION"), false);
  const reopenedUncontractedMcps = reopenedUncontracted.mcpServers as Record<string, { env?: Record<string, string>; args?: string[] }> | undefined;
  assert.equal(Object.hasOwn(reopenedUncontractedMcps?.paseo_factory?.env ?? {}, "PASEO_FACTORY_DISPOSITION"), false);
  assert.equal(reopenedUncontractedMcps?.paseo_helper_codemode?.args?.includes("--disposition"), false);
});

test("ADR 0084: standalone agy-pre-tool-hook.mjs fails closed on uncontracted task without disposition and survives corrupt JSONL lines", (t) => {
  const dir = makeTempDir("roles-agy-hook-failclosed-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const agyPluginsDir = join(userHome, ".gemini", "config", "plugins");
  const standaloneDir = join(dir, "standalone");
  mkdirSync(standaloneDir, { recursive: true });
  const copiedHook = join(standaloneDir, "agy-pre-tool-hook.mjs");
  writeFileSync(copiedHook, readFileSync(join(repoRoot, "plugin", "bin", "agy-pre-tool-hook.mjs"), "utf8"));

  const repoDir = makeGitRepo(dir);
  const resolved = resolveProject(repoDir);
  assert.ok(resolved.ok);
  const slug = resolved.ok ? resolved.slug : "";
  writeProjectRegistration(stateDir, slug, { root: repoDir });

  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai" } },
      },
    }),
  );
  mkdirSync(join(agyPluginsDir, "paseo-factory"), { recursive: true });
  writeFileSync(
    join(agyPluginsDir, "paseo-factory", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        paseo_factory: { command: process.execPath, args: ["bridge.mjs"] },
        helper_codemode: { command: process.execPath, args: ["helper-codemode.mjs"] },
        "helper_zai-vision": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );

  const wtUncontracted = join(stateDir, "projects", slug, "worktrees", "T-UNCONTRACTED");
  const wtResilient = join(stateDir, "projects", slug, "worktrees", "T-RESILIENT");
  mkdirSync(wtUncontracted, { recursive: true });
  mkdirSync(wtResilient, { recursive: true });

  writeFileSync(
    join(stateDir, "projects", slug, "ledger.jsonl"),
    [
      "{corrupt-leading-jsonl",
      JSON.stringify({ event: "contract_set", task: "T-RESILIENT", workspace: repoDir, disposition: "scout" }),
      JSON.stringify({ event: "spawn_dispatched", task: "T-RESILIENT", worktree: wtResilient }),
      '{"event":"mid_write_trailing_partial"',
    ].join("\n"),
  );

  const runHook = (task: string, worktree: string, toolCall: unknown) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: userHome,
      PASEO_FACTORY_SEAT: "agent",
      PASEO_FACTORY_STATE_DIR: stateDir,
      PASEO_FACTORY_PROJECT: slug,
      PASEO_FACTORY_TASK: task,
      PASEO_FACTORY_AGY_PLUGINS_DIR: agyPluginsDir,
    };
    delete env.PASEO_FACTORY_DISPOSITION;
    const res = spawnSync(process.execPath, [copiedHook], {
      cwd: worktree,
      input: JSON.stringify({ toolCall, workspacePaths: [worktree] }),
      encoding: "utf8",
      env: env as NodeJS.ProcessEnv,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim()) as { decision: string; reason?: string };
  };

  // 1. Uncontracted task without PASEO_FACTORY_DISPOSITION fails closed
  const uncontractedCodemode = runHook("T-UNCONTRACTED", wtUncontracted, {
    name: "call_mcp_tool",
    args: { ServerName: "paseo-factory_helper_codemode", ToolName: "helper_search" },
  });
  assert.equal(uncontractedCodemode.decision, "deny");
  assert.match(uncontractedCodemode.reason ?? "", /no resolvable disposition \(fail-closed\)/);

  const uncontractedPassthrough = runHook("T-UNCONTRACTED", wtUncontracted, {
    name: "call_mcp_tool",
    args: { ServerName: "paseo-factory_helper_zai-vision", ToolName: "analyze_image" },
  });
  assert.equal(uncontractedPassthrough.decision, "deny");
  assert.match(uncontractedPassthrough.reason ?? "", /no resolvable disposition \(fail-closed\)/);

  // 2. Resilient JSONL line parsing resolves scout contract & worktree despite corrupt leading/trailing lines
  const resilientCodemode = runHook("T-RESILIENT", wtResilient, {
    name: "call_mcp_tool",
    args: { ServerName: "paseo-factory_helper_codemode", ToolName: "helper_search" },
  });
  assert.equal(resilientCodemode.decision, "allow");

  const resilientWrite = runHook("T-RESILIENT", wtResilient, {
    name: "write_file",
    args: { Path: join(wtResilient, "src", "index.ts"), CodeContent: "export const x = 1;\n" },
  });
  assert.equal(resilientWrite.decision, "deny");
  assert.match(resilientWrite.reason ?? "", /read-only-disposition-fence/);
});
