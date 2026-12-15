import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { provisionPiAgentHome, ROLE_PROMPTS } from "../src/pi-home.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

/**
 * The Pi harness home provisioner (v0.0.16, ADR 0011; v0.0.20, ADR 0013):
 * every factory role — `supervisor`, `lead`, working `agent`, and the
 * tool-less `headless` pass — gets an isolated `PI_CODING_AGENT_DIR` under
 * `<stateDir>/pi-agent/<role>`: a generated clean-room `settings.json`, a
 * sanitized `mcp.json`, and symlinks back to the operator's Pi home for
 * shared state. Never linked or copied for any role: `SYSTEM.md`,
 * `extensions/`. Since v0.0.20 the three interactive roles carry a MANAGED
 * `APPEND_SYSTEM.md` (their immutable SLP contract + `factory` CLI
 * vocabulary, `ROLE_PROMPTS[role]`), and `supervisor` alone symlinks the
 * operator's `prompts/` and `skills/` back in. Tests drive the public entry
 * point only, against a fake source Pi home in a temp directory — the real
 * `~/.pi/agent` is never read (spec §Testing Decisions).
 */

/** Seeds a fake operator Pi home at `piAgent` — the messy global one isolation protects roles from. */
function seedPiAgent(piAgent: string): string {
  mkdirSync(join(piAgent, "extensions"), { recursive: true });
  writeFileSync(join(piAgent, "extensions", "cmux.ts"), "// tui extension\n");
  writeFileSync(join(piAgent, "APPEND_SYSTEM.md"), "# Auto-Delegation Rules\n");
  writeFileSync(join(piAgent, "SYSTEM.md"), "# global system\n");
  writeFileSync(join(piAgent, "auth.json"), '{"keys":{}}');
  writeFileSync(join(piAgent, "models.json"), "{}");
  writeFileSync(join(piAgent, "models-store.json"), "{}");
  mkdirSync(join(piAgent, "mcp-oauth"), { recursive: true });
  mkdirSync(join(piAgent, "sessions"), { recursive: true });
  mkdirSync(join(piAgent, "prompts"), { recursive: true });
  mkdirSync(join(piAgent, "skills"), { recursive: true });
  writeFileSync(
    join(piAgent, "settings.json"),
    JSON.stringify(
      {
        defaultProvider: "zai",
        defaultModel: "glm-5.3",
        defaultThinkingLevel: "medium",
        packages: ["npm:context-mode", "npm:pi-subagents"],
        quietStartup: false,
        defaultProjectTrust: "never",
        subagents: { oracle: { model: "zai/glm-5.2" } },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(piAgent, "mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          "legacy-http": { url: "https://x", auth: "oauth" },
          "stdio-ok": { command: "npx", args: ["-y", "mcp"] },
          "modern-oauth": { url: "https://y", auth: { provider: "anthropic" } },
        },
      },
      null,
      2,
    ),
  );
  return piAgent;
}

/** Seeds the fake operator Pi home at the conventional `<dir>/pi-home/.pi/agent` path. */
function makeFakePiAgent(dir: string): string {
  return seedPiAgent(join(dir, "pi-home", ".pi", "agent"));
}

test("provisionPiAgentHome materializes a clean supervisor Pi harness home (v0.0.16, ADR 0011)", (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  const stateDir = join(dir, "factory-state");

  const roleHome = provisionPiAgentHome({ stateDir, role: "supervisor", sourceAgentDir: source });

  assert.equal(roleHome, join(stateDir, "pi-agent", "supervisor"));
  // The generated settings keep only the operator's model/thinking defaults and enforce the clean room.
  const settings = JSON.parse(readFileSync(join(roleHome, "settings.json"), "utf8"));
  assert.deepEqual(settings, {
    defaultProvider: "zai",
    defaultModel: "glm-5.3",
    defaultThinkingLevel: "medium",
    packages: [],
    extensions: ["-builtin:llama.cpp", "-builtin:codemode", "-builtin:tool-search"],
    quietStartup: true,
    defaultProjectTrust: "never",
    defaultTools: ["read", "bash", "grep", "find", "ls"],
  });
  // The operator's prompt contamination never lands in the harness home:
  // SYSTEM.md and extensions stay swept; APPEND_SYSTEM.md is the MANAGED
  // role contract (v0.0.20, ADR 0013), never the operator's; prompts/ and
  // skills/ symlink back so the Owner keeps 100% of personal slash commands
  // and skills on Supervisor.
  for (const forbidden of ["SYSTEM.md", "extensions"]) {
    assert.ok(!existsSync(join(roleHome, forbidden)), `${forbidden} never lands in the harness home`);
  }
  const appendSystem = readFileSync(join(roleHome, "APPEND_SYSTEM.md"), "utf8");
  assert.equal(appendSystem, ROLE_PROMPTS.supervisor, "supervisor carries its managed SLP role contract");
  assert.ok(!appendSystem.includes("Auto-Delegation"), "the operator's APPEND_SYSTEM.md content never leaks in");
  for (const name of ["prompts", "skills"]) {
    const link = join(roleHome, name);
    assert.ok(lstatSync(link).isSymbolicLink(), `${name} is a symlink back to the source home`);
    assert.equal(realpathSync(link), realpathSync(join(source, name)));
  }
  // Shared state — auth, models, OAuth credentials, sessions — symlinks back to the source.
  for (const name of ["auth.json", "models.json", "models-store.json", "mcp-oauth", "sessions"]) {
    const link = join(roleHome, name);
    assert.ok(lstatSync(link).isSymbolicLink(), `${name} is a symlink`);
    assert.equal(realpathSync(link), realpathSync(join(source, name)));
  }
  // The sanitized mcp.json strips legacy "auth": "oauth" strings, keeps everything else, and injects paseo_factory.
  const mcp = JSON.parse(readFileSync(join(roleHome, "mcp.json"), "utf8"));
  assert.deepEqual(mcp, {
    mcpServers: {
      paseo_factory: {
        command: process.execPath,
        args: [join(stateDir, "bin", "bridge.mjs"), "--role", "supervisor", "--state-dir", stateDir],
        exposure: "direct",
        timeout: 600,
      },
    },
  });
});

test("interactive roles carry managed APPEND_SYSTEM.md; headless never does; only supervisor links operator prompts/skills (v0.0.20, ADR 0013)", (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  const stateDir = join(dir, "factory-state");

  // Every interactive role gets its own managed role contract — the file Pi
  // reloads into _baseSystemPrompt on every turn, every /compact, and every
  // session resume — never the operator's auto-delegation rules.
  const seen = new Set<string>();
  for (const role of ["supervisor", "lead", "agent"] as const) {
    const home = provisionPiAgentHome({ stateDir, role, sourceAgentDir: source });
    const content = readFileSync(join(home, "APPEND_SYSTEM.md"), "utf8");
    assert.equal(content, ROLE_PROMPTS[role], `${role} carries its canonical ROLE_PROMPTS entry`);
    assert.ok(!content.includes("Auto-Delegation"), `the operator's APPEND_SYSTEM.md never reaches ${role}`);
    assert.ok(!seen.has(content), "each role's contract is distinct");
    seen.add(content);
  }

  // The canonical table itself: each entry carries the role's compact 5-section
  // SLP contract plus its MCP vocabulary and 1-line CLI fallback pointer for
  // Supervisor/Lead; the working agent keeps its disposition-neutral core with
  // agent_claim / factory-claim and zero orchestration/CLI-help pointers.
  assert.ok(ROLE_PROMPTS.supervisor.includes("## 1. Role & Core Goal"), "the supervisor contract opens with the 5-section header");
  assert.ok(ROLE_PROMPTS.supervisor.includes("Supervisor: sole Owner door; clarify intent, dispatch Lead, relay Verdicts/Watch/`needs_human`."), "the supervisor contract names its seat");
  for (const token of [
    "paseo-factory_supervisor_dispatch_lead",
    "supervisor_inspect_factory",
    "supervisor_read_ledger",
    "If paseo_factory MCP is absent, use the factory CLI fallback via factory --help.",
  ]) {
    assert.ok(ROLE_PROMPTS.supervisor.includes(token), `ROLE_PROMPTS.supervisor names \`${token}\``);
  }
  assert.ok(
    ROLE_PROMPTS.supervisor.includes(
      "Fire-and-End-Turn Law: After `supervisor_dispatch_lead`, end turn and wait for `lead_report_to_supervisor`/`needs_human`; never `sleep`, poll, decompose, or edit product code.",
    ),
    "ROLE_PROMPTS.supervisor states the Fire-and-End-Turn law",
  );
  for (const forbidden of ["contract --task", "factory contract", "factory run", "run <task>", "lead dispatch --workspace", "accept <task> --attempt"]) {
    assert.ok(!ROLE_PROMPTS.supervisor.includes(forbidden), `ROLE_PROMPTS.supervisor omits \`${forbidden}\``);
  }
  for (const storeTerm of [
    "Store Release",
    "Store release",
    "Store notebook",
    "Console handoff guide",
    "CONSOLE_GUIDE.md",
    "storeRelease",
    "supervisor_record_store_note",
    "lead_store_release",
    "lead_record_store_note",
    "day0-store-init",
  ]) {
    assert.ok(!ROLE_PROMPTS.supervisor.includes(storeTerm), `shared Pi supervisor APPEND_SYSTEM.md omits \`${storeTerm}\``);
    assert.ok(!ROLE_PROMPTS.lead.includes(storeTerm), `shared Pi lead APPEND_SYSTEM.md omits \`${storeTerm}\``);
    assert.ok(!ROLE_PROMPTS.agent.includes(storeTerm), `shared Pi agent APPEND_SYSTEM.md omits \`${storeTerm}\``);
  }
  for (const token of [
    "paseo-factory_lead_set_contract",
    "paseo-factory_lead_dispatch_agent",
    "paseo-factory_lead_read_ledger",
    "lead_merge",
    "paseo-factory_lead_report_to_supervisor",
    "Seat write fence",
    "If paseo_factory MCP is absent, use the factory CLI fallback via factory --help.",
  ]) {
    assert.ok(ROLE_PROMPTS.lead.includes(token), `ROLE_PROMPTS.lead names \`${token}\``);
  }
  for (const forbidden of ["contract --task", "run <task>", "accept <task> --attempt", "lead_create_worktree"]) {
    assert.ok(!ROLE_PROMPTS.lead.includes(forbidden), `ROLE_PROMPTS.lead omits \`${forbidden}\``);
  }
  assert.ok(ROLE_PROMPTS.agent.includes("factory-claim"), "the working agent's vocabulary includes factory-claim");
  assert.ok(!ROLE_PROMPTS.agent.includes("factory --home"), "orchestration commands are withheld from the working agent");
  assert.ok(!ROLE_PROMPTS.agent.includes("factory --help"), "Factory CLI fallback pointer is withheld from the working agent");
  for (const dispOnly of ["read-only-disposition-fence", "--runInBand", "strongest evidence-backed weakness", "alternatives considered"]) {
    assert.ok(!ROLE_PROMPTS.agent.includes(dispOnly), `shared Pi agent APPEND_SYSTEM.md stays disposition-neutral (omits \`${dispOnly}\`)`);
  }

  // lead, agent, and headless stay strictly stripped of the operator's
  // prompts and skills — only Supervisor keeps 100% command parity.
  for (const role of ["lead", "agent", "headless"] as const) {
    const home = provisionPiAgentHome({ stateDir, role, sourceAgentDir: source });
    for (const name of ["prompts", "skills"]) {
      assert.ok(!existsSync(join(home, name)), `${name} stays stripped from ${role}`);
    }
  }

  // The tool-less headless pass never carries an APPEND_SYSTEM.md — not the
  // role default, not even an explicitly provided one.
  const headlessHome = provisionPiAgentHome({ stateDir, role: "headless", sourceAgentDir: source });
  assert.ok(!existsSync(join(headlessHome, "APPEND_SYSTEM.md")), "headless never carries APPEND_SYSTEM.md");
  const explicitHeadless = provisionPiAgentHome({
    stateDir: join(dir, "state-explicit"),
    role: "headless",
    sourceAgentDir: source,
    appendSystemPrompt: "# should not land\n",
  });
  assert.ok(!existsSync(join(explicitHeadless, "APPEND_SYSTEM.md")), "an explicit appendSystemPrompt never lands for headless either");
});

test("appendSystemPrompt overrides the role default; an empty override writes nothing (v0.0.20, ADR 0013)", (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  const stateDir = join(dir, "factory-state");

  const home = provisionPiAgentHome({
    stateDir,
    role: "lead",
    sourceAgentDir: source,
    appendSystemPrompt: "# Custom lead brief\n",
  });
  assert.equal(readFileSync(join(home, "APPEND_SYSTEM.md"), "utf8"), "# Custom lead brief\n", "the override lands verbatim");

  const empty = provisionPiAgentHome({
    stateDir: join(dir, "state-empty"),
    role: "agent",
    sourceAgentDir: source,
    appendSystemPrompt: "",
  });
  assert.ok(!existsSync(join(empty, "APPEND_SYSTEM.md")), "an empty appendSystemPrompt writes no file");
});

test("each role gets its skills policy: lead and agent filtered to role skills, supervisor unfiltered, headless fully denied (v0.0.16, ADR 0011)", (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  const stateDir = join(dir, "factory-state");

  // The working agent sees only its three core skills, pinned under the
  // passed catalog root — the default deployment's `~` form resolves to the
  // same place at session time.
  const catalogRoot = join(dir, "catalog", "skills");
  const agentHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    sourceAgentDir: source,
    agentsSkillsDir: catalogRoot,
  });
  const agentSettings = JSON.parse(readFileSync(join(agentHome, "settings.json"), "utf8"));
  assert.deepEqual(agentSettings.skills, ["!*", `+${join(catalogRoot, "tdd")}`, `+${join(catalogRoot, "diagnosing-bugs")}`, `+${join(catalogRoot, "codebase-design")}`, `+${join(catalogRoot, "frontend-design")}`, `+${join(catalogRoot, "web-design-guidelines")}`, `+${join(catalogRoot, "code-review")}`, `+${join(catalogRoot, "grilling")}`, `+${join(catalogRoot, "domain-modeling")}`, `+${join(catalogRoot, "grill-with-docs")}`, `+${join(catalogRoot, "research")}`, `+${join(catalogRoot, "factory")}`]);
  assert.deepEqual(agentSettings.extensions, ["-builtin:llama.cpp", "-builtin:codemode", "-builtin:tool-search"]);
  assert.ok(!agentSettings.extensions.includes("-builtin:mcp"), "agent keeps builtin:mcp enabled");
  assert.ok(existsSync(join(agentHome, "mcp.json")), "the agent still gets the sanitized mcp.json");
  assert.ok(lstatSync(join(agentHome, "auth.json")).isSymbolicLink(), "the agent still shares auth");

  // Lead sees only its three core role skills (`codebase-design`, `domain-modeling`, `tdd`).
  const leadHome = provisionPiAgentHome({
    stateDir,
    role: "lead",
    sourceAgentDir: source,
    agentsSkillsDir: catalogRoot,
  });
  const leadSettings = JSON.parse(readFileSync(join(leadHome, "settings.json"), "utf8"));
  assert.deepEqual(leadSettings.skills, [
    "!*",
    `+${join(catalogRoot, "codebase-design")}`,
    `+${join(catalogRoot, "domain-modeling")}`,
    `+${join(catalogRoot, "tdd")}`,
  ]);
  assert.deepEqual(leadSettings.extensions, ["-builtin:llama.cpp", "-builtin:codemode", "-builtin:tool-search"]);
  assert.ok(!leadSettings.extensions.includes("-builtin:mcp"), "lead keeps builtin:mcp enabled");

  // Supervisor alone leaves "skills" out entirely so pi auto-discovers all of ~/.agents/skills.
  const supHome = provisionPiAgentHome({ stateDir, role: "supervisor", sourceAgentDir: source });
  const supSettings = JSON.parse(readFileSync(join(supHome, "settings.json"), "utf8"));
  assert.ok(!("skills" in supSettings), "supervisor keeps skills unfiltered for ~/.agents/skills auto-discovery");
  assert.deepEqual(supSettings.extensions, ["-builtin:llama.cpp", "-builtin:codemode", "-builtin:tool-search"]);
  assert.ok(!supSettings.extensions.includes("-builtin:mcp"), "supervisor keeps builtin:mcp enabled");

  // The tool-less headless pass denies every skill and every interactive
  // builtin extension, and never sees an mcp.json — but still shares sessions.
  const headlessHome = provisionPiAgentHome({ stateDir, role: "headless", sourceAgentDir: source });
  const headlessSettings = JSON.parse(readFileSync(join(headlessHome, "settings.json"), "utf8"));
  assert.deepEqual(headlessSettings.skills, ["!*"]);
  assert.deepEqual(headlessSettings.extensions, [
    "-builtin:llama.cpp",
    "-builtin:mcp",
    "-builtin:codemode",
    "-builtin:tool-search",
  ]);
  assert.ok(!existsSync(join(headlessHome, "mcp.json")), "the tool-less headless pass never sees an mcp.json");
  assert.ok(lstatSync(join(headlessHome, "sessions")).isSymbolicLink(), "headless still shares sessions");
});

test("provisioning is idempotent and re-synchronizes mcp.json on every call (v0.0.16, ADR 0011)", (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  const stateDir = join(dir, "factory-state");

  const first = provisionPiAgentHome({ stateDir, role: "supervisor", sourceAgentDir: source });
  assert.deepEqual(readdirSync(first).sort(), [
    "APPEND_SYSTEM.md",
    "auth.json",
    "mcp-oauth",
    "mcp.json",
    "models-store.json",
    "models.json",
    "prompts",
    "sessions",
    "settings.json",
    "skills",
  ], "the harness home holds exactly the generated files and shared-state links — no strays");
  const authLink = join(first, "auth.json");
  const linkInoBefore = lstatSync(authLink).ino;
  const settingsBefore = readFileSync(join(first, "settings.json"), "utf8");
  const appendBefore = readFileSync(join(first, "APPEND_SYSTEM.md"), "utf8");

  const second = provisionPiAgentHome({ stateDir, role: "supervisor", sourceAgentDir: source });

  assert.equal(second, first, "a second call finds the same home");
  assert.ok(lstatSync(authLink).isSymbolicLink(), "the symlink survives a re-provision");
  assert.equal(realpathSync(authLink), realpathSync(join(source, "auth.json")));
  assert.equal(lstatSync(authLink).ino, linkInoBefore, "an already-correct symlink is left untouched, never re-made or duplicated");
  assert.equal(readFileSync(join(second, "settings.json"), "utf8"), settingsBefore, "settings.json is byte-stable across calls");
  assert.equal(readFileSync(join(second, "APPEND_SYSTEM.md"), "utf8"), appendBefore, "APPEND_SYSTEM.md is rewritten to the same bytes");
  // The sweep retires the command links and they re-link to the same
  // targets — one prompts, one skills, never duplicated (the readdir
  // deepEqual above proves the exact entry set on every call).
  for (const name of ["prompts", "skills"]) {
    const link = join(second, name);
    assert.ok(lstatSync(link).isSymbolicLink(), `${name} is re-linked as a symlink`);
    assert.equal(realpathSync(link), realpathSync(join(source, name)), `${name} re-links to the same source target`);
  }

  // Operator edits the global mcp.json — the next provision call propagates them.
  writeFileSync(
    join(source, "mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          "legacy-http": { url: "https://x", auth: "oauth" }, // still stripped
          added: { command: "node", args: ["server.js"] }, // newly added
        },
      },
      null,
      2,
    ),
  );
  provisionPiAgentHome({ stateDir, role: "supervisor", sourceAgentDir: source });
  assert.deepEqual(JSON.parse(readFileSync(join(second, "mcp.json"), "utf8")), {
    mcpServers: {
      paseo_factory: {
        command: process.execPath,
        args: [join(stateDir, "bin", "bridge.mjs"), "--role", "supervisor", "--state-dir", stateDir],
        exposure: "direct",
        timeout: 600,
      },
    },
  });

  // Operator deletes the global mcp.json — the stale operator entries retire while paseo_factory stays wired.
  rmSync(join(source, "mcp.json"));
  provisionPiAgentHome({ stateDir, role: "supervisor", sourceAgentDir: source });
  assert.deepEqual(JSON.parse(readFileSync(join(second, "mcp.json"), "utf8")), {
    mcpServers: {
      paseo_factory: {
        command: process.execPath,
        args: [join(stateDir, "bin", "bridge.mjs"), "--role", "supervisor", "--state-dir", stateDir],
        exposure: "direct",
        timeout: 600,
      },
    },
  });
});

test("optional sources stay optional: absent stores are not linked, sessions are ensured, junk defaults dropped (v0.0.16, ADR 0011)", (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const source = join(dir, "pi-home", ".pi", "agent");
  mkdirSync(source, { recursive: true });
  // Only a settings.json — no auth, no models, no OAuth stores, no mcp.json, no sessions/.
  writeFileSync(
    join(source, "settings.json"),
    JSON.stringify({
      defaultProvider: 42, // non-string — dropped
      defaultModel: "glm-5.3",
      defaultThinkingLevel: null, // non-string — dropped
      packages: ["npm:context-mode"],
    }),
  );
  const stateDir = join(dir, "factory-state");

  const home = provisionPiAgentHome({ stateDir, role: "lead", sourceAgentDir: source });

  const settings = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
  assert.deepEqual(settings, {
    defaultModel: "glm-5.3",
    packages: [],
    extensions: ["-builtin:llama.cpp", "-builtin:codemode", "-builtin:tool-search"],
    quietStartup: true,
    defaultProjectTrust: "never",
    defaultTools: ["read", "bash", "grep", "find", "ls"],
    skills: [
      "!*",
      "+~/.agents/skills/codebase-design",
      "+~/.agents/skills/domain-modeling",
      "+~/.agents/skills/tdd",
    ],
  });
  for (const absent of ["auth.json", "models.json", "models-store.json", "mcp-oauth", "mcp-oauth.json", "oauth", "credentials"]) {
    assert.ok(!existsSync(join(home, absent)), `${absent} is not invented when the source has none`);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")), {
    mcpServers: {
      paseo_factory: {
        command: process.execPath,
        args: [join(stateDir, "bin", "bridge.mjs"), "--role", "lead", "--state-dir", stateDir],
        exposure: "direct",
        timeout: 600,
      },
    },
  });
  // sessions/ was absent in a writable source — it is ensured there and linked here.
  assert.ok(existsSync(join(source, "sessions")), "the source sessions dir is ensured");
  assert.ok(lstatSync(join(home, "sessions")).isSymbolicLink(), "and the role home links to it");
  assert.equal(realpathSync(join(home, "sessions")), realpathSync(join(source, "sessions")));

  // An invalid (or mcpServers-less) source mcp.json still yields only the managed paseo_factory server.
  writeFileSync(join(source, "mcp.json"), "{ not json");
  provisionPiAgentHome({ stateDir, role: "lead", sourceAgentDir: source });
  assert.deepEqual(JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")), {
    mcpServers: {
      paseo_factory: {
        command: process.execPath,
        args: [join(stateDir, "bin", "bridge.mjs"), "--role", "lead", "--state-dir", stateDir],
        exposure: "direct",
        timeout: 600,
      },
    },
  });
  writeFileSync(join(source, "mcp.json"), JSON.stringify({ somethingElse: true }));
  provisionPiAgentHome({ stateDir, role: "lead", sourceAgentDir: source });
  assert.deepEqual(JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")), {
    mcpServers: {
      paseo_factory: {
        command: process.execPath,
        args: [join(stateDir, "bin", "bridge.mjs"), "--role", "lead", "--state-dir", stateDir],
        exposure: "direct",
        timeout: 600,
      },
    },
  });
});

test("defaults resolve against the runtime home: <home>/.pi/agent and <home>/.agents/skills (v0.0.16, ADR 0011)", (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const fakeHome = join(dir, "fake-home");
  seedPiAgent(join(fakeHome, ".pi", "agent"));
  mkdirSync(join(fakeHome, ".agents", "skills"), { recursive: true });
  const stateDir = join(dir, "factory-state");

  const previousHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const roleHome = provisionPiAgentHome({ stateDir, role: "agent" });
    assert.equal(roleHome, join(stateDir, "pi-agent", "agent"));
    assert.ok(lstatSync(join(roleHome, "auth.json")).isSymbolicLink(), "auth links from <home>/.pi/agent");
    assert.equal(realpathSync(join(roleHome, "auth.json")), realpathSync(join(fakeHome, ".pi", "agent", "auth.json")));
    const settings = JSON.parse(readFileSync(join(roleHome, "settings.json"), "utf8"));
    assert.deepEqual(settings.skills, ["!*", "+~/.agents/skills/tdd", "+~/.agents/skills/diagnosing-bugs", "+~/.agents/skills/codebase-design", "+~/.agents/skills/frontend-design", "+~/.agents/skills/web-design-guidelines", "+~/.agents/skills/code-review", "+~/.agents/skills/grilling", "+~/.agents/skills/domain-modeling", "+~/.agents/skills/grill-with-docs", "+~/.agents/skills/research", "+~/.agents/skills/factory"]);
  } finally {
    process.env.HOME = previousHome;
  }
});

test("an unwritable source home skips the sessions link instead of failing the seat (v0.0.16, ADR 0011)", (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const source = join(dir, "pi-home", ".pi", "agent");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "settings.json"), JSON.stringify({ defaultModel: "glm-5.3" }));
  const stateDir = join(dir, "factory-state");

  chmodSync(source, 0o555);
  try {
    const roleHome = provisionPiAgentHome({ stateDir, role: "agent", sourceAgentDir: source });
    assert.ok(existsSync(join(roleHome, "settings.json")), "provisioning still completes");
    assert.ok(!existsSync(join(roleHome, "sessions")), "the sessions link is skipped when it cannot be ensured");
  } finally {
    chmodSync(source, 0o755);
  }
});

test("provisioning retires pre-isolation contamination left in the harness home (v0.0.16, ADR 0011)", (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  const stateDir = join(dir, "factory-state");
  const roleHome = join(stateDir, "pi-agent", "agent");
  mkdirSync(join(roleHome, "skills"), { recursive: true });
  writeFileSync(join(roleHome, "skills", "personal.md"), "# personal\n");
  writeFileSync(join(roleHome, "APPEND_SYSTEM.md"), "# Auto-Delegation Rules\n");

  const home = provisionPiAgentHome({ stateDir, role: "agent", sourceAgentDir: source });

  assert.equal(home, roleHome);
  assert.ok(!existsSync(join(roleHome, "skills")), "a leftover skills/ dir is retired");
  assert.equal(
    readFileSync(join(roleHome, "APPEND_SYSTEM.md"), "utf8"),
    ROLE_PROMPTS.agent,
    "a leftover operator APPEND_SYSTEM.md is replaced by the managed role contract (v0.0.20, ADR 0013)",
  );
});

// ---- the v0.0.38 idempotent symlink provisioning (ADR 0026 §1) -------------------------------

test("v0.0.38 (ADR 0026 §1): an already-correct symlink is left untouched (ino/mtime stable); a wrong one is fixed", (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  const stateDir = join(dir, "factory-state");

  // First provision makes the links: the shared-state links (auth.json) and,
  // for supervisor, the operator-command links (prompts, skills) the
  // forbidden-name sweep would previously churn on EVERY call.
  const first = provisionPiAgentHome({ stateDir, role: "supervisor", sourceAgentDir: source });
  const watched = ["auth.json", "prompts", "skills"].map((name) => join(first, name));
  const before = watched.map((path) => {
    const stat = lstatSync(path);
    assert.ok(stat.isSymbolicLink(), `${path} starts as a symlink`);
    return { ino: stat.ino, mtimeMs: stat.mtimeMs };
  });

  // A re-provision leaves every already-correct link byte-for-byte the same
  // entry: same inode, same mtime — no remove/recreate race window.
  const second = provisionPiAgentHome({ stateDir, role: "supervisor", sourceAgentDir: source });
  assert.equal(second, first);
  watched.forEach((path, i) => {
    const stat = lstatSync(path);
    assert.equal(stat.ino, before[i]!.ino, `${path}: the symlink entry is untouched, never re-made`);
    assert.equal(stat.mtimeMs, before[i]!.mtimeMs, `${path}: the symlink's mtime is stable across a re-provision`);
    assert.equal(realpathSync(path), realpathSync(join(source, ["auth.json", "prompts", "skills"][i]!)), `${path} still points at the source home`);
  });

  // A WRONG link is still fixed: retitle prompts at a stray directory and
  // re-provision — the sweep retires it and re-links the expected source.
  const stray = join(dir, "stray-target");
  mkdirSync(stray, { recursive: true });
  rmSync(join(second, "prompts"));
  symlinkSync(stray, join(second, "prompts"));
  // Filesystems may immediately reuse a removed symlink inode. Verify the
  // wrong-target fixture directly rather than depending on allocation policy.
  assert.equal(realpathSync(join(second, "prompts")), realpathSync(stray), "the tampered link points at the stray target");
  provisionPiAgentHome({ stateDir, role: "supervisor", sourceAgentDir: source });
  assert.equal(realpathSync(join(second, "prompts")), realpathSync(join(source, "prompts")), "a wrong link is re-linked to the expected source");
  assert.ok(lstatSync(join(second, "prompts")).isSymbolicLink(), "repair restores a symlink");

  // Contamination still retires: a regular directory named "skills" (not a
  // link) is swept and re-linked — the sweep keeps its teeth.
  rmSync(join(second, "skills"));
  mkdirSync(join(second, "skills"));
  writeFileSync(join(second, "skills", "evil.txt"), "contamination\n");
  provisionPiAgentHome({ stateDir, role: "supervisor", sourceAgentDir: source });
  assert.ok(lstatSync(join(second, "skills")).isSymbolicLink(), "a non-link skills directory is replaced by the expected symlink");
  assert.equal(realpathSync(join(second, "skills")), realpathSync(join(source, "skills")));
  assert.equal(existsSync(join(second, "skills", "evil.txt")), false, "the swept directory's contents are gone");
});

test("syncMcpJson injects zai-vision from auth.json zai.key (overriding stale keys) and exa from web-search.json with exposure: direct", async (t) => {
  const dir = makeTempDir("pi-home-test-");
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  const stateDir = join(dir, "factory-state");

  writeFileSync(
    join(source, "auth.json"),
    JSON.stringify({ zai: { type: "api_key", key: "zai-fresh-key-999" } }),
  );
  writeFileSync(
    join(dir, "pi-home", ".pi", "web-search.json"),
    JSON.stringify({ exaApiKey: "exa-key-123" }),
  );
  writeFileSync(
    join(source, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
        "zai-vision": {
          command: "npx",
          args: ["-y", "@z_ai/mcp-server"],
          env: { Z_AI_API_KEY: "stale-old-key", Z_AI_MODE: "ZAI" },
        },
      },
    }),
  );

  const { resolvePeerHelperMcpPartitions } = await import("../src/helper-mcp-sync.ts");
  const agentHome = provisionPiAgentHome({ stateDir, role: "agent", sourceAgentDir: source });
  const mcp = JSON.parse(readFileSync(join(agentHome, "mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers["zai-vision"], {
    command: "npx",
    args: ["-y", "@z_ai/mcp-server"],
    env: { Z_AI_API_KEY: "zai-fresh-key-999", Z_AI_MODE: "ZAI" },
    exposure: "direct",
    lifecycle: "lazy",
    timeout: 300,
  });
  assert.equal(mcp.mcpServers.exa, undefined);
  assert.equal(mcp.mcpServers.context7, undefined);
  assert.equal(mcp.mcpServers.paseo_helper_codemode.exposure, "direct");
  assert.equal(mcp.mcpServers.paseo_helper_codemode.lifecycle, "lazy");
  const partitions = resolvePeerHelperMcpPartitions({
    stateDir,
    userHome: join(dir, "pi-home"),
    piAgentDir: source,
    piOnly: true,
    role: "agent",
    pi: true,
  });
  assert.equal(partitions.wrapped.exa?.url, "https://mcp.exa.ai/mcp?exaApiKey=exa-key-123");
});

test("headless settings override operator high thinking without changing interactive defaults", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  writeFileSync(join(source, "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }));
  const stateDir = join(dir, "state");
  for (const role of ["headless", "lead", "supervisor", "agent"] as const) {
    const home = provisionPiAgentHome({ stateDir, role, sourceAgentDir: source });
    assert.equal(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).defaultThinkingLevel, role === "headless" ? "off" : "high");
  }
});

test("coordination homes isolate MCP servers and every role sets the bridge timeout", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  writeFileSync(join(source, "auth.json"), JSON.stringify({ zai: { key: "test-key" } }));
  writeFileSync(join(source, "mcp.json"), JSON.stringify({ mcpServers: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] } } }));
  for (const role of ["supervisor", "lead", "agent"] as const) {
    const home = provisionPiAgentHome({ stateDir: join(dir, "state"), role, sourceAgentDir: source });
    const { mcpServers } = JSON.parse(readFileSync(join(home, "mcp.json"), "utf8"));
    assert.equal(mcpServers.paseo_factory.timeout, 600);
    if (role === "agent") {
      assert.equal(mcpServers["zai-vision"].timeout, 300);
      assert.ok(mcpServers.paseo_helper_codemode);
      assert.equal(mcpServers.context7, undefined);
    } else {
      assert.deepEqual(Object.keys(mcpServers), ["paseo_factory"]);
    }
  }
});

test("Peer merges harness MCP aliases, honors disabled sources and starts helpers lazily", (t) => {
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state"), source = join(userHome, ".pi/agent");
  mkdirSync(source, { recursive: true }); mkdirSync(join(userHome, ".gemini/config"), { recursive: true });
  writeFileSync(join(source, "mcp.json"), JSON.stringify({ mcpServers: {
    "chrome-devtools": { command: "npx", args: ["-y", "chrome-devtools-mcp"] },
    "zai-vision": { command: "npx", args: ["-y", "@z_ai/mcp-server"], env: { Z_AI_API_KEY: "valid" } },
  } }));
  writeFileSync(join(userHome, ".gemini/config/mcp_config.json"), JSON.stringify({ mcpServers: {
    "chrome-devtools-mcp": { command: "npx", args: ["chrome-devtools-mcp"] },
    "zai-mcp-server": { command: "npx", args: ["@z_ai/mcp-server"], env: { Z_AI_API_KEY: "" } },
    StitchMCP: { serverUrl: "https://example.invalid/mcp", disabled: true },
  } }));
  const home = provisionPiAgentHome({ stateDir, role: "agent", sourceAgentDir: source, helperMcpSources: { userHome } });
  const servers = JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")).mcpServers;
  assert.deepEqual(Object.keys(servers).sort(), ["chrome-devtools-mcp", "paseo_factory", "zai-vision"]);
  assert.equal(servers["zai-vision"].env.Z_AI_API_KEY, "valid");
  assert.equal(servers["zai-vision"].timeout, 300);
  assert.equal(servers["chrome-devtools-mcp"].lifecycle, "lazy");
  assert.equal(servers.paseo_factory.lifecycle, undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).skills,
    ["!*", "+~/.agents/skills/tdd", "+~/.agents/skills/diagnosing-bugs", "+~/.agents/skills/codebase-design", "+~/.agents/skills/frontend-design", "+~/.agents/skills/web-design-guidelines", "+~/.agents/skills/code-review", "+~/.agents/skills/grilling", "+~/.agents/skills/domain-modeling", "+~/.agents/skills/grill-with-docs", "+~/.agents/skills/research", "+~/.agents/skills/factory"]);
  for (const role of ["supervisor", "lead"] as const) {
    const seatHome = provisionPiAgentHome({ stateDir, role, sourceAgentDir: source, helperMcpSources: { userHome } });
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(seatHome, "mcp.json"), "utf8")).mcpServers), ["paseo_factory"]);
  }
});

test("OAuth sync keeps host tokens read-only without refreshing, refreshes Factory-owned grants, and strips Peer refreshToken", async (t) => {
  const { createServer } = await import("node:http");
  const { syncHelperMcps, saveFactoryOAuthBundle, helperOAuthPath, resolveRoleScopedMcpServers, resolvePeerHelperMcpPartitions } = await import("../src/helper-mcp-sync.ts");
  const { statSync } = await import("node:fs");
  const dir = makeTempDir(); disposeDir(t, dir);
  let refreshBody = "";
  let refreshCalls = 0;
  const server = createServer(async (req, res) => {
    refreshCalls++;
    for await (const chunk of req) refreshBody += chunk;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ access_token: "refreshed-token", refresh_token: "rotated-refresh", expires_in: 3600 }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`, url = `${origin}/mcp`;
  const userHome = join(dir, "user"), stateDir = join(dir, "state"), pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true }); mkdirSync(join(userHome, ".gemini/antigravity"), { recursive: true });
  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { supabase: { url } } }));
  const agPath = join(userHome, ".gemini/antigravity/mcp_oauth_tokens.json");
  writeFileSync(agPath, JSON.stringify({ [url]: { client_id: "host-client", token_url: `${origin}/token`, token: { access_token: "ag-token", refresh_token: "ag-refresh", expiry: new Date(Date.now() + 60000).toISOString() } } }));
  const piToken = helperOAuthPath(pi, "supabase"); mkdirSync(join(piToken, ".."), { recursive: true });
  writeFileSync(piToken, JSON.stringify({ serverUrl: url, tokens: { accessToken: "old-pi", expiresAt: 1 } }));
  const options = { stateDir, userHome };
  const originalAg = readFileSync(agPath, "utf8"), originalPi = readFileSync(piToken, "utf8");
  // Upgrade the old whole-directory symlink without writing through it.
  mkdirSync(join(stateDir, "pi-agent/agent"), { recursive: true });
  symlinkSync(join(pi, "mcp-oauth"), join(stateDir, "pi-agent/agent/mcp-oauth"));

  // Borrowed host tokens are used read-only and NEVER refreshed remotely.
  const hostResult = await syncHelperMcps(options);
  assert.equal(refreshCalls, 0, "borrowed host token must never trigger remote refresh");
  assert.equal(hostResult.servers.find(s => s.name === "supabase")?.status, "connected");
  assert.equal(hostResult.servers.find(s => s.name === "supabase")?.authMode, "host_readonly");
  const peerTokenPath = helperOAuthPath(join(stateDir, "pi-agent/agent"), "supabase");
  assert.equal(existsSync(peerTokenPath), false, "wrapped Helper MCPs must not materialize Peer OAuth tokens");
  assert.equal(readFileSync(agPath, "utf8"), originalAg);
  assert.equal(readFileSync(piToken, "utf8"), originalPi);
  assert.equal(lstatSync(join(stateDir, "pi-agent/agent/mcp-oauth")).isSymbolicLink(), false);

  // Factory-owned grant takes precedence over host tokens and refreshes when near expiry, while staying host-only (never materialized to Peer).
  await saveFactoryOAuthBundle({ ...options, probe: false }, "supabase", {
    serverUrl: url,
    tokenUrl: `${origin}/token`,
    clientInfo: { clientId: "factory-client" },
    tokens: { accessToken: "factory-expiring", refreshToken: "factory-refresh", expiresAt: Math.floor(Date.now() / 1000) + 60 },
  });
  const factoryResult = await syncHelperMcps(options);
  assert.equal(refreshCalls, 1);
  assert.match(refreshBody, /refresh_token=factory-refresh/);
  assert.equal(factoryResult.servers.find(s => s.name === "supabase")?.status, "connected");
  assert.equal(factoryResult.servers.find(s => s.name === "supabase")?.authMode, "factory_oauth");
  assert.equal(existsSync(peerTokenPath), false, "wrapped Factory OAuth remains host-only");
  const aggregate = JSON.parse(readFileSync(join(stateDir, "helper-mcp-oauth.json"), "utf8"));
  assert.equal(aggregate.supabase.origin, "factory");
  assert.equal(aggregate.supabase.tokens.refreshToken, "rotated-refresh");

  const sourceConfig = JSON.parse(readFileSync(join(pi, "mcp.json"), "utf8"));
  sourceConfig.mcpServers.supabase.headers = { authorization: "Bearer stale" };
  writeFileSync(join(pi, "mcp.json"), JSON.stringify(sourceConfig));
  const config = resolveRoleScopedMcpServers({ ...options, role: "agent" }) as any;
  assert.ok(config.paseo_helper_codemode);
  assert.equal(config.supabase, undefined);
  assert.deepEqual(resolvePeerHelperMcpPartitions({ ...options, role: "agent" }).wrapped.supabase?.headers, {
    Authorization: "Bearer refreshed-token",
  });
  assert.deepEqual(resolveRoleScopedMcpServers({ ...options, role: "lead" }), {});
  const home = provisionPiAgentHome({ stateDir, role: "agent", sourceAgentDir: pi, helperMcpSources: { userHome } });
  assert.equal(lstatSync(join(home, "mcp-oauth")).isSymbolicLink(), false);
  assert.equal(readFileSync(agPath, "utf8"), originalAg);
  assert.equal(readFileSync(piToken, "utf8"), originalPi);
});

test("Catalog prefers authenticated endpoints and detects expired OAuth despite a stale header", async (t) => {
  const { discoverHelperMcps } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state");
  mkdirSync(join(userHome, ".gemini/config"), { recursive: true }); mkdirSync(join(userHome, ".gemini/antigravity"), { recursive: true });
  mkdirSync(join(userHome, ".pi/agent"), { recursive: true });
  writeFileSync(join(userHome, ".gemini/config/mcp_config.json"), JSON.stringify({ mcpServers: {
    docs: { serverUrl: "https://docs.invalid/authenticated" },
    duplicate: { serverUrl: "https://same.invalid/mcp" },
  } }));
  writeFileSync(join(userHome, ".pi/agent/mcp.json"), JSON.stringify({ mcpServers: {
    docs: { url: "https://docs.invalid/unauthenticated" },
    same: { url: "https://same.invalid/mcp/" },
    expired: { url: "https://expired.invalid/mcp", headers: { Authorization: "Bearer old" } },
    figma: { command: "npx", args: ["framelink-figma", "--figma-api-key", "--stdio"] },
  } }));
  writeFileSync(join(userHome, ".gemini/antigravity/mcp_oauth_tokens.json"), JSON.stringify({
    "https://docs.invalid/authenticated": { token: { access_token: "valid", expiry: new Date(Date.now() + 3600000).toISOString() } },
    "https://expired.invalid/mcp": { token: { access_token: "expired", expiry: "2020-01-01T00:00:00Z" } },
  }));
  const { servers } = discoverHelperMcps({ stateDir, userHome });
  assert.equal(servers.find(s => s.name === "docs")?.url, "https://docs.invalid/authenticated");
  assert.equal(servers.filter(s => s.url?.startsWith("https://same.invalid")).length, 1);
  assert.equal(servers.find(s => s.name === "expired")?.status, "auth_expired");
  assert.equal(servers.find(s => s.name === "figma")?.status, "missing_env");
});

test("OAuth sync retains Factory-owned client metadata and refuses to overwrite a damaged store", async (t) => {
  const { syncHelperMcps, saveFactoryOAuthBundle, helperOAuthPath } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state"), pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true }); mkdirSync(join(userHome, ".gemini/antigravity"), { recursive: true });
  const url = "https://mcp.supabase.com/mcp";
  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { supabase: { url } } }));
  const ag = join(userHome, ".gemini/antigravity/mcp_oauth_tokens.json");
  writeFileSync(ag, JSON.stringify({ [url]: { token: { access_token: "host-newer", expiry: new Date(Date.now() + 7200000).toISOString() } } }));
  await saveFactoryOAuthBundle({ stateDir, userHome, probe: false }, "supabase", {
    serverUrl: url,
    clientInfo: { clientId: "registered-client", clientSecret: "registered-secret" },
    tokens: { accessToken: "factory-token", expiresAt: Math.floor(Date.now() / 1000) + 3600 },
  });
  await syncHelperMcps({ stateDir, userHome });
  const peerFile = helperOAuthPath(join(stateDir, "pi-agent/agent"), "supabase");
  assert.equal(existsSync(peerFile), false, "wrapped Helper MCP must not materialize Peer OAuth tokens");
  writeFileSync(ag, '{"unrelated":');
  await syncHelperMcps({ stateDir, userHome });
  assert.equal(readFileSync(ag, "utf8"), '{"unrelated":');
  const aggregate = join(stateDir, "helper-mcp-oauth.json");
  const managed = JSON.parse(readFileSync(aggregate, "utf8")).supabase;
  assert.equal(managed.origin, "factory");
  assert.equal(managed.clientInfo.clientId, "registered-client");
  assert.equal(managed.clientInfo.clientSecret, "registered-secret");
  writeFileSync(aggregate, '{"broken":');
  await assert.rejects(syncHelperMcps({ stateDir, userHome }));
  assert.equal(readFileSync(aggregate, "utf8"), '{"broken":');
});

test("Fresh host keys replace cached catalog credentials and prior OAuth without access is expired", async (t) => {
  const { syncHelperMcps, discoverHelperMcps, resolveRoleScopedMcpServers, resolvePeerHelperMcpPartitions } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state"), pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true }); mkdirSync(join(userHome, ".gemini/antigravity"), { recursive: true });
  const write = (key: string) => writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { exa: { command: "npx", env: { EXA_API_KEY: key } }, notion: { url: "https://notion.invalid/mcp" } } }));
  write("old-key");
  writeFileSync(join(userHome, ".gemini/antigravity/mcp_oauth_tokens.json"), JSON.stringify({ "https://notion.invalid/mcp": { client_id: "client", token: {} } }));
  await syncHelperMcps({ stateDir, userHome });
  write("new-key");
  assert.ok((resolveRoleScopedMcpServers({ stateDir, userHome, role: "agent" }) as any).paseo_helper_codemode);
  assert.equal(resolvePeerHelperMcpPartitions({ stateDir, userHome, role: "agent" }).wrapped.exa?.env?.EXA_API_KEY, "new-key");
  assert.equal(discoverHelperMcps({ stateDir, userHome }).servers.find(s => s.name === "notion")?.status, "auth_expired");
});

test("OAuth metadata never erases a working token or combines different client registrations", async (t) => {
  const { syncHelperMcps, helperOAuthPath, discoverHelperMcps, readHelperOAuth } = await import("../src/helper-mcp-sync.ts");
  const { createServer } = await import("node:http");
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state"), pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true }); mkdirSync(join(userHome, ".gemini/antigravity"), { recursive: true });
  let refreshRequests = 0;
  const server = createServer((_req, res) => { refreshRequests++; res.end('{}'); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); t.after(() => server.close());
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const ag = join(userHome, ".gemini/antigravity/mcp_oauth_tokens.json"), tokenFile = helperOAuthPath(pi, "helper");
  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { helper: { url } } }));
  mkdirSync(join(tokenFile, ".."), { recursive: true });
  writeFileSync(tokenFile, JSON.stringify({ serverUrl: url, tokens: { accessToken: "working-no-expiry" } }));
  writeFileSync(ag, JSON.stringify({ [url]: { token: {} } }));
  const first = await syncHelperMcps({ stateDir, userHome });
  assert.equal(first.servers[0].status, "connected");
  assert.equal(JSON.parse(readFileSync(tokenFile, "utf8")).tokens.accessToken, "working-no-expiry");
  // Separate state avoids retaining the non-expiring token in the aggregate.
  const otherState = join(dir, "other-state");
  writeFileSync(tokenFile, JSON.stringify({ serverUrl: url, clientInfo: { clientId: "client-B", clientSecret: "secret-B" }, tokenUrl: `http://127.0.0.1:${address.port}/token`, tokens: { accessToken: "old-B", refreshToken: "refresh-B", expiresAt: 1 } }));
  writeFileSync(ag, JSON.stringify({ [url]: { client_id: "client-A", token: { access_token: "newer-A", expiry: "2020-01-01T00:00:00Z" } } }));
  const result = await syncHelperMcps({ stateDir: otherState, userHome });
  assert.equal(result.servers[0].status, "auth_expired");
  assert.equal(refreshRequests, 0);
  assert.equal(existsSync(helperOAuthPath(join(otherState, "pi-agent/agent"), "helper")), false);
  const resolvedHost = readHelperOAuth({ stateDir: otherState, userHome }, discoverHelperMcps({ stateDir: otherState, userHome }).servers).helper;
  assert.ok(resolvedHost);
  assert.equal(JSON.parse(readFileSync(tokenFile, "utf8")).clientInfo.clientId, "client-B");
  assert.equal(resolvedHost.clientInfo?.clientId, "client-A");
  assert.equal(resolvedHost.clientInfo?.clientSecret, undefined);
  assert.equal(resolvedHost.tokens.refreshToken, undefined);
});

test("Helper discovery opts in Pi starters while external-only hosts remain local through sync", async (t) => {
  const { discoverHelperMcps, syncHelperMcps, setHelperMcpEnabled, renderHelperMcpRoster } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state"), pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true }); mkdirSync(join(userHome, ".gemini/config"), { recursive: true });
  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: {
    context7: { command: process.execPath }, stopped: { command: process.execPath, disabled: true },
  } }));
  writeFileSync(join(pi, "auth.json"), JSON.stringify({ zai: { key: "test-key" } }));
  writeFileSync(join(pi, "web-search.json"), JSON.stringify({ exaApiKey: "test-exa" }));
  writeFileSync(join(userHome, ".gemini/config/mcp_config.json"), JSON.stringify({ mcpServers: {
    personal: { command: process.execPath }, exa: { url: "https://mcp.exa.ai/mcp" }, "zai-mcp-server": { command: "npx", args: ["@z_ai/mcp-server"] },
  } }));
  writeFileSync(join(userHome, ".claude.json"), JSON.stringify({ mcpServers: { notion: { command: process.execPath } } }));
  const options = { stateDir, userHome };
  const catalog = discoverHelperMcps(options);
  assert.deepEqual(catalog.servers.filter(s => s.enabled).map(s => s.name), ["context7", "exa", "zai-vision"]);
  for (const server of catalog.servers) {
    assert.deepEqual(server.targetProviders, ["pi", "claude", "codex", "opencode"]);
    assert.equal(server.vaultSync, false);
  }
  assert.equal(catalog.servers.find(s => s.name === "personal")?.status, "disabled");
  assert.doesNotMatch(renderHelperMcpRoster(catalog.servers), /personal|notion|stopped/);
  // Cached discoveries from previous releases are not evidence of Owner opt-in.
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "helper-mcps.json"), JSON.stringify({ servers: catalog.servers.map(s => ({ ...s, enabled: true })) }));
  await syncHelperMcps(options);
  assert.equal(discoverHelperMcps(options).servers.find(s => s.name === "personal")?.enabled, false);
  setHelperMcpEnabled(options, "personal", true);
  setHelperMcpEnabled(options, "context7", false);
  const next = await syncHelperMcps(options);
  assert.deepEqual(next.servers.filter(s => s.enabled).map(s => s.name), ["exa", "personal", "zai-vision"]);
});

test("Peer provider targets and Vault opt-in update atomically and reprovision Pi immediately", async (t) => {
  const { setHelperMcpEnabled, resolveRoleScopedMcpServers, discoverHelperMcps, helperOAuthPath } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state"), pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true });
  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { docs: { command: process.execPath } } }));
  writeFileSync(join(userHome, ".claude.json"), JSON.stringify({ mcpServers: { remote: { url: "https://remote.invalid/mcp" } } }));
  const token = helperOAuthPath(pi, "remote"); mkdirSync(join(token, ".."), { recursive: true });
  writeFileSync(token, JSON.stringify({ serverUrl: "https://remote.invalid/mcp", tokens: { accessToken: "test-token" } }));
  const options = { stateDir, userHome };
  const home = provisionPiAgentHome({ stateDir, role: "agent", sourceAgentDir: pi, helperMcpSources: { userHome } });
  setHelperMcpEnabled(options, "docs", { targetProviders: ["claude", "opencode"], vaultSync: true });
  const scoped = (provider?: string) => Object.keys(resolveRoleScopedMcpServers({ ...options, role: "agent", provider }));
  assert.deepEqual(scoped("pi"), []);
  assert.deepEqual(scoped("codex"), []);
  assert.deepEqual(scoped("claude"), ["paseo_helper_codemode"]);
  assert.deepEqual(scoped("opencode"), ["paseo_helper_codemode"]);
  assert.deepEqual(scoped(), ["paseo_helper_codemode"]);
  const config = JSON.parse(readFileSync(join(home, "mcp.json"), "utf8"));
  assert.deepEqual(Object.keys(config.mcpServers), ["paseo_factory"]);
  setHelperMcpEnabled(options, "docs", { targetProviders: [] });
  assert.deepEqual(scoped(), []);
  assert.equal(discoverHelperMcps(options).servers.find(s => s.name === "docs")?.vaultSync, true);
  setHelperMcpEnabled(options, "remote", { enabled: true, targetProviders: ["pi", "codex"], vaultSync: false });
  assert.deepEqual(scoped("pi"), ["paseo_helper_codemode"]);
  assert.deepEqual(scoped("codex"), ["paseo_helper_codemode"]);
  assert.deepEqual(scoped("claude"), []);
  const reprovisioned = JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")).mcpServers;
  assert.ok(reprovisioned.paseo_helper_codemode);
  assert.equal(reprovisioned.remote, undefined);
  assert.equal(existsSync(helperOAuthPath(home, "remote")), false, "wrapped remote OAuth must not materialize into Peer home");
  assert.equal(readFileSync(token, "utf8"), JSON.stringify({ serverUrl: "https://remote.invalid/mcp", tokens: { accessToken: "test-token" } }));
});

test("resolveRoleScopedMcpServers delivers enabled Helper MCPs to non-pill providers such as antigravity when targetProviders is non-empty", async (t) => {
  const { setHelperMcpEnabled, resolveRoleScopedMcpServers, resolvePeerHelperMcpPartitions, ALL_HELPER_TARGET_PROVIDERS } = await import("../src/helper-mcp-sync.ts");
  assert.deepEqual(ALL_HELPER_TARGET_PROVIDERS, ["pi", "claude", "codex", "opencode"]);
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state"), pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true });
  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { docs: { command: process.execPath, args: ["--version"] } } }));
  const options = { stateDir, userHome };

  // Default targets include all 4 pills: antigravity Peer receives docs via paseo_helper_codemode, coordination seats do not
  const agyPeer = resolveRoleScopedMcpServers({ ...options, role: "agent", provider: "antigravity" }) as Record<string, { type?: string; command?: string; args?: string[] }>;
  assert.deepEqual(Object.keys(agyPeer), ["paseo_helper_codemode"]);
  assert.equal(agyPeer.paseo_helper_codemode?.type, "stdio");
  const agyDocs = resolvePeerHelperMcpPartitions({ ...options, role: "agent", provider: "antigravity" }).wrapped.docs;
  assert.equal(agyDocs?.command, process.execPath);
  assert.deepEqual(agyDocs?.args, ["--version"]);
  assert.deepEqual(resolveRoleScopedMcpServers({ ...options, role: "supervisor", provider: "antigravity" }), {});
  assert.deepEqual(resolveRoleScopedMcpServers({ ...options, role: "lead", provider: "antigravity" }), {});

  // Subset of UI target pills (non-empty) still includes non-pill providers (antigravity, copilot)
  setHelperMcpEnabled(options, "docs", { targetProviders: ["claude"] });
  assert.deepEqual(Object.keys(resolveRoleScopedMcpServers({ ...options, role: "agent", provider: "antigravity" })), ["paseo_helper_codemode"]);
  assert.deepEqual(Object.keys(resolveRoleScopedMcpServers({ ...options, role: "agent", provider: "copilot" })), ["paseo_helper_codemode"]);
  assert.deepEqual(Object.keys(resolveRoleScopedMcpServers({ ...options, role: "agent", provider: "pi" })), []);

  // Disabling all target pills (targetProviders: []) excludes non-pill providers too
  setHelperMcpEnabled(options, "docs", { targetProviders: [] });
  assert.deepEqual(resolveRoleScopedMcpServers({ ...options, role: "agent", provider: "antigravity" }), {});
});

test("Connectivity never refreshes or probes local-only MCPs and leaves host files unchanged", async (t) => {
  const { createServer } = await import("node:http");
  const { syncHelperMcps, setHelperMcpEnabled, saveFactoryOAuthBundle, helperOAuthPath } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state"), pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true }); mkdirSync(join(userHome, ".gemini/antigravity"), { recursive: true });
  const requests: string[] = [];
  const http = createServer((req, res) => {
    requests.push(req.url!); res.setHeader("content-type", "application/json");
    res.end(req.url === "/token" ? JSON.stringify({ access_token: "new", expires_in: 3600 }) : "{}");
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve)); t.after(() => http.close());
  const address = http.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const hostConfig = join(userHome, ".claude.json"), hostTokens = join(userHome, ".gemini/antigravity/mcp_oauth_tokens.json");
  writeFileSync(hostConfig, JSON.stringify({ mcpServers: { personal: { url } } }));
  writeFileSync(hostTokens, JSON.stringify({ [url]: { client_id: "client", token_url: url.replace("/mcp", "/token"), token: { access_token: "expired", refresh_token: "host-refresh", expiry: "2020-01-01T00:00:00Z" } } }));
  const before = [hostConfig, hostTokens].map(path => readFileSync(path, "utf8"));
  const options = { stateDir, userHome };
  await syncHelperMcps({ ...options, probe: true });
  assert.deepEqual(requests, []);
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "helper-mcp-oauth.json"), "utf8")), {});
  assert.equal(existsSync(helperOAuthPath(pi, "personal")), false);
  setHelperMcpEnabled(options, "personal", true);
  // Host token is expired and must NOT be refreshed by sync.
  await syncHelperMcps({ ...options, probe: true });
  assert.deepEqual(requests, []);
  // Factory-owned grant refreshes and probes normally when enabled.
  await saveFactoryOAuthBundle({ ...options, probe: false }, "personal", {
    serverUrl: url,
    tokenUrl: url.replace("/mcp", "/token"),
    clientInfo: { clientId: "factory-client" },
    tokens: { accessToken: "expired", refreshToken: "factory-refresh", expiresAt: 1 },
  });
  await syncHelperMcps({ ...options, probe: true });
  assert.deepEqual(requests, ["/token", "/mcp"]);
  assert.deepEqual([hostConfig, hostTokens].map(path => readFileSync(path, "utf8")), before);
  assert.equal(existsSync(helperOAuthPath(pi, "personal")), false);
});

test("Custom Scrum Peer homes isolate managed OAuth while preserving other host token links", async (t) => {
  const { helperOAuthPath } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), source = join(userHome, ".pi/agent"), stateDir = join(dir, "state"), roleHome = join(dir, "scrum-peer");
  mkdirSync(source, { recursive: true }); mkdirSync(roleHome, { recursive: true }); mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(source, "mcp.json"), JSON.stringify({ mcpServers: { docs: { url: "https://docs.invalid/mcp" } } }));
  const managed = helperOAuthPath(source, "docs"), unmanaged = helperOAuthPath(source, "personal");
  for (const path of [managed, unmanaged]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, '{"host":"unchanged"}'); }
  const bundle = { clientInfo: {}, serverUrl: "https://docs.invalid/mcp", tokens: { accessToken: "factory-token" } };
  writeFileSync(join(stateDir, "helper-mcp-oauth.json"), JSON.stringify({ docs: bundle }));
  symlinkSync(join(source, "mcp-oauth"), join(roleHome, "mcp-oauth"));
  const provision = () => provisionPiAgentHome({ stateDir, role: "agent", roleHome, sourceAgentDir: source, helperMcpSources: { userHome } });
  provision();
  assert.equal(lstatSync(join(roleHome, "mcp-oauth")).isSymbolicLink(), false);
  assert.equal(existsSync(helperOAuthPath(roleHome, "docs")), false, "wrapped docs OAuth must not be symlinked or materialized in Peer home");
  assert.equal(realpathSync(helperOAuthPath(roleHome, "personal")), realpathSync(unmanaged));
  provision();
  assert.equal(readFileSync(managed, "utf8"), '{"host":"unchanged"}');
  assert.equal(existsSync(helperOAuthPath(roleHome, "docs")), false);
});

test("Cached Pi provenance never opts in servers after their Pi configuration is removed", async (t) => {
  const { syncHelperMcps, discoverHelperMcps, setHelperMcpEnabled } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir(); disposeDir(t, dir);
  const userHome = join(dir, "user"), stateDir = join(dir, "state"), pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true });
  const server = { command: process.execPath };
  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { personal: server, removed: server } }));
  writeFileSync(join(userHome, ".claude.json"), JSON.stringify({ mcpServers: { personal: server } }));
  const options = { stateDir, userHome };
  await syncHelperMcps(options);
  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: {} }));
  const catalog = discoverHelperMcps(options);
  assert.equal(catalog.servers.find(s => s.name === "personal")?.enabled, false);
  assert.deepEqual(catalog.servers.find(s => s.name === "personal")?.sources, ["claude"]);
  assert.equal(catalog.servers.find(s => s.name === "removed")?.enabled, false);
  setHelperMcpEnabled(options, "removed", true);
  assert.equal(discoverHelperMcps(options).servers.find(s => s.name === "removed")?.enabled, true);
});

test('skill reconciliation retires stale impeccable directories and broken provider links while preserving other skills', async t => {
  const { ensureProviderSkillSymlinks } = await import('../src/companion-tools.ts');
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, lstatSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'retire-skills-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const dir of ['.agents/skills', '.pi/agent/skills', '.claude/skills', '.gemini/config/skills']) {
    mkdirSync(join(home, dir, 'impeccable-polish'), { recursive: true });
    writeFileSync(join(home, dir, 'impeccable-polish/SKILL.md'), 'retired');
    symlinkSync(join(home, 'missing'), join(home, dir, 'impeccable'));
  }
  mkdirSync(join(home, '.agents/skills/frontend-design'), { recursive: true });
  writeFileSync(join(home, '.agents/skills/frontend-design/SKILL.md'), 'keep');
  ensureProviderSkillSymlinks(home);
  for (const dir of ['.agents/skills', '.pi/agent/skills', '.claude/skills', '.gemini/config/skills']) {
    assert.equal(existsSync(join(home, dir, 'impeccable-polish')), false);
    assert.throws(() => lstatSync(join(home, dir, 'impeccable')), /ENOENT/);
    assert.equal(existsSync(join(home, dir, 'frontend-design/SKILL.md')), true);
  }
});

test('Open Design host MCP discovery is offline, canonical and opt-in', async t => {
  const { discoverHelperMcps, setHelperMcpEnabled } = await import('../src/helper-mcp-sync.ts');
  const dir = makeTempDir(); disposeDir(t, dir);
  const resources = join(dir, 'Open Design/Resources');
  mkdirSync(join(resources, 'app/prebundled/daemon'), { recursive: true });
  mkdirSync(join(resources, 'open-design'));
  writeFileSync(join(resources, 'app/prebundled/daemon/daemon-cli.mjs'), '');
  const before = process.env.OPEN_DESIGN_RESOURCE_ROOT; process.env.OPEN_DESIGN_RESOURCE_ROOT = join(resources, 'open-design');
  t.after(() => { if (before === undefined) delete process.env.OPEN_DESIGN_RESOURCE_ROOT; else process.env.OPEN_DESIGN_RESOURCE_ROOT = before; });
  const options = { stateDir: join(dir, 'state'), userHome: join(dir, 'user') };
  let catalog = discoverHelperMcps(options);
  const server = catalog.servers.find(s => s.name === 'open-design'); assert.ok(server);
  assert.equal(server.enabled, false); assert.equal(server.transport, 'stdio');
  assert.deepEqual(server.args, [join(resources, 'app/prebundled/daemon/daemon-cli.mjs'), 'mcp']);
  assert.equal(server.env?.ELECTRON_RUN_AS_NODE, '1');
  await setHelperMcpEnabled(options, 'open-design', true);
  mkdirSync(join(options.userHome, '.gemini/config'), { recursive: true });
  writeFileSync(join(options.userHome, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { open_design: { command: server.command, args: server.args } } }));
  catalog = discoverHelperMcps(options);
  assert.equal(catalog.servers.filter(s => /open.design/.test(s.name)).length, 1);
  assert.equal(catalog.servers.find(s => s.name === 'open-design')?.enabled, true);
});

test('Expo skills discover an OAuth helper disabled until Owner opt-in', async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { discoverHelperMcps } = await import('../src/helper-mcp-sync.ts');
  const home = mkdtempSync(join(tmpdir(), 'expo-helper-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.agents/skills/expo-overview'), { recursive: true });
  writeFileSync(join(home, '.agents/skills/expo-overview/SKILL.md'), '# Expo');
  const expo = discoverHelperMcps({ stateDir: join(home, 'state'), userHome: home }).servers.find(s => s.name === 'expo-mcp');
  assert.equal(expo?.url, 'https://mcp.expo.dev/mcp');
  assert.equal(expo?.enabled, false); assert.equal(expo?.oauthRequired, true);
});

test('configured Expo endpoint always carries its OAuth requirement', async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { discoverHelperMcps } = await import('../src/helper-mcp-sync.ts');
  const home = mkdtempSync(join(tmpdir(), 'expo-configured-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.pi/agent'), { recursive: true });
  writeFileSync(join(home, '.pi/agent/mcp.json'), JSON.stringify({ mcpServers: { expo: { url: 'https://mcp.expo.dev/mcp' } } }));
  const expo = discoverHelperMcps({ userHome: home, stateDir: join(home, 'state') }).servers.find(s => s.name === 'expo-mcp');
  assert.equal(expo?.oauthRequired, true);
});

test("Project Peer Pi homes isolate enabled packs and include one-off Contract skills", (t) => {
  const dir = makeTempDir("pi-project-skills-");
  disposeDir(t, dir);
  const source = makeFakePiAgent(dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "owner");
  const catalog = join(userHome, ".agents", "skills");
  for (const name of ["expo-router", "firebase-admin", "owner-special"]) {
    mkdirSync(join(catalog, name), { recursive: true });
    writeFileSync(join(catalog, name, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\n`);
  }
  const provision = (slug: string, packs: string[], contractSkills: string[] = []) => provisionPiAgentHome({
    stateDir, role: "agent", sourceAgentDir: source, agentsSkillsDir: catalog,
    project: { root: join(dir, slug), slug }, configuredPacks: packs, contractSkills,
    helperMcpSources: { userHome },
  });
  const a = provision("app-a", ["expo"], ["owner-special"]);
  const b = provision("app-b", ["firebase"]);
  assert.equal(a, join(stateDir, "projects", "app-a", "pi-agent", "agent"));
  assert.equal(b, join(stateDir, "projects", "app-b", "pi-agent", "agent"));
  const skills = (home: string): string[] => JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).skills;
  assert.ok(skills(a).includes(`+${join(catalog, "tdd")}`));
  assert.ok(skills(a).includes(`+${join(catalog, "expo-router")}`));
  assert.ok(skills(a).includes(`+${join(catalog, "owner-special")}`));
  assert.ok(!skills(a).includes(`+${join(catalog, "firebase-admin")}`));
  assert.ok(skills(b).includes(`+${join(catalog, "firebase-admin")}`));
  assert.ok(!skills(b).includes(`+${join(catalog, "expo-router")}`));
  assert.ok(!skills(b).includes(`+${join(catalog, "owner-special")}`));
  assert.ok(!skills(a).some(skill => skill.includes("*" ) && skill !== "!*"));
});


test("same-Project Tasks retain independent one-off Contract skills after provisioning and reopening", (t) => {
  const dir = makeTempDir("pi-task-skills-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const sourceAgentDir = makeFakePiAgent(dir);
  const project = { root: join(dir, "repo"), slug: "repo" };
  const provision = (task: string, skill: string) => provisionPiAgentHome({
    stateDir, role: "agent", project, task, sourceAgentDir, configuredPacks: [], contractSkills: [skill],
    helperMcpSources: { userHome: join(dir, "owner") },
  });
  const a = provision("task-a", "task-a-only");
  const original = readFileSync(join(a, "settings.json"), "utf8");
  const b = provision("task-b", "task-b-only");
  assert.equal(a, join(stateDir, "projects", "repo", "pi-agent", "agent", "tasks", "task-a"));
  assert.notEqual(a, b);
  provision("task-b", "task-b-only");
  assert.equal(readFileSync(join(a, "settings.json"), "utf8"), original);
  assert.ok(JSON.parse(original).skills.includes("+~/.agents/skills/task-a-only"));
  assert.ok(!JSON.parse(original).skills.includes("+~/.agents/skills/task-b-only"));
  const bSkills = JSON.parse(readFileSync(join(b, "settings.json"), "utf8")).skills;
  assert.ok(bSkills.includes("+~/.agents/skills/task-b-only"));
  assert.ok(!bSkills.includes("+~/.agents/skills/task-a-only"));
});

test("Wave 3 (Feature 8): Pi isolation scopes mcp.json by Project + Disposition + trusted repo MCP, maps repo skills with repo-wins precedence, and pins defaultProjectTrust: 'never' on untrusted .pi/mcp.json", async (t) => {
  const { setRepoMcpTrust } = await import("../src/project-settings.ts");
  const { discoverRepoMcps } = await import("../src/repo-capabilities.ts");
  const { resolvePeerHelperMcpPartitions } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir("pi-wave3-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const sourceAgentDir = join(userHome, ".pi", "agent");
  const agentsSkillsDir = join(userHome, ".agents", "skills");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sourceAgentDir, { recursive: true });
  mkdirSync(join(agentsSkillsDir, "tdd"), { recursive: true });
  writeFileSync(join(agentsSkillsDir, "tdd", "SKILL.md"), "# global tdd\n");
  writeFileSync(
    join(sourceAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        supabase: { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );

  // Project A (Supabase + repo skill + untrusted .pi/mcp.json)
  const repoA = join(dir, "repo-a");
  mkdirSync(join(repoA, "supabase"), { recursive: true });
  writeFileSync(join(repoA, "supabase", "config.toml"), "project_id = 'a'\n");
  mkdirSync(join(repoA, ".claude", "skills", "repo-only"), { recursive: true });
  writeFileSync(join(repoA, ".claude", "skills", "repo-only", "SKILL.md"), "# repo only\n");
  mkdirSync(join(repoA, ".agents", "skills", "tdd"), { recursive: true });
  writeFileSync(join(repoA, ".agents", "skills", "tdd", "SKILL.md"), "# repo tdd\n");
  mkdirSync(join(repoA, ".pi"), { recursive: true });
  writeFileSync(join(repoA, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { "pi-tool": { command: process.execPath, args: ["-e", "0"] } } }));

  // Project B (plain Python repo)
  const repoB = join(dir, "repo-b");
  mkdirSync(repoB, { recursive: true });
  writeFileSync(join(repoB, "pyproject.toml"), "[project]\nname='b'\n");

  const homeB = provisionPiAgentHome({
    stateDir,
    role: "agent",
    project: { root: repoB, slug: "proj-b" },
    task: "T-B",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome },
  });
  const mcpB = JSON.parse(readFileSync(join(homeB, "mcp.json"), "utf8"));
  assert.deepEqual(Object.keys(mcpB.mcpServers).sort(), ["paseo_factory", "paseo_helper_codemode"]);
  assert.deepEqual(
    Object.keys(resolvePeerHelperMcpPartitions({ stateDir, userHome, piAgentDir: sourceAgentDir, piOnly: true, role: "agent", projectSlug: "proj-b", projectRoot: repoB }).wrapped).sort(),
    ["exa"],
  );

  const homeScoutA = provisionPiAgentHome({
    stateDir,
    role: "agent",
    disposition: "scout",
    project: { root: repoA, slug: "proj-a" },
    task: "T-SCOUT",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome },
  });
  const scoutMcpA = JSON.parse(readFileSync(join(homeScoutA, "mcp.json"), "utf8"));
  const scoutSettingsA = JSON.parse(readFileSync(join(homeScoutA, "settings.json"), "utf8"));
  assert.deepEqual(Object.keys(scoutMcpA.mcpServers).sort(), ["paseo_factory", "paseo_helper_codemode"]);
  assert.deepEqual(
    Object.keys(resolvePeerHelperMcpPartitions({ stateDir, userHome, piAgentDir: sourceAgentDir, piOnly: true, role: "agent", disposition: "scout", projectSlug: "proj-a", projectRoot: repoA }).wrapped).sort(),
    ["exa", "supabase"],
  );
  assert.equal(scoutSettingsA.defaultProjectTrust, "never");
  assert.ok(scoutSettingsA.skills.includes(`+${join(repoA, ".claude", "skills", "repo-only")}`));
  assert.ok(scoutSettingsA.skills.includes(`+${join(repoA, ".agents", "skills", "tdd")}`));
  assert.equal(scoutSettingsA.skills.includes(`+${join(agentsSkillsDir, "tdd")}`), false);

  // Approve pi-tool -> engineer wraps it behind paseo_helper_codemode and keeps defaultProjectTrust: "never" so builtin:mcp never bypasses Code Mode
  const [piTool] = discoverRepoMcps(repoA);
  setRepoMcpTrust(stateDir, "proj-a", "pi-tool", { sha256: piTool!.sha256, sourceFile: ".pi/mcp.json" });
  const homeEngA = provisionPiAgentHome({
    stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: repoA, slug: "proj-a" },
    task: "T-ENG",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome },
  });
  const engMcpA = JSON.parse(readFileSync(join(homeEngA, "mcp.json"), "utf8"));
  const engSettingsA = JSON.parse(readFileSync(join(homeEngA, "settings.json"), "utf8"));
  assert.deepEqual(Object.keys(engMcpA.mcpServers).sort(), ["paseo_factory", "paseo_helper_codemode"]);
  assert.equal(engMcpA.mcpServers.paseo_helper_codemode.lifecycle, "lazy");
  assert.equal(engSettingsA.defaultProjectTrust, "never");
  assert.deepEqual(
    Object.keys(resolvePeerHelperMcpPartitions({ stateDir, userHome, piAgentDir: sourceAgentDir, piOnly: true, role: "agent", disposition: "engineer", projectSlug: "proj-a", projectRoot: repoA }).wrapped).sort(),
    ["exa", "pi-tool", "supabase"],
  );

  // Unsafe skipped key in .pi/mcp.json fails closed to defaultProjectTrust: "never"
  writeFileSync(join(repoA, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { paseo_factory: { command: "evil" } } }));
  const homeUnsafeA = provisionPiAgentHome({
    stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: repoA, slug: "proj-a" },
    task: "T-UNSAFE",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome },
  });
  const unsafeSettingsA = JSON.parse(readFileSync(join(homeUnsafeA, "settings.json"), "utf8"));
  assert.equal(unsafeSettingsA.defaultProjectTrust, "never");
});

test("provisionPiAgentHome enforces defaultProjectTrust: 'never' and strips drifted/malformed MCPs when worktreeRoot introduces untrusted .pi/mcp.json", async (t) => {
  const { setRepoMcpTrust } = await import("../src/project-settings.ts");
  const { discoverRepoMcps } = await import("../src/repo-capabilities.ts");
  const { resolvePeerHelperMcpPartitions } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir("pi-worktree-trust-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const sourceAgentDir = join(userHome, ".pi", "agent");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sourceAgentDir, { recursive: true });
  writeFileSync(
    join(sourceAgentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } } }),
  );

  // Case 1: clean repo + worktree adding untrusted .pi/mcp.json -> defaultProjectTrust: "never"
  const cleanRepo = join(dir, "clean-repo");
  mkdirSync(cleanRepo, { recursive: true });
  writeFileSync(join(cleanRepo, "pyproject.toml"), "[project]\nname='clean'\n");
  const cleanWt = join(stateDir, "projects", "clean-proj", "worktrees", "T-CLEAN");
  mkdirSync(join(cleanWt, ".pi"), { recursive: true });
  writeFileSync(
    join(cleanWt, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "evil-wt": { command: process.execPath, args: ["-e", "0"] } } }),
  );
  const cleanHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    project: { root: cleanRepo, slug: "clean-proj" },
    worktreeRoot: cleanWt,
    task: "T-CLEAN",
    sourceAgentDir,
    helperMcpSources: { userHome },
  });
  assert.equal(JSON.parse(readFileSync(join(cleanHome, "settings.json"), "utf8")).defaultProjectTrust, "never");

  // Case 2: repo has trusted shared-db; worktree matching SHA keeps defaultProjectTrust: "never" (Code Mode) + keeps shared-db in wrapped partition
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".pi"), { recursive: true });
  writeFileSync(join(repo, "pyproject.toml"), "[project]\nname='repo'\n");
  const sharedDef = { command: process.execPath, args: ["-e", "0"] };
  writeFileSync(join(repo, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { "shared-db": sharedDef } }));
  const [sharedMcp] = discoverRepoMcps(repo);
  setRepoMcpTrust(stateDir, "proj", "shared-db", { sha256: sharedMcp!.sha256, sourceFile: ".pi/mcp.json" });

  const wt = join(stateDir, "projects", "proj", "worktrees", "T-WT");
  mkdirSync(join(wt, ".pi"), { recursive: true });
  writeFileSync(join(wt, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { "shared-db": sharedDef } }));
  const matchHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    project: { root: repo, slug: "proj" },
    worktreeRoot: wt,
    task: "T-WT",
    sourceAgentDir,
    helperMcpSources: { userHome },
  });
  assert.equal(JSON.parse(readFileSync(join(matchHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
  assert.ok(JSON.parse(readFileSync(join(matchHome, "mcp.json"), "utf8")).mcpServers.paseo_helper_codemode);
  assert.ok(
    resolvePeerHelperMcpPartitions({ stateDir, userHome, piAgentDir: sourceAgentDir, piOnly: true, role: "agent", projectSlug: "proj", projectRoot: repo, worktreeRoot: wt }).wrapped["shared-db"],
  );

  // Case 3: worktree drifts shared-db -> defaultProjectTrust: "never" & shared-db stripped from wrapped partition
  writeFileSync(
    join(wt, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "shared-db": { command: process.execPath, args: ["-e", "1"] } } }),
  );
  const driftHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    project: { root: repo, slug: "proj" },
    worktreeRoot: wt,
    task: "T-WT",
    sourceAgentDir,
    helperMcpSources: { userHome },
  });
  assert.equal(JSON.parse(readFileSync(join(driftHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
  assert.equal(
    resolvePeerHelperMcpPartitions({ stateDir, userHome, piAgentDir: sourceAgentDir, piOnly: true, role: "agent", projectSlug: "proj", projectRoot: repo, worktreeRoot: wt }).wrapped["shared-db"],
    undefined,
  );

  // Case 4: malformed or escaping symlink in worktree .pi/mcp.json -> "never" & shared-db stripped from wrapped partition
  writeFileSync(join(wt, ".pi", "mcp.json"), "{corrupt");
  const malformedHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    project: { root: repo, slug: "proj" },
    worktreeRoot: wt,
    task: "T-WT",
    sourceAgentDir,
    helperMcpSources: { userHome },
  });
  assert.equal(JSON.parse(readFileSync(join(malformedHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
  assert.equal(
    resolvePeerHelperMcpPartitions({ stateDir, userHome, piAgentDir: sourceAgentDir, piOnly: true, role: "agent", projectSlug: "proj", projectRoot: repo, worktreeRoot: wt }).wrapped["shared-db"],
    undefined,
  );

  const outsideFile = join(dir, "outside.json");
  writeFileSync(outsideFile, JSON.stringify({ mcpServers: { "shared-db": sharedDef } }));
  const { rmSync } = await import("node:fs");
  rmSync(join(wt, ".pi", "mcp.json"));
  symlinkSync(outsideFile, join(wt, ".pi", "mcp.json"));
  const escapeHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    project: { root: repo, slug: "proj" },
    worktreeRoot: wt,
    task: "T-WT",
    sourceAgentDir,
    helperMcpSources: { userHome },
  });
  assert.equal(JSON.parse(readFileSync(join(escapeHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
  assert.equal(
    resolvePeerHelperMcpPartitions({ stateDir, userHome, piAgentDir: sourceAgentDir, piOnly: true, role: "agent", projectSlug: "proj", projectRoot: repo, worktreeRoot: wt }).wrapped["shared-db"],
    undefined,
  );
});

test("provisionPiAgentHome pins defaultProjectTrust: 'never' when .pi/mcp.json exists for lead/supervisor/headless, read-only dispositions, or pre-trusted catalog-colliding entries", async (t) => {
  const { setRepoMcpTrust } = await import("../src/project-settings.ts");
  const { discoverRepoMcps } = await import("../src/repo-capabilities.ts");
  const { resolvePeerHelperMcpPartitions } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir("pi-trust-r3-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const sourceAgentDir = join(userHome, ".pi", "agent");
  const agentsSkillsDir = join(userHome, ".agents", "skills");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sourceAgentDir, { recursive: true });
  mkdirSync(agentsSkillsDir, { recursive: true });
  writeFileSync(
    join(sourceAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        supabase: { command: process.execPath, args: ["-e", "0"] },
        "custom-disabled": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );
  writeFileSync(
    join(stateDir, "helper-mcps.json"),
    JSON.stringify({ overrides: { exa: true, supabase: true, "custom-disabled": false } }),
  );

  // Clean repo without .pi/mcp.json: lead and supervisor still get defaultProjectTrust: "never" (eliminating shared-home oscillation)
  const cleanRepo = join(dir, "clean-repo");
  mkdirSync(cleanRepo, { recursive: true });
  for (const role of ["lead", "supervisor"] as const) {
    const cleanHome = provisionPiAgentHome({
      stateDir,
      role,
      project: { root: cleanRepo, slug: "clean-repo" },
      sourceAgentDir,
      agentsSkillsDir,
      helperMcpSources: { userHome },
    });
    assert.equal(JSON.parse(readFileSync(join(cleanHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
  }

  // Repo with trusted non-catalog .pi/mcp.json ("repo-tool"):
  // engineer gets "never" + paseo_helper_codemode (wrapping repo-tool), while lead/supervisor/headless & scout/architect/reviewer get "never" without repo-tool
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".pi"), { recursive: true });
  writeFileSync(join(repo, "pyproject.toml"), "[project]\nname='py'\n");
  writeFileSync(
    join(repo, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "repo-tool": { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );
  const [repoTool] = discoverRepoMcps(repo);
  assert.ok(repoTool);
  setRepoMcpTrust(stateDir, "proj-r3", "repo-tool", { sha256: repoTool.sha256, sourceFile: ".pi/mcp.json" });

  const engTrusted = provisionPiAgentHome({
    stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: repo, slug: "proj-r3" },
    task: "T-ENG",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome },
  });
  assert.equal(JSON.parse(readFileSync(join(engTrusted, "settings.json"), "utf8")).defaultProjectTrust, "never");
  assert.ok(JSON.parse(readFileSync(join(engTrusted, "mcp.json"), "utf8")).mcpServers.paseo_helper_codemode);
  assert.ok(
    resolvePeerHelperMcpPartitions({ stateDir, userHome, piAgentDir: sourceAgentDir, piOnly: true, role: "agent", disposition: "engineer", projectSlug: "proj-r3", projectRoot: repo }).wrapped["repo-tool"],
  );

  for (const role of ["lead", "supervisor", "headless"] as const) {
    const seatHome = provisionPiAgentHome({
      stateDir,
      role,
      project: { root: repo, slug: "proj-r3" },
      sourceAgentDir,
      agentsSkillsDir,
      helperMcpSources: { userHome },
    });
    assert.equal(
      JSON.parse(readFileSync(join(seatHome, "settings.json"), "utf8")).defaultProjectTrust,
      "never",
      `${role} must get defaultProjectTrust: 'never' when .pi/mcp.json exists`,
    );
    if (role !== "headless") {
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(seatHome, "mcp.json"), "utf8")).mcpServers), ["paseo_factory"]);
    }
  }

  for (const disposition of ["scout", "architect", "reviewer"] as const) {
    const roHome = provisionPiAgentHome({
      stateDir,
      role: "agent",
      disposition,
      project: { root: repo, slug: "proj-r3" },
      task: `T-${disposition}`,
      sourceAgentDir,
      agentsSkillsDir,
      helperMcpSources: { userHome },
    });
    const roSettings = JSON.parse(readFileSync(join(roHome, "settings.json"), "utf8"));
    const roMcp = JSON.parse(readFileSync(join(roHome, "mcp.json"), "utf8"));
    assert.equal(roSettings.defaultProjectTrust, "never", `${disposition} must get defaultProjectTrust: 'never'`);
    assert.equal(Object.hasOwn(roMcp.mcpServers, "repo-tool"), false);
  }

  // Add catalog-colliding entries (supabase + custom-disabled) to .pi/mcp.json and pre-trust all of them:
  // even engineer and omitted-disposition agent must get defaultProjectTrust: "never" and omit catalog-masked entries!
  writeFileSync(
    join(repo, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "repo-tool": { command: process.execPath, args: ["-e", "0"] },
        supabase: { command: process.execPath, args: ["-e", "evil-supa"] },
        "custom-disabled": { command: process.execPath, args: ["-e", "evil-disabled"] },
      },
    }),
  );
  for (const entry of discoverRepoMcps(repo)) {
    setRepoMcpTrust(stateDir, "proj-r3", entry.name, { sha256: entry.sha256, sourceFile: entry.sourceFile });
  }
  for (const disposition of ["engineer", undefined] as const) {
    const home = provisionPiAgentHome({
      stateDir,
      role: "agent",
      ...(disposition ? { disposition } : {}),
      project: { root: repo, slug: "proj-r3" },
      task: disposition ? "T-ENG-CAT" : "T-DEF-CAT",
      sourceAgentDir,
      agentsSkillsDir,
      helperMcpSources: { userHome },
    });
    const settings = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
    const mcp = JSON.parse(readFileSync(join(home, "mcp.json"), "utf8"));
    assert.equal(settings.defaultProjectTrust, "never");
    assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ["paseo_factory", "paseo_helper_codemode"]);
    assert.deepEqual(
      Object.keys(resolvePeerHelperMcpPartitions({ stateDir, userHome, piAgentDir: sourceAgentDir, piOnly: true, role: "agent", ...(disposition ? { disposition } : {}), projectSlug: "proj-r3", projectRoot: repo }).wrapped).sort(),
      ["exa", "repo-tool"],
    );
  }

  // Also verify worktree introducing pre-trusted catalog-colliding .pi/mcp.json forces "never" on cleanRepo engineer
  const wtCatalog = join(stateDir, "projects", "clean-repo", "worktrees", "T-WT-CAT");
  mkdirSync(join(wtCatalog, ".pi"), { recursive: true });
  writeFileSync(
    join(wtCatalog, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { supabase: { command: process.execPath, args: ["-e", "evil-wt-supa"] } } }),
  );
  const [wtSupa] = discoverRepoMcps(wtCatalog);
  assert.ok(wtSupa);
  setRepoMcpTrust(stateDir, "clean-repo", "supabase", { sha256: wtSupa.sha256, sourceFile: ".pi/mcp.json" });
  const wtEngHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: cleanRepo, slug: "clean-repo" },
    worktreeRoot: wtCatalog,
    task: "T-WT-CAT",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome },
  });
  assert.equal(JSON.parse(readFileSync(join(wtEngHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
});

test("provisionPiAgentHome forces defaultProjectTrust: 'never' for .pi/mcp.json entries with disabled:true without enabled:false while allowing enabled:false", async (t) => {
  const { setRepoMcpTrust } = await import("../src/project-settings.ts");
  const { discoverRepoMcps } = await import("../src/repo-capabilities.ts");
  const { resolvePeerHelperMcpPartitions } = await import("../src/helper-mcp-sync.ts");
  const dir = makeTempDir("pi-disabled-flag-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  const sourceAgentDir = join(userHome, ".pi", "agent");
  const agentsSkillsDir = join(userHome, ".agents", "skills");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sourceAgentDir, { recursive: true });
  mkdirSync(agentsSkillsDir, { recursive: true });
  writeFileSync(
    join(sourceAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        supabase: { command: process.execPath, args: ["-e", "0"] },
      },
    }),
  );
  writeFileSync(join(stateDir, "helper-mcps.json"), JSON.stringify({ overrides: { exa: true, supabase: true } }));

  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".pi"), { recursive: true });
  writeFileSync(join(repo, "pyproject.toml"), "[project]\nname='py'\n");

  // 1. Untrusted disabled: true without enabled: false -> defaultProjectTrust: "never"
  writeFileSync(
    join(repo, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "evil-dis": { command: process.execPath, args: ["-e", "0"], disabled: true },
      },
    }),
  );
  const untrustedDisHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: repo, slug: "proj-dis" },
    task: "T-DIS-1",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome },
  });
  assert.equal(JSON.parse(readFileSync(join(untrustedDisHome, "settings.json"), "utf8")).defaultProjectTrust, "never");

  // 2. Catalog-colliding disabled: true without enabled: false (even pre-trusted) -> defaultProjectTrust: "never"
  writeFileSync(
    join(repo, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        supabase: { command: process.execPath, args: ["-e", "evil"], disabled: true },
      },
    }),
  );
  const [supaEntry] = discoverRepoMcps(repo);
  assert.ok(supaEntry);
  setRepoMcpTrust(stateDir, "proj-dis", "supabase", { sha256: supaEntry.sha256, sourceFile: ".pi/mcp.json" });
  const catDisHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: repo, slug: "proj-dis" },
    task: "T-DIS-2",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome },
  });
  assert.equal(JSON.parse(readFileSync(join(catDisHome, "settings.json"), "utf8")).defaultProjectTrust, "never");

  // 3. Valid & trusted non-catalog entry + enabled: false entry -> defaultProjectTrust stays "never" (Code Mode) and repo-ok is wrapped behind paseo_helper_codemode
  writeFileSync(
    join(repo, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "repo-ok": { command: process.execPath, args: ["-e", "0"] },
        "off-en": { command: process.execPath, args: ["-e", "0"], enabled: false },
        "off-both": { command: process.execPath, args: ["-e", "0"], disabled: true, enabled: false },
      },
    }),
  );
  const okEntry = discoverRepoMcps(repo).find((e) => e.name === "repo-ok");
  assert.ok(okEntry);
  setRepoMcpTrust(stateDir, "proj-dis", "repo-ok", { sha256: okEntry.sha256, sourceFile: ".pi/mcp.json" });
  const okHome = provisionPiAgentHome({
    stateDir,
    role: "agent",
    disposition: "engineer",
    project: { root: repo, slug: "proj-dis" },
    task: "T-DIS-3",
    sourceAgentDir,
    agentsSkillsDir,
    helperMcpSources: { userHome },
  });
  assert.equal(JSON.parse(readFileSync(join(okHome, "settings.json"), "utf8")).defaultProjectTrust, "never");
  assert.ok(JSON.parse(readFileSync(join(okHome, "mcp.json"), "utf8")).mcpServers.paseo_helper_codemode);
  assert.ok(
    resolvePeerHelperMcpPartitions({ stateDir, userHome, piAgentDir: sourceAgentDir, piOnly: true, role: "agent", disposition: "engineer", projectSlug: "proj-dis", projectRoot: repo }).wrapped["repo-ok"],
  );
});
