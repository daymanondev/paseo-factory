import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CorrelationRegistry } from "../src/correlations.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { ensureProjectRegistered, readProjectRegistration, writeProjectRegistration } from "../src/project.ts";
import { setProjectReleaseSettings, setReleaseRequest, readReleaseRequest, setProjectStoreReleaseSettings, readStoreReleaseRequest } from "../src/project-settings.ts";
import { saveVaultConfig } from "../src/vault-config.ts";
import { builtinVaultRunner } from "../src/vault-transport.ts";
import type { VaultRunnerCall } from "../src/vault-transport.ts";
import { readLeadMailbox } from "../src/mailbox.ts";
import { createLeadMailRuntime, LEAD_ROTATE_TOKENS } from "../plugin/server/lead-mailbox.ts";
import { handleSpoolRequest, startSpool } from "../plugin/server/spool.ts";
import { createFactoryRegistry } from "../plugin/server/projects.ts";
import { createSurfaceHandlers } from "../plugin/server/surface-rpc.ts";
import { readSetupProposal } from "../src/factory-setup.ts";

const BRIDGE_BIN = resolve(import.meta.dirname, "../plugin/bin/bridge.mjs");

function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-bridge-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Factory Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "factory@example.com"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

/** Wraps a one-line summary into the mandatory 4-Part Brief shape (ADR 0054 §1). */
function brief4(summary: string, verification = "the gate command runs green"): string {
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
    verification,
  ].join("\n");
}

async function runMcpSession(options: {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  framing?: "newline" | "content-length";
  script?: string;
  requests: Array<Record<string, unknown>>;
}): Promise<Array<Record<string, unknown>>> {
  const child = spawn(process.execPath, [options.script ?? BRIDGE_BIN, ...(options.args ?? [])], {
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
      rejectPromise(new Error(`MCP session timed out. Got ${responses.length}/${expectedResponses} responses. stderr=${stderrStr}`));
    }, 15_000);

    const tryParseMessages = () => {
      while (stdoutBuf.length > 0) {
        const str = stdoutBuf.toString("utf8");
        if (str.startsWith("Content-Length:")) {
          const headerEnd = stdoutBuf.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;
          const header = stdoutBuf.subarray(0, headerEnd).toString("utf8");
          const match = /Content-Length:\s*(\d+)/i.exec(header);
          if (!match) {
            stdoutBuf = stdoutBuf.subarray(headerEnd + 4);
            continue;
          }
          const len = Number(match[1]);
          const totalLen = headerEnd + 4 + len;
          if (stdoutBuf.length < totalLen) return;
          const body = stdoutBuf.subarray(headerEnd + 4, totalLen).toString("utf8");
          stdoutBuf = stdoutBuf.subarray(totalLen);
          responses.push(JSON.parse(body));
        } else {
          const nlIndex = stdoutBuf.indexOf("\n");
          if (nlIndex === -1) return;
          const line = stdoutBuf.subarray(0, nlIndex).toString("utf8").trim();
          stdoutBuf = stdoutBuf.subarray(nlIndex + 1);
          if (line === "") continue;
          responses.push(JSON.parse(line));
        }
      }
      if (responses.length >= expectedResponses) {
        clearTimeout(timeout);
        child.stdin.end();
        resolvePromise(responses);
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
      clearTimeout(timeout);
      if (responses.length >= expectedResponses) {
        resolvePromise(responses);
      } else {
        rejectPromise(new Error(`Bridge exited early with ${responses.length}/${expectedResponses} responses. stderr=${stderrStr}`));
      }
    });

    for (const req of options.requests) {
      const json = JSON.stringify(req);
      if (options.framing === "content-length") {
        const bytes = Buffer.from(json, "utf8");
        child.stdin.write(`Content-Length: ${bytes.length}\r\n\r\n`);
        child.stdin.write(bytes);
      } else {
        child.stdin.write(`${json}\n`);
      }
    }
  });
}

test("CorrelationRegistry issues, associates agentId, persists to disk, and resolves by correlationId or agentId", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "factory-corr-"));
  try {
    const reg1 = new CorrelationRegistry(stateDir);
    const issued = reg1.issue({
      role: "lead",
      projectSlug: "demo-1234",
      projectRoot: "/tmp/demo",
    });
    assert.match(issued.correlationId, /^cor_[0-9a-f-]{36}$/);
    assert.equal(issued.role, "lead");
    assert.equal(issued.projectSlug, "demo-1234");
    assert.equal(issued.agentId, undefined);

    const associated = reg1.associate(issued.correlationId, "agent-lead-1");
    assert.ok(associated);
    assert.equal(associated.agentId, "agent-lead-1");

    // Second instance reading from disk
    const reg2 = new CorrelationRegistry(stateDir);
    const byCorr = reg2.resolve(issued.correlationId);
    assert.ok(byCorr);
    assert.equal(byCorr.role, "lead");
    assert.equal(byCorr.agentId, "agent-lead-1");

    const byAgent = reg2.resolve("agent-lead-1");
    assert.ok(byAgent);
    assert.equal(byAgent.correlationId, issued.correlationId);
    assert.equal(byAgent.projectSlug, "demo-1234");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("bridge.mjs exposes strictly role-scoped tools in tools/list and enforces role boundaries on tools/call across newline and Content-Length framing", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "factory-bridge-roles-"));
  try {
    const registry = new CorrelationRegistry(stateDir);
    const supCorr = registry.issue({
      role: "supervisor",
      projectSlug: "proj-1",
      projectRoot: "/tmp/proj",
    });
    const leadCorr = registry.issue({
      role: "lead",
      projectSlug: "proj-1",
      projectRoot: "/tmp/proj",
    });
    const agentCorr = registry.issue({
      role: "agent",
      projectSlug: "proj-1",
      projectRoot: "/tmp/proj",
      task: "t-01",
    });

    // 1. Supervisor session (also simulate Codex env stripping: empty env, CLI flags only)
    const supResponses = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      env: { PATH: process.env.PATH },
      framing: "newline",
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "t-01", gate: "true", artifact: "README.md" } } },
      ],
    });
    const supInitCaps = (supResponses[0].result as { capabilities?: { tools?: { listChanged?: boolean } } }).capabilities;
    assert.equal(supInitCaps?.tools?.listChanged, true);
    const supListed = (supResponses[1].result as { tools: Array<{ name: string; description: string; inputSchema: { properties: Record<string, unknown> } }> }).tools;
    const supTools = supListed.map((t) => t.name).sort();
    assert.deepEqual(supTools, ["supervisor_accept_task", "supervisor_dispatch_lead", "supervisor_end_cycle", "supervisor_inspect_factory", "supervisor_read_ledger", "supervisor_setup_factory"]);
    const supDispatchTool = supListed.find((t) => t.name === "supervisor_dispatch_lead");
    assert.ok(supDispatchTool);
    assert.equal("storeRelease" in supDispatchTool.inputSchema.properties, false, "non-mobile supervisor_dispatch_lead omits storeRelease");
    assert.doesNotMatch(supDispatchTool.description, /storeRelease|Store release|Hole/i);
    const supIllegalCall = supResponses[2].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(supIllegalCall.isError, true);
    assert.match(supIllegalCall.content[0].text, /not permitted|unauthorized|role/i);

    // 2. Lead session over Content-Length framing
    const leadResponses = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      env: { PATH: process.env.PATH },
      framing: "content-length",
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    const leadInitCaps = (leadResponses[0].result as { capabilities?: { tools?: { listChanged?: boolean } } }).capabilities;
    assert.equal(leadInitCaps?.tools?.listChanged, true);
    const leadTools = ((leadResponses[1].result as { tools: Array<{ name: string }> }).tools).map((t) => t.name).sort();
    assert.deepEqual(leadTools, ["lead_close_task", "lead_dispatch_agent", "lead_merge", "lead_needs_human", "lead_read_ledger", "lead_release", "lead_reply_peer", "lead_report_to_supervisor", "lead_set_contract", "lead_update_notebook", "lead_verify"]);

    // 3. Working Agent session
    const agentResponses = await runMcpSession({
      args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
      env: { PATH: process.env.PATH },
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lead_merge", arguments: { task: "t-01", attempt: 1 } } },
      ],
    });
    const agentTools = ((agentResponses[1].result as { tools: Array<{ name: string }> }).tools).map((t) => t.name).sort();
    assert.deepEqual(agentTools, ["agent_ask", "agent_claim"]);
    const agentIllegalCall = agentResponses[2].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(agentIllegalCall.isError, true);

    // 4. Unbound session (no role, no correlation)
    const unboundResponses = await runMcpSession({
      args: ["--state-dir", stateDir],
      env: { PATH: process.env.PATH },
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    const unboundTools = ((unboundResponses[1].result as { tools: Array<{ name: string }> }).tools).map((t) => t.name).sort();
    assert.deepEqual(unboundTools, ["factory_dispatch_supervisor", "factory_status"]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("bridge.mjs executes Supervisor, Lead, and Agent tools end-to-end over the Spool", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-e2e-home-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  // v0.0.92 (ADR 0045 §1): production-parity wiring — the Per-Project Factory
  // Registry rides BOTH the Spool and the Lead mailbox runtime (one instance
  // per stateDir), so contracts and spawns land in
  // <stateDir>/projects/<slug>/ledger.jsonl with NO root <stateDir>/ledger.jsonl
  // anywhere — exactly the machine the live plugin server runs on.
  const registry = createFactoryRegistry({ stateDir, root: factory });

  const sentPrompts: Array<{ id: string; text: string }> = [];
  const fakeAgents = new Map<string, { id: string; status: string; archivedAt: string | null; cwd: string; labels: Record<string, string> }>([
    ["sup-1", { id: "sup-1", status: "idle", archivedAt: null, cwd: repoDir, labels: { seat: "supervisor", project: reg.slug } }],
    ["lead-1", { id: "lead-1", status: "idle", archivedAt: null, cwd: repoDir, labels: { seat: "lead", project: reg.slug } }],
  ]);

  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string> } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const entries = [...fakeAgents.values()]
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sentPrompts.push({ id, text });
          return { messageId: `msg-${sentPrompts.length}` };
        },
        cancel: async () => {},
        archive: async () => {},
      }),
    },
  };

  const mailRuntime = createLeadMailRuntime({
    stateDir,
    factory,
    registry,
    daemon: fakeDaemon as never,
    ensureLead: async () => ({ ok: true, agentId: "lead-1", created: false, projectRoot: repoDir, slug: reg.slug }),
    retireLead: async () => ({ ok: true, agentId: "lead-1" }),
  });

  const spool = startSpool(stateDir, factory, {
    registry,
    pollMs: 25,
    leadDispatch: mailRuntime.dispatchLead,
    supervisorDispatch: mailRuntime.dispatchSupervisor,
    supervisorReport: mailRuntime.reportSupervisor,
    peerMail: mailRuntime.notifyPeer,
    daemon: fakeDaemon as never,
  });

  try {
    const correlations = new CorrelationRegistry(stateDir);
    const supCorr = correlations.issue({ role: "supervisor", projectSlug: reg.slug, projectRoot: repoDir });
    correlations.associate(supCorr.correlationId, "sup-1");
    const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir });
    correlations.associate(leadCorr.correlationId, "lead-1");

    // 1. Supervisor dispatches to Lead via supervisor_dispatch_lead
    const supCall = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "supervisor_dispatch_lead",
            arguments: { message: "Implement feature-x with gate true" },
          },
        },
      ],
    });
    const supText = (supCall[0].result as { content: Array<{ text: string }> }).content[0].text;
    assert.match(supText, /end your turn/i);
    assert.ok(sentPrompts.some((p) => p.id === "lead-1" && p.text.includes("Implement feature-x")));

    // 2. Lead sets contract and spawns agent via lead_set_contract and lead_dispatch_agent
    const leadCall = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "lead_set_contract",
            arguments: {
              task: "feat-x",
              gate: "/usr/bin/true",
              artifact: "feature.txt",
              scope: "feature.txt",
              description: brief4("Implement feature-x"),
            },
          },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "lead_dispatch_agent",
            arguments: {
              tasks: ["feat-x"],
            },
          },
        },
      ],
    });
    const contractRes = (leadCall[0].result as { isError?: boolean; content: Array<{ text: string }> });
    assert.notEqual(contractRes.isError, true, contractRes.content[0].text);
    const spawnRes = (leadCall[1].result as { isError?: boolean; content: Array<{ text: string }> });
    assert.notEqual(spawnRes.isError, true, spawnRes.content[0].text);

    // v0.0.92 (ADR 0045 §1): the Contract and the spawn round live in the
    // Project's ISOLATED ledger — no root ledger ever exists on this machine.
    const projectLedgerPath = join(stateDir, "projects", reg.slug, "ledger.jsonl");
    assert.ok(existsSync(projectLedgerPath), `the Project's ledger exists at ${projectLedgerPath}`);
    assert.equal(existsSync(join(stateDir, "ledger.jsonl")), false, "no legacy root ledger exists");
    const projectLedgerText = readFileSync(projectLedgerPath, "utf8");
    assert.match(projectLedgerText, /"contract_set"/);
    const spawnLine = projectLedgerText.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((e) => e.event === "spawn_dispatched");
    assert.ok(spawnLine, "the spawn round is recorded");
    assert.equal(typeof spawnLine.worktree, "string", "spawn_dispatched carries the resolved Task worktree");

    const projectFactory = registry.factoryForProject(reg.slug);
    const worktreePath = projectFactory.worktreeFor("feat-x");
    assert.ok(worktreePath, "lead_dispatch_agent must allocate and register the Task worktree");
    assert.equal(worktreePath, join(stateDir, "projects", reg.slug, "worktrees", "feat-x"));

    // 3. Working Agent commits in Task worktree and calls agent_claim, attesting
    //    the commit explicitly — the engineer disposition's mandatory word
    //    (ADR 0053 §4); the bridge no longer forges it from HEAD.
    writeFileSync(join(worktreePath, "feature.txt"), "done\n");
    execFileSync("git", ["add", "feature.txt"], { cwd: worktreePath });
    execFileSync("git", ["commit", "-m", "feat: add feature.txt"], { cwd: worktreePath });
    const featSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktreePath, encoding: "utf8" }).trim();

    const agentCorr = correlations.issue({
      role: "agent",
      projectSlug: reg.slug,
      projectRoot: repoDir,
      task: "feat-x",
    });
    correlations.associate(agentCorr.correlationId, "agent-feat-x");

    const agentCall = await runMcpSession({
      args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
      cwd: worktreePath,
      requests: [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "agent_claim",
            arguments: { commit: featSha, outcome: "complete", scope: "feature.txt written", verification: "gate ran green", unknowns: "none" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "agent_escalate_blocker",
            arguments: { message: "Note for Lead: check edge case Y" },
          },
        },
      ],
    });
    const claimText = (agentCall[0].result as { isError?: boolean; content: Array<{ text: string }> });
    assert.notEqual(claimText.isError, true, claimText.content[0].text);
    assert.match(claimText.content[0].text, /Status: QUEUED/);
    {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline && !projectFactory.ledger.eventsFor("feat-x").some((e) => e.event === "report_written")) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(projectFactory.ledger.eventsFor("feat-x").findLast((e) => e.event === "gate_finished")?.verdict, "green");
    }

    const blockerRes = (agentCall[1].result as { isError?: boolean; content: Array<{ text: string }> });
    assert.notEqual(blockerRes.isError, true, blockerRes.content[0].text);
    const mailboxState = readLeadMailbox(join(stateDir, "projects", reg.slug, "mailbox.jsonl"));
    const allLeadMail = [...mailboxState.queued, ...(mailboxState.inFlight ? [mailboxState.inFlight] : [])];
    assert.ok(
      sentPrompts.some((p) => p.id === "lead-1" && p.text.includes("check edge case Y")) ||
        allLeadMail.some((m) => "text" in m && typeof m.text === "string" && m.text.includes("check edge case Y")),
      "agent_escalate_blocker must deliver or queue blocker mail to Lead",
    );

    // 4. Lead accepts task and reports to Supervisor, then queries factory_status
    const leadFinishCall = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "lead_merge",
            arguments: { task: "feat-x", attempt: 1 },
          },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "lead_report_to_supervisor",
            arguments: { message: "Wave complete: feat-x accepted on attempt 1." },
          },
        },
      ],
    });
    const acceptRes = leadFinishCall[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(acceptRes.isError, true, acceptRes.content[0].text);
    assert.match(acceptRes.content[0].text, /accepted/i);

    const reportRes = leadFinishCall[1].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(reportRes.isError, true, reportRes.content[0].text);
    assert.match(reportRes.content[0].text, /end your turn/i);
    assert.ok(sentPrompts.some((p) => p.id === "sup-1" && p.text.includes("Wave complete: feat-x accepted")));

    const statusCall = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "supervisor_read_ledger", arguments: {} } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "supervisor_read_ledger", arguments: { full: true } } },
      ],
    });
    const leanStatusRes = statusCall[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(leanStatusRes.isError, true, leanStatusRes.content[0].text);
    assert.match(leanStatusRes.content[0].text, /settled: accepted=1 \(feat-x\)/);
    assert.match(leanStatusRes.content[0].text, /active: none/);

    const fullStatusRes = statusCall[1].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(fullStatusRes.isError, true, fullStatusRes.content[0].text);
    assert.match(fullStatusRes.content[0].text, /feat-x.*accepted=yes/);

    const leadStatusCall = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_read_ledger", arguments: {} } }],
    });
    const leadStatusRes = leadStatusCall[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(leadStatusRes.isError, true, leadStatusRes.content[0].text);
    assert.match(leadStatusRes.content[0].text, /settled: accepted=1 \(feat-x\)/);
  } finally {
    spool.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---- v0.6.1 (ADR 0057 §11): the bridge's Supervisor binding write ---------------------------

test("v0.6.1 (ADR 0057 §11): supervisor_dispatch_lead writes the Supervisor binding through the single-writer merge law — no raw write of project.json remains in the bridge", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-binding-home-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });

  const sentPrompts: Array<{ id: string; text: string }> = [];
  const fakeAgents = new Map<string, { id: string; status: string; archivedAt: string | null; cwd: string; labels: Record<string, string> }>([
    ["sup-1", { id: "sup-1", status: "idle", archivedAt: null, cwd: repoDir, labels: { seat: "supervisor", project: reg.slug } }],
    ["lead-1", { id: "lead-1", status: "idle", archivedAt: null, cwd: repoDir, labels: { seat: "lead", project: reg.slug } }],
  ]);
  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string> } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const entries = [...fakeAgents.values()]
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sentPrompts.push({ id, text });
          return { messageId: `msg-${sentPrompts.length}` };
        },
        cancel: async () => {},
        archive: async () => {},
      }),
    },
  };
  const mailRuntime = createLeadMailRuntime({
    stateDir,
    factory,
    registry,
    daemon: fakeDaemon as never,
    ensureLead: async () => ({ ok: true, agentId: "lead-1", created: false, projectRoot: repoDir, slug: reg.slug }),
    retireLead: async () => ({ ok: true, agentId: "lead-1" }),
  });
  const spool = startSpool(stateDir, factory, {
    registry,
    pollMs: 25,
    leadDispatch: mailRuntime.dispatchLead,
    supervisorDispatch: mailRuntime.dispatchSupervisor,
    supervisorReport: mailRuntime.reportSupervisor,
    peerMail: mailRuntime.notifyPeer,
    daemon: fakeDaemon as never,
  });
  try {
    // A stale Supervisor binding plus fields a raw whole-file rewrite could drop.
    writeProjectRegistration(stateDir, reg.slug, { root: repoDir, supervisor: "sup-stale", lead: "lead-1", rotationState: "normal" });

    const correlations = new CorrelationRegistry(stateDir);
    const supCorr = correlations.issue({ role: "supervisor", projectSlug: reg.slug, projectRoot: repoDir });
    correlations.associate(supCorr.correlationId, "sup-1");

    const dispatch = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "supervisor_dispatch_lead", arguments: { message: "Directive from the acting supervisor" } } },
      ],
    });
    const dispatchRes = dispatch[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(dispatchRes.isError, true, dispatchRes.content[0].text);
    assert.ok(sentPrompts.some((p) => p.id === "lead-1" && p.text.includes("Directive from the acting supervisor")), "the dispatch itself still routes to the Lead");

    const after = readProjectRegistration(stateDir, reg.slug);
    assert.equal(after?.supervisor, "sup-1", "the binding re-pointed at the acting Supervisor");
    assert.equal(after?.lead, "lead-1", "the Lead binding survives the write (the single-writer merge law)");
    assert.equal(after?.rotationState, "normal", "unrelated registration fields survive the write");
  } finally {
    spool.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }

  // The structural pin (spec story 18 + zero-relative-import self-contained bridge):
  // the handwritten section of bridge.mjs never touches project.json directly —
  // the binding rides the generated `ledgerProject.writeSupervisorBinding` closure
  // with zero relative ./*.mjs imports that could break when staged alone.
  const bridgeSource = readFileSync(BRIDGE_BIN, "utf8");
  const handwrittenBridge = bridgeSource.replace(/\/\/ BEGIN GENERATED [\s\S]*?\/\/ END GENERATED [^\n]+/g, "");
  assert.doesNotMatch(handwrittenBridge, /project\.json/, "no project.json path is named, parsed, or written in handwritten bridge.mjs");
  assert.match(handwrittenBridge, /ledgerProject\.writeSupervisorBinding/, "the binding write rides the generated ledgerProject single-writer");
  assert.doesNotMatch(bridgeSource, /from "\.\//, "bridge.mjs carries zero relative imports");
});

test("lead_update_notebook writes <projectStateDir>/notebook.md through JSON-RPC and refuses over-limit content with the named code (ticket 06, spec Seam 1)", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-notebook-home-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const spool = startSpool(stateDir, factory, { registry, pollMs: 25 });
  const validNotebook = (rows: number) =>
    [
      "## 1. Verification & Run Recipe",
      "npm run check",
      "",
      "## 2. Recurrence Guard",
      "| ID | Cause → Effect | State |",
      "| --- | --- | --- |",
      ...Array.from({ length: rows }, (_, i) => `| V-${String(i + 1).padStart(2, "0")} | cause ${i + 1} → effect ${i + 1} | observed (1x) |`),
      "",
    ].join("\n");
  try {
    const correlations = new CorrelationRegistry(stateDir);
    const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir });
    correlations.associate(leadCorr.correlationId, "lead-1");

    const calls = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_update_notebook", arguments: { content: validNotebook(2) } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lead_update_notebook", arguments: { content: validNotebook(13) } } },
      ],
    });
    const good = calls[1].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(good.isError, true, good.content[0].text);
    assert.match(good.content[0].text, /notebook updated/);
    const notebookPath = join(stateDir, "projects", reg.slug, "notebook.md");
    assert.equal(readFileSync(notebookPath, "utf8"), validNotebook(2), "the write happened in-process at <projectStateDir>, never inside <project-root>");

    const overLimit = calls[2].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(overLimit.isError, true);
    assert.match(overLimit.content[0].text, /notebook-limit-exceeded/);
    assert.match(overLimit.content[0].text, /13 Recurrence Guard rows \(max 12\)/);
    assert.equal(readFileSync(notebookPath, "utf8"), validNotebook(2), "the refused write changed nothing");
  } finally {
    spool.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("agent_escalate_blocker keeps the Peer alive and routes the challenge Lead-only (peer_challenge, no needs_human, no Supervisor wake); lead_needs_human and lead_report_to_supervisor still work (ADR 0053 Decision 2)", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-challenge-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });

  interface ChallengeAgentShape {
    id: string;
    status: string;
    archivedAt: string | null;
    cwd: string;
    labels: Record<string, string>;
  }
  const agents = new Map<string, ChallengeAgentShape>();
  const sent: Array<{ agentId: string; text: string }> = [];
  const archived: string[] = [];
  const cancelled: string[] = [];
  const workspaceDirs = new Map<string, string>();
  let createdSeq = 0;
  const registerAgent = (agent: ChallengeAgentShape) => agents.set(agent.id, agent) && agent;
  const lead: ChallengeAgentShape = { id: "lead-ch-1", status: "idle", archivedAt: null, cwd: repoDir, labels: { seat: "lead", project: reg.slug } };
  const supervisor: ChallengeAgentShape = { id: "sup-ch-1", status: "idle", archivedAt: null, cwd: repoDir, labels: { seat: "supervisor", project: reg.slug } };
  registerAgent(lead);
  registerAgent(supervisor);
  const createAgentIn = (workspaceId: string | undefined, input: { labels?: Record<string, string>; cwd?: string }): string => {
    createdSeq += 1;
    const id = `agent-created-${createdSeq}`;
    const wsCwd = workspaceId !== undefined ? workspaceDirs.get(workspaceId) : undefined;
    registerAgent({ id, status: "idle", archivedAt: null, cwd: wsCwd ?? input.cwd ?? repoDir, labels: { ...(input.labels ?? {}) } });
    return id;
  };
  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string> } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const entries = [...agents.values()]
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sent.push({ agentId: id, text });
          return { messageId: `msg-${sent.length}` };
        },
        cancel: async () => {
          cancelled.push(id);
        },
        archive: async () => {
          archived.push(id);
          const agent = agents.get(id);
          if (agent !== undefined) agent.archivedAt = new Date().toISOString();
        },
      }),
    },
    workspaces: {
      open: async () => ({ id: "project-workspace-main", projectId: "paseo-project-1" }),
      create: async (input: { source: { path: string } }) => {
        const id = `task-workspace-${workspaceDirs.size + 1}`;
        workspaceDirs.set(id, input.source.path);
        return { id };
      },
      ref: (id: string) => ({ agents: { create: async (input: { labels?: Record<string, string>; cwd?: string }) => ({ id: createAgentIn(id, input) }) } }),
    },
  };

  const mailRuntime = createLeadMailRuntime({
    stateDir,
    factory,
    registry,
    daemon: fakeDaemon as never,
    ensureLead: async () => ({ ok: true, agentId: lead.id, created: false, projectRoot: repoDir, slug: reg.slug }),
    retireLead: async () => ({ ok: true, agentId: lead.id }),
  });
  const spool = startSpool(stateDir, factory, {
    registry,
    pollMs: 25,
    leadDispatch: mailRuntime.dispatchLead,
    supervisorDispatch: mailRuntime.dispatchSupervisor,
    supervisorReport: mailRuntime.reportSupervisor,
    peerMail: mailRuntime.notifyPeer,
    daemon: fakeDaemon as never,
  });

  try {
    const canonicalRoot = reg.ok ? reg.root : repoDir;
    const correlations = new CorrelationRegistry(stateDir);
    const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: canonicalRoot });
    correlations.associate(leadCorr.correlationId, lead.id);

    // 1. Lead contracts and dispatches the Peer through the bridge.
    const leadCall = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir, "--home", homeDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "T-CH", gate: "/usr/bin/true", artifact: "README.md", scope: ["README.md"], description: brief4("Land the challenge slice") } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["T-CH"] } } },
      ],
    });
    const contractRes = leadCall[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(contractRes.isError, true, contractRes.content[0].text);
    const spawnRes = leadCall[1].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(spawnRes.isError, true, spawnRes.content[0].text);

    const worktree = join(stateDir, "projects", reg.slug, "worktrees", "T-CH");
    assert.ok(existsSync(worktree), "the Task worktree exists");
    const peer = [...agents.values()].find((a) => a.labels.task === "T-CH");
    assert.ok(peer, "the Peer session exists on the daemon");
    peer.status = "idle";

    // 2. The Peer challenges a Brief premise mid-flight (Contract Before Test).
    const peerCorr = correlations.issue({ role: "agent", projectSlug: reg.slug, projectRoot: canonicalRoot, task: "T-CH", agentId: peer.id });
    const challenge = "REOPEN_REQUEST (foundation): the Brief assumes src/legacy-adapter.ts exports buildFacade(); no such module exists on HEAD. Alternative: scout the adapter boundary first, then re-brief.";
    const peerCall = await runMcpSession({
      args: ["--correlation", peerCorr.correlationId, "--state-dir", stateDir, "--home", homeDir],
      cwd: worktree,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_escalate_blocker", arguments: { message: challenge } } },
      ],
    });
    const escalateRes = peerCall[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(escalateRes.isError, true, escalateRes.content[0].text);
    assert.match(escalateRes.content[0].text, /escalated to Lead/i);

    // The Peer session stays alive and paused: still listed, non-archived, never stopped.
    assert.equal(peer.archivedAt, null, "the challenging Peer was never archived");
    assert.equal(archived.includes(peer.id), false, "no archive call ever touched the challenging Peer");
    assert.equal(cancelled.includes(peer.id), false, "no cancel call ever touched the challenging Peer");

    // Exactly one challenge mail item — on the Lead mailbox, kind peer_challenge.
    const mailboxPath = join(stateDir, "projects", reg.slug, "mailbox.jsonl");
    const mailboxState = readLeadMailbox(mailboxPath);
    const leadItems = [...mailboxState.queued, ...(mailboxState.inFlight ? mailboxState.inFlight.items : [])];
    const challengeMail = leadItems.filter((m) => m.from === "peer");
    assert.equal(challengeMail.length, 1, "exactly one peer mail item — the challenge");
    assert.equal(challengeMail[0]?.kind, "peer_challenge");
    assert.equal(challengeMail[0]?.to, "lead");
    assert.equal(challengeMail[0]?.task, "T-CH");
    assert.ok(challengeMail[0]?.text.includes("REOPEN_REQUEST (foundation)"), "the mail carries the challenge text");

    // No Supervisor item and no Supervisor wake.
    const supervisorItems = [...mailboxState.supervisorQueued, ...(mailboxState.supervisorInFlight ? mailboxState.supervisorInFlight.items : [])];
    assert.equal(supervisorItems.length, 0, "no to:supervisor item is enqueued by a Peer challenge");
    assert.equal(sent.filter((p) => p.agentId === supervisor.id).length, 0, "the Supervisor was never pumped or woken by a Peer challenge");

    // No needs_human Ledger event: a challenge is a Lead-reconciliation turn, never a Needs-human fact.
    const ledgerEvents = readFileSync(join(stateDir, "projects", reg.slug, "ledger.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(ledgerEvents.some((e) => e.event === "needs_human"), false, "the epoch's Ledger slice records no needs_human event for the challenge");

    // 3. lead_needs_human still records its needs_human Ledger line — through the
    //    bridge seam — and records it Lead-quietly (no peer mail, no Supervisor wake).
    const projectFactory = registry.factoryForProject(reg.slug);
    projectFactory.ledger.append({
      event: "permit_denied",
      task: "T-CH",
      agent: peer.id,
      name: "Bash",
      kind: "tool",
      command: "git reset --hard",
      rule: "policy:S1-git-vocabulary",
      reason: "caught",
    });
    const spoolRoot = join(stateDir, "spool");
    const repokePath = join(spoolRoot, "requests", "rp-ch.json");
    mkdirSync(join(spoolRoot, "requests"), { recursive: true });
    writeFileSync(repokePath, `${JSON.stringify({ id: "rp-ch", kind: "repoke", task: "T-CH", agent: peer.id })}\n`);
    await new Promise<void>((resolveWait, rejectWait) => {
      const deadline = Date.now() + 5000;
      const tick = () => {
        if (existsSync(join(spoolRoot, "replies", "rp-ch.json"))) resolveWait();
        else if (Date.now() >= deadline) rejectWait(new Error("the repoke evidence request was not answered by the spool"));
        else setTimeout(tick, 25);
      };
      tick();
    });

    const needsHumanCall = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir, "--home", homeDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_needs_human", arguments: { task: "T-CH", reason: "denied-again" } } },
      ],
    });
    const needsHumanRes = needsHumanCall[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(needsHumanRes.isError, true, needsHumanRes.content[0].text);
    assert.match(needsHumanRes.content[0].text, /denied-again/);
    const ledgerAfter = readFileSync(join(stateDir, "projects", reg.slug, "ledger.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(ledgerAfter.some((e) => e.event === "needs_human"), true, "lead_needs_human still records its needs_human Ledger line");
    const mailboxAfterNeedsHuman = readLeadMailbox(mailboxPath);
    const supervisorItemsAfterNeedsHuman = [...mailboxAfterNeedsHuman.supervisorQueued, ...(mailboxAfterNeedsHuman.supervisorInFlight ? mailboxAfterNeedsHuman.supervisorInFlight.items : [])];
    assert.equal(supervisorItemsAfterNeedsHuman.length, 0, "a Lead-originated needs_human recording wakes no Supervisor mail either");

    // 4. lead_report_to_supervisor still wakes the Supervisor with the structured
    //    question — the one sanctioned writer of to:supervisor mail (User Story 8).
    const reportCall = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir, "--home", homeDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_report_to_supervisor", arguments: { message: "T-CH is blocked on a foundation premise; ruling needed on the adapter boundary." } } },
      ],
    });
    const reportRes = reportCall[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(reportRes.isError, true, reportRes.content[0].text);
    assert.match(reportRes.content[0].text, /end your turn/i);
    assert.ok(
      sent.some((p) => p.agentId === supervisor.id && p.text.includes("ruling needed on the adapter boundary")),
      "lead_report_to_supervisor still wakes the Supervisor",
    );
    const mailboxAfterReport = readLeadMailbox(mailboxPath);
    const reportItems = [...mailboxAfterReport.supervisorQueued, ...(mailboxAfterReport.supervisorInFlight ? mailboxAfterReport.supervisorInFlight.items : [])].filter((m) => m.from === "lead");
    assert.equal(reportItems.length, 1, "the report lands as the single Lead-written Supervisor item");
    assert.equal(reportItems[0]?.kind, "report");
  } finally {
    spool.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("v0.0.31 (ADR 0017 §6): an offline agent_claim deduplicates through the bridge and spool-timeout instructs stop-and-end-turn, leaving the single request queued", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-offline-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const spoolRoot = join(stateDir, "spool");
  const correlations = new CorrelationRegistry(stateDir);
  const agentCorr = correlations.issue({
    role: "agent",
    projectSlug: "proj",
    projectRoot: repoDir,
    task: "t-off-1",
    agentId: "agent-off-1",
  });

  // No spool watcher on this home — the plugin process is "stopped". The
  // bridge's wait is tightened through its test seam env so the round trip
  // times out in 1s instead of the 600s default.
  try {
    const responses = await runMcpSession({
      args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      env: { PATH: process.env.PATH, PASEO_FACTORY_SPOOL_WAIT_MS: "1000" },
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_claim", arguments: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agent_claim", arguments: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } } },
      ],
    });

    const requestIdOf = (index: number): string => {
      const result = responses[index].result as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(result.isError, true, "the timed-out agent_claim is an error result");
      const text = result.content[0].text;
      assert.match(text, /spool-timeout/);
      assert.match(text, /No reply from the factory plugin after 1s/);
      assert.match(text, /remains queued in spool\/requests\//);
      assert.match(text, /DO NOT retry or call this tool again/);
      assert.match(text, /end your turn immediately/);
      const id = /request (\S+) remains queued/.exec(text)?.[1];
      assert.ok(id, "the message names the queued request's id");
      return id;
    };
    const firstId = requestIdOf(0);
    const secondId = requestIdOf(1);
    assert.equal(secondId, firstId, "the retried claim deduplicated onto the one pending request");

    // The single deduplicated request file stays durably queued in spool/requests/.
    const queued = readdirSync(join(spoolRoot, "requests")).filter((name) => name.endsWith(".json"));
    assert.deepEqual(queued, [`${firstId}.json`], "exactly ONE request file remains queued");
    const repliesDir = join(spoolRoot, "replies");
    assert.equal(existsSync(repliesDir) ? readdirSync(repliesDir).length : 0, 0, "no reply was written — the plugin is stopped");
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Lead MCP contracts expose no Fresh-eyes option and never forward legacy opt-ins", async (t) => {
  const repoDir = makeGitRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "factory-bridge-retired-eye-"));
  t.after(() => { rmSync(repoDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
  const factory = createFactory({ stateDir, eyeCliProbe: () => true });
  const registration = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(registration.ok);
  // v0.0.92 production parity: the registry routes the contracts onto the
  // Project's isolated ledger; assertions read the Project's Factory.
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const lead = new CorrelationRegistry(stateDir).issue({ role: "lead", projectSlug: registration.ok ? registration.slug : "demo", projectRoot: repoDir, agentId: "lead-1" });
  const spool = startSpool(stateDir, factory, { registry, pollMs: 10 });
  t.after(() => spool.stop());
  const responses = await runMcpSession({
    args: ["--correlation", lead.correlationId, "--state-dir", stateDir], cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "DEFAULT", gate: "true", artifact: "README.md", description: brief4("Default no-fresh-eyes contract") } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "LEGACY", gate: "true", artifact: "README.md", freshEyes: true, fresh_eyes: true, description: brief4("Legacy opt-in contract") } } },
    ],
  });
  const tools = (responses[0]!.result as { tools: Array<{ name: string, inputSchema: { properties: Record<string, unknown> } }> }).tools;
  const contract = tools.find((tool) => tool.name === "lead_set_contract")!;
  assert.equal(contract.inputSchema.properties.freshEyes, undefined);
  assert.equal(contract.inputSchema.properties.fresh_eyes, undefined);
  for (const response of responses.slice(1)) {
    const result = response.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(result.isError, true, result.content[0]!.text);
    assert.doesNotMatch(result.content[0]!.text, /fresh eyes ON/);
  }
  const projectFactory = registry.factoryForProject(registration.ok ? registration.slug : "demo");
  assert.equal(projectFactory.contractFor("DEFAULT")?.freshEyes, undefined);
  assert.equal(projectFactory.contractFor("LEGACY")?.freshEyes, undefined);
  assert.equal(existsSync(join(stateDir, "ledger.jsonl")), false, "no root ledger exists");
});

test("lead_set_contract carries disposition and resetPeer end-to-end (ADR 0053): the Lead schema advertises both, disposition rides the Contract and kickoff prompt, and the default re-contract preserves the live Peer while resetPeer archives it", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-disposition-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registration = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(registration.ok);
  const slug = registration.ok ? registration.slug : "demo";
  const registry = createFactoryRegistry({ stateDir, root: factory });

  // A daemon whose Peer roster starts empty: the dispatched spawn (step 3)
  // creates the live bound Peer the later re-contracts reconcile against —
  // the mid-flight Peer a Lead updates a Brief on (ADR 0053 §1).
  const archived: string[] = [];
  const createdPrompts: string[] = [];
  const liveAgents = new Map<string, { id: string; status: string; archivedAt: string | null; cwd: string; labels: Record<string, string> }>();
  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const includeArchived = opts?.filter?.includeArchived === true;
        const entries = [...liveAgents.values()]
          .filter((a) => (!includeArchived && a.archivedAt !== null ? false : true))
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      create: async (options: { config: { provider: string }; cwd: string; title: string; labels: Record<string, string>; prompt?: string }) => {
        createdPrompts.push(options.prompt ?? "");
        const id = `peer-created-${createdPrompts.length}`;
        liveAgents.set(id, { id, status: "idle", archivedAt: null, cwd: options.cwd, labels: options.labels });
        return { id };
      },
      ref: (id: string) => ({
        send: async () => ({ messageId: `msg-${id}` }),
        cancel: async () => {},
        archive: async () => {
          archived.push(id);
          const agent = liveAgents.get(id);
          if (agent) liveAgents.set(id, { ...agent, archivedAt: new Date().toISOString() });
          return { archivedAt: new Date().toISOString() };
        },
      }),
    },
  };

  const stopped: string[] = [];
  const spool = startSpool(stateDir, factory, {
    registry,
    pollMs: 10,
    daemon: fakeDaemon as never,
    home: homeDir,
    stopAgent: async (agentId: string) => {
      stopped.push(agentId);
      return { ok: true };
    },
  });
  t.after(() => spool.stop());

  const lead = new CorrelationRegistry(stateDir).issue({ role: "lead", projectSlug: slug, projectRoot: repoDir, agentId: "lead-1" });
  const mcpArgs = ["--correlation", lead.correlationId, "--state-dir", stateDir];
  // Session one: schema, the scout Contract, the spawn, and the default
  // (resetPeer-omitted) reconciliation.
  const responses = await runMcpSession({
    args: mcpArgs,
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "SCOUT-1", gate: "true", disposition: "scout", description: brief4("Reconnoiter the workspace layout") } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["SCOUT-1"] } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "SCOUT-1", gate: "true", disposition: "scout", description: brief4("Reconciled brief after the Scout's challenge") } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "SCOUT-1", gate: "true", artifact: "README.md", description: brief4("Attempted disposition switch without resetPeer") } } },
    ],
  });

  // 1. The Lead schema advertises both fields with the exact ADR 0053 vocabulary.
  const byId = new Map(responses.map((r) => [r.id, r]));
  const tools = (byId.get(1)!.result as { tools: Array<{ name: string, inputSchema: { properties: Record<string, unknown> } }> }).tools;
  const contractTool = tools.find((tool) => tool.name === "lead_set_contract")!;
  assert.deepEqual(
    (contractTool.inputSchema.properties.disposition as { enum?: string[] })?.enum,
    ["engineer", "designer", "architect", "reviewer", "scout"],
    "the disposition property carries the five-value enum",
  );
  assert.equal((contractTool.inputSchema.properties.resetPeer as { type?: string })?.type, "boolean", "the resetPeer property is a boolean");

  const okText = (id: number): string => {
    const result = byId.get(id)!.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(result.isError, true, result.content[0].text);
    return result.content[0].text;
  };

  // 2. The scout disposition rides the Project's contract_set line (the
  //    ledger is append-only; epochs are asserted per line).
  okText(2);
  const projectFactory = registry.factoryForProject(slug);
  const contractSets = () =>
    readFileSync(join(stateDir, "projects", slug, "ledger.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((e) => e.event === "contract_set" && e.task === "SCOUT-1");

  // 3. The dispatched Peer's kickoff prompt names the disposition (the direct-Spool spawn path's promptParts).
  okText(3);
  assert.ok(
    createdPrompts.some((prompt) => /Disposition:\s*scout/i.test(prompt)),
    "the Peer kickoff prompt names the active disposition",
  );

  // 4. Re-contract with resetPeer omitted (same disposition): the Brief updates in place and the
  //    spawned bound Peer survives — no stop, no archive. Switching disposition without resetPeer
  //    is refused with invalid-contract and preserves the bound Peer.
  assert.match(okText(4), /live Peer preserved/i, "the reply names the preserved Peer");
  const fencedRes = byId.get(5)!.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(fencedRes.isError, true, "switching scout -> engineer without resetPeer is refused");
  assert.match(fencedRes.content[0].text, /invalid-contract.*resetPeer: true/);
  const spawnedPeerId = "peer-created-1";
  assert.ok(liveAgents.has(spawnedPeerId), "the spawned Peer exists");
  assert.equal(stopped.length, 0, "no Peer was stopped on the default re-contract");
  assert.equal(archived.length, 0, "no Peer was archived on the default re-contract");
  assert.equal(liveAgents.get(spawnedPeerId)?.archivedAt, null, "the bound Peer is still live and non-archived");
  assert.equal(projectFactory.contractFor("SCOUT-1")?.description, brief4("Reconciled brief after the Scout's challenge"));
  assert.equal(projectFactory.contractFor("SCOUT-1")?.disposition, "scout", "the reconciled epoch preserves the scout disposition");

  // 5. resetPeer: true (a fresh session) cancels and archives the bound Peer.
  const resetResponses = await runMcpSession({
    args: mcpArgs,
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "SCOUT-1", gate: "true", artifact: "README.md", description: brief4("Fresh eyes required"), resetPeer: true } } },
    ],
  });
  const resetRes = (resetResponses[0].result as { isError?: boolean; content: Array<{ text: string }> });
  assert.notEqual(resetRes.isError, true, resetRes.content[0].text);
  assert.doesNotMatch(resetRes.content[0].text, /live Peer preserved/i, "the reset reply names no preservation");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
  assert.deepEqual(stopped, [spawnedPeerId], "the bound Peer was stopped on resetPeer: true");
  assert.ok(archived.includes(spawnedPeerId), "the bound Peer was archived on resetPeer: true");
  assert.equal(projectFactory.contractFor("SCOUT-1")?.description, brief4("Fresh eyes required"), "the fresh epoch landed");
  assert.equal(contractSets().length, 3, "three Contract epochs landed (scout, reconcile, reset)");
  assert.deepEqual(
    contractSets().map((e) => e.disposition ?? "(omitted)"),
    ["scout", "scout", "(omitted)"],
    "the disposition rides the epochs verbatim",
  );
});

test("lead_repoke_agent with message delivers the Lead's ruling into the live Peer session across reconciliation turns (ticket 02, ADR 0053 Decision 3): the schema advertises message, the delivery carries the task/disposition prefix and the updated Brief, and the message-less cap stays verbatim", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-repoke-message-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registration = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(registration.ok);
  const slug = registration.ok ? registration.slug : "demo";
  const registry = createFactoryRegistry({ stateDir, root: factory });

  // The live bound Peer the ruling goes to: the dispatched spawn creates it.
  const sentPrompts: Array<{ id: string; text: string }> = [];
  const liveAgents = new Map<string, { id: string; status: string; archivedAt: string | null; cwd: string; labels: Record<string, string> }>();
  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const includeArchived = opts?.filter?.includeArchived === true;
        const entries = [...liveAgents.values()]
          .filter((a) => (!includeArchived && a.archivedAt !== null ? false : true))
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      create: async (options: { config: { provider: string }; cwd: string; title: string; labels: Record<string, string>; prompt?: string }) => {
        const id = `peer-created-${liveAgents.size + 1}`;
        liveAgents.set(id, { id, status: "idle", archivedAt: null, cwd: options.cwd, labels: options.labels });
        return { id };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sentPrompts.push({ id, text });
          return { messageId: `msg-${sentPrompts.length}` };
        },
        cancel: async () => {},
        archive: async () => ({ archivedAt: new Date().toISOString() }),
      }),
    },
  };
  const spool = startSpool(stateDir, factory, {
    registry,
    pollMs: 10,
    daemon: fakeDaemon as never,
    home: homeDir,
  });
  t.after(() => spool.stop());

  const lead = new CorrelationRegistry(stateDir).issue({ role: "lead", projectSlug: slug, projectRoot: repoDir, agentId: "lead-1" });
  const mcpArgs = ["--correlation", lead.correlationId, "--state-dir", stateDir];
  // Session one: the Brief, the live Peer, the in-place reconciliation, and
  // the two message-bearing ruling turns into that same Peer.
  const responses = await runMcpSession({
    args: mcpArgs,
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "RULING-1", gate: "true", disposition: "architect", description: brief4("Brief v1: design the adapter boundary.") } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["RULING-1"] } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "RULING-1", gate: "true", disposition: "architect", description: brief4("Brief v2 (reconciled): the facade owns the retry policy.") } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "lead_reply_peer", arguments: { task: "RULING-1", agent: "peer-created-1", message: "Ruling (REOPEN_REQUEST foundation): the facade owns the retry policy — drop the caller-side backoff." } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "lead_repoke_agent", arguments: { task: "RULING-1", agent: "peer-created-1", message: "Second turn: green the gate on the reconciled Brief." } } },
    ],
  });
  const byId = new Map(responses.map((r) => [r.id, r]));
  const okText = (id: number): string => {
    const result = byId.get(id)!.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(result.isError, true, result.content[0].text);
    return result.content[0].text;
  };

  // 1. The Lead schema advertises lead_reply_peer with message (AC 6).
  const tools = (byId.get(1)!.result as { tools: Array<{ name: string, inputSchema: { properties: Record<string, unknown> } }> }).tools;
  const repokeTool = tools.find((tool) => tool.name === "lead_reply_peer")!;
  assert.equal((repokeTool.inputSchema.properties.message as { type?: string })?.type, "string", "the message property is a string");

  okText(2); // the Brief
  okText(3); // the live Peer
  okText(4); // the in-place reconciliation
  assert.match(okText(5), /Lead ruling delivered into the live Peer session/, "a daemon-sent ruling claims its delivery");
  assert.match(okText(6), /Lead ruling delivered into the live Peer session/, "ruling turn two — no already-spent");

  // 2. Both ruling turns were delivered into the live Peer session with the
  //    task/disposition prefix and the updated Brief (AC 1, 2, 4).
  const deliveries = sentPrompts.filter((p) => p.id === "peer-created-1");
  assert.equal(deliveries.length, 2, "both reconciliation turns were daemon-sent to the live Peer");
  const first = deliveries[0]?.text ?? "";
  assert.ok(first.includes("Ruling (REOPEN_REQUEST foundation): the facade owns the retry policy — drop the caller-side backoff."), "the delivered text carries the Lead's ruling verbatim");
  assert.ok(first.includes("RULING-1"), "the task context prefixes the ruling");
  assert.ok(first.includes("architect"), "the reconciled epoch's disposition (architect) rides the prefix");
  assert.ok(first.includes("Brief v2 (reconciled): the facade owns the retry policy."), "the updated Brief is named after the lead_set_contract reconciliation");
  assert.ok((deliveries[1]?.text ?? "").includes("Second turn: green the gate on the reconciled Brief."), "the second turn's ruling rode its own delivery");

  // 3. Each turn landed its own dispatch line with ADR 0069 ruling metadata.
  const repokeLines = readFileSync(join(stateDir, "projects", slug, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((e) => e.event === "repoke_dispatched" && e.task === "RULING-1");
  assert.equal(repokeLines.length, 2, "each reconciliation turn landed a repoke_dispatched line");
  assert.ok(repokeLines.every((e) => e.kind === "ruling" && typeof e.message === "string" && e.message.length > 0), "each ruling turn persists kind=ruling and message");

  // 4. Ruling repokes do NOT spend the one-shot denial-stall cap (ADR 0069):
  //    the 1st bare repoke succeeds (`kind: "denial-stall"`), and only a 2nd
  //    bare repoke is refused `already-spent`.
  const bareResponses = await runMcpSession({
    args: mcpArgs,
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_repoke_agent", arguments: { task: "RULING-1", agent: "peer-created-1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_repoke_agent", arguments: { task: "RULING-1", agent: "peer-created-1" } } },
    ],
  });
  const bareFirst = bareResponses[0].result as { isError?: boolean; content: Array<{ text: string }> };
  assert.notEqual(bareFirst.isError, true, bareFirst.content[0].text);
  assert.equal(sentPrompts.filter((p) => p.id === "peer-created-1").length, 3, "the 1st bare repoke after rulings dispatches to the Peer");
  const repokeLinesAfterBare = readFileSync(join(stateDir, "projects", slug, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((e) => e.event === "repoke_dispatched" && e.task === "RULING-1");
  assert.equal(repokeLinesAfterBare.length, 3);
  assert.equal(repokeLinesAfterBare[2]?.kind, "denial-stall");

  const bareSecond = bareResponses[1].result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(bareSecond.isError, true);
  assert.match(bareSecond.content[0].text, /already-spent/);
  assert.equal(sentPrompts.filter((p) => p.id === "peer-created-1").length, 3, "a refused 2nd bare repoke sends nothing");
});

test("the MCP fallback spawn prompt branches on the disposition (ticket 03, ADR 0054 §3): a read-only Peer is fenced with its own evidence and a no-commit claim; the engineer keeps gate + commit + agent_claim", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-fallback-disposition-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registration = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(registration.ok);
  const slug = registration.ok ? registration.slug : "demo";
  const registry = createFactoryRegistry({ stateDir, root: factory });

  const createdPrompts: string[] = [];
  const liveAgents = new Map<string, { id: string; status: string; archivedAt: string | null; cwd: string; labels: Record<string, string> }>();
  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const includeArchived = opts?.filter?.includeArchived === true;
        const entries = [...liveAgents.values()]
          .filter((a) => (!includeArchived && a.archivedAt !== null ? false : true))
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      create: async (options: { config: { provider: string }; cwd: string; title: string; labels: Record<string, string>; prompt?: string }) => {
        createdPrompts.push(options.prompt ?? "");
        const id = `peer-created-${createdPrompts.length}`;
        liveAgents.set(id, { id, status: "idle", archivedAt: null, cwd: options.cwd, labels: options.labels });
        return { id };
      },
      ref: (id: string) => ({
        send: async () => ({ messageId: `msg-${id}` }),
        cancel: async () => {},
        archive: async () => {
          const agent = liveAgents.get(id);
          if (agent) liveAgents.set(id, { ...agent, archivedAt: new Date().toISOString() });
          return { archivedAt: new Date().toISOString() };
        },
      }),
    },
  };
  const spool = startSpool(stateDir, factory, { registry, pollMs: 10, daemon: fakeDaemon as never, home: homeDir });
  t.after(() => spool.stop());

  const lead = new CorrelationRegistry(stateDir).issue({ role: "lead", projectSlug: slug, projectRoot: repoDir, agentId: "lead-1" });
  const responses = await runMcpSession({
    args: ["--correlation", lead.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "REW-1", disposition: "reviewer", description: brief4("Audit the retry facade", "Read-only disposition (reviewer) — 6-Field Handoff with file:line evidence; worktree must remain clean at HEAD.") } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["REW-1"] } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "ENGD-1", gate: "npm test", description: brief4("Land the engineer slice") } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["ENGD-1"] } } },
    ],
  });
  const byId = new Map(responses.map((r) => [r.id, r]));
  const okText = (id: number): string => {
    const result = byId.get(id)!.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(result.isError, true, result.content[0].text);
    return result.content[0].text;
  };
  okText(1); okText(2); okText(3); okText(4);
  assert.equal(createdPrompts.length, 2, "both dispatches spawned their Peer through the fallback path");

  // 1. The read-only fallback prompt: fenced, evidence-carrying, no commit.
  const readOnlyPrompt = createdPrompts[0]!;
  assert.ok(readOnlyPrompt.includes("Disposition: reviewer"), "the disposition header rides the prompt");
  assert.ok(readOnlyPrompt.includes("Read-Only"), "the prompt states the session is Read-Only");
  assert.ok(readOnlyPrompt.includes("read-only-disposition-fence"), "the fence is named");
  assert.ok(readOnlyPrompt.includes("forbids file edits and `git commit`"), "the fence forbids file edits and git commit by name");
  assert.ok(!readOnlyPrompt.includes("commit on branch factory/REW-1"), "the engineer's commit instruction never appears");
  assert.ok(!readOnlyPrompt.includes("--sha"), "no sha flag reaches a read-only Peer");
  assert.ok(readOnlyPrompt.includes("agent_claim"), "the claim invocation is still named");
  assert.ok(readOnlyPrompt.includes("outcome"), "the handoff fields still ride the instruction");
  assert.match(readOnlyPrompt, /blocking defects/, "the reviewer disposition's evidence expectation rides the prompt");

  // 2. The engineer fallback prompt instructs fast slice checks + commit + claim + end turn when queued (topology-blind).
  const engineerPrompt = createdPrompts[1]!;
  assert.ok(
    engineerPrompt.includes(
      "run fast slice checks during TDD (never pre-run the full cumulative Gate), commit on branch factory/ENGD-1, call agent_claim (automated verification runs asynchronously), and end your turn immediately once `queued`.",
    ),
    "the engineer clause avoids pre-running the full cumulative Gate and instructs end-of-turn on queued",
  );
  assert.equal(/GateQueue/.test(engineerPrompt), false, "engineer fallback prompt is topology-blind");
  assert.ok(engineerPrompt.includes("agent_ask"), "engineer fallback prompt includes agent_ask premise-check reminder");
  assert.ok(!engineerPrompt.includes("pass gate `npm test`"), "engineer is never told to pass the full Gate before agent_claim");
  assert.ok(!engineerPrompt.includes("read-only-disposition-fence"), "no read-only fence leaks into the engineer prompt");
});

test("agent_claim carries the mandatory six-field handoff end-to-end (ADR 0053 §4): the schema requires it, a missing field is refused with no Attempt, and a scout claim with no commit walks HEAD to GREEN with the handoff in the report and the Lead's Verdict mail", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-handoff-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });

  const liveAgents = new Map<string, { id: string; status: string; archivedAt: string | null; cwd: string; labels: Record<string, string> }>();
  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string> } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const entries = [...liveAgents.values()]
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      create: async (options: { config: { provider: string }; cwd: string; title: string; labels: Record<string, string>; prompt?: string }) => {
        const id = `peer-created-${liveAgents.size + 1}`;
        liveAgents.set(id, { id, status: "idle", archivedAt: null, cwd: options.cwd, labels: options.labels });
        return { id };
      },
      ref: (id: string) => ({
        send: async () => ({ messageId: `msg-${id}` }),
        cancel: async () => {},
        archive: async () => {},
      }),
    },
  };

  const mailRuntime = createLeadMailRuntime({
    stateDir,
    factory,
    registry,
    daemon: fakeDaemon as never,
    ensureLead: async () => ({ ok: true, agentId: "lead-1", created: false, projectRoot: repoDir, slug: reg.slug }),
    retireLead: async () => ({ ok: true, agentId: "lead-1" }),
  });
  const spool = startSpool(stateDir, factory, {
    registry,
    pollMs: 25,
    leadDispatch: mailRuntime.dispatchLead,
    supervisorDispatch: mailRuntime.dispatchSupervisor,
    supervisorReport: mailRuntime.reportSupervisor,
    peerMail: mailRuntime.notifyPeer,
    daemon: fakeDaemon as never,
  });
  t.after(() => spool.stop());

  const correlations = new CorrelationRegistry(stateDir);
  const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir });
  correlations.associate(leadCorr.correlationId, "lead-1");

  // 1. The Lead contracts a read-only scout Task and dispatches its Peer.
  const leadCall = await runMcpSession({
    args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "lead_set_contract",
          arguments: { task: "RECON-6F", gate: "/usr/bin/true", disposition: "scout", description: brief4("Map the workspace layout") },
        },
      },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["RECON-6F"] } } },
    ],
  });
  for (const res of leadCall) {
    const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(result.isError, true, result.content[0].text);
  }
  const worktreePath = registry.factoryForProject(reg.slug).worktreeFor("RECON-6F");
  assert.ok(worktreePath, "the dispatch allocated the Task worktree");

  // 2. The Peer's session: the schema demands the four required handoff fields;
  //    a claim missing `outcome` is refused without opening an Attempt; the
  //    complete handoff with `commit` omitted walks HEAD to GREEN.
  const agentCorr = correlations.issue({ role: "agent", projectSlug: reg.slug, projectRoot: repoDir, task: "RECON-6F" });
  const handoffArgs = { scope: "read README.md, traced src/entries", verification: "gate ran green; no checks skipped", unknowns: "none — layout confirmed against README" };
  const agentCall = await runMcpSession({
    args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
    cwd: worktreePath,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agent_claim", arguments: handoffArgs } },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "agent_claim", arguments: { ...handoffArgs, outcome: "complete", ownership: "lease returned; findings doc pending" } },
      },
    ],
  });
  const claimTool = (((agentCall[0].result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }> }).tools)
    .find((tool) => tool.name === "agent_claim"))!;
  assert.deepEqual(
    (claimTool.inputSchema.properties.outcome as { enum?: string[] })?.enum,
    ["complete", "partial", "blocked", "reopen"],
    "the outcome property carries the four-value enum",
  );
  assert.equal((claimTool.inputSchema.properties.ownership as { type?: string })?.type, "string", "ownership is the optional fifth property");
  assert.deepEqual(claimTool.inputSchema.required, ["outcome", "scope", "verification", "unknowns"], "the four Peer-authored fields are required");

  const missing = (agentCall[1].result as { isError?: boolean; content: Array<{ text: string }> });
  assert.equal(missing.isError, true, "the handoff-less claim is an error result");
  assert.match(missing.content[0].text, /outcome/, "the refusal names the missing field");

  const claimed = (agentCall[2].result as { isError?: boolean; content: Array<{ text: string }> });
  assert.notEqual(claimed.isError, true, claimed.content[0].text);
  assert.match(claimed.content[0].text, /Status: QUEUED/);
  {
    const projFactory = registry.factoryForProject(reg.slug);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !projFactory.ledger.eventsFor("RECON-6F").some((e) => e.event === "report_written")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(projFactory.ledger.eventsFor("RECON-6F").findLast((e) => e.event === "gate_finished")?.verdict, "green", "the scout claim with no commit ends GREEN");
  }

  // 3. Exactly one Attempt opened — the refused call appended nothing.
  const ledgerLines = readFileSync(join(stateDir, "projects", reg.slug, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const reconEvents = ledgerLines.filter((e) => e.task === "RECON-6F");
  assert.equal(reconEvents.filter((e) => e.event === "claim_reported").length, 1, "the refused call opened no Attempt");
  assert.equal(reconEvents.filter((e) => e.event === "gate_started").length, 1, "the refused call started no Gate");
  const claimLine = reconEvents.find((e) => e.event === "claim_reported");
  assert.equal(claimLine.handoff.outcome, "complete");
  assert.equal(claimLine.handoff.ownership, "lease returned; findings doc pending", "the explicit ownership rides verbatim");
  assert.equal(claimLine.handoff.unknowns, "none — layout confirmed against README");

  // 4. The report renders the six fields with the Snapshot synthesized from the
  //    attempt's own facts — the attested commit, branch, and Task worktree.
  const reportEvt = reconEvents.find((e) => e.event === "report_written");
  assert.ok(reportEvt?.path, "the report event records the report path");
  const report = readFileSync(String(reportEvt.path), "utf8");
  const canonical = [
    "- Outcome: complete",
    "- Snapshot:",
    "- Scope: read README.md, traced src/entries",
    "- Verification: gate ran green; no checks skipped",
    "- Unknown / risk: none — layout confirmed against README",
    "- Ownership: lease returned; findings doc pending",
  ];
  const positions = canonical.map((needle) => report.indexOf(needle));
  assert.ok(positions.every((at) => at !== -1), `all six fields render in the report:\n${report}`);
  assert.ok(positions.every((at, i) => i === 0 || at > positions[i - 1]!), "the six fields render in the canonical order");
  assert.ok(report.includes(worktreePath), "the Snapshot names the Task worktree");

  // 5. The Verdict mail queued to the Lead mailbox carries the handoff verbatim.
  const deadlineMail = Date.now() + 5_000;
  while (Date.now() < deadlineMail) {
    const mailboxNow = readLeadMailbox(join(stateDir, "projects", reg.slug, "mailbox.jsonl"));
    if ([...mailboxNow.queued, ...(mailboxNow.inFlight?.items ?? [])].some((m) => m.kind === "verdict")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const mailboxState = readLeadMailbox(join(stateDir, "projects", reg.slug, "mailbox.jsonl"));
  const verdict = [...mailboxState.queued, ...(mailboxState.inFlight?.items ?? [])].find((m) => m.kind === "verdict");
  assert.ok(verdict, "the verdict mail is queued");
  const mailText = String(verdict.text ?? "");
  assert.ok(mailText.includes("GREEN"), "the mail names the Gate outcome");
  for (const field of canonical) {
    assert.ok(mailText.includes(field), `the verdict mail carries ${field.split(":")[0]} verbatim`);
  }
});

test("agent_claim on an engineer Task over MCP never forges the mandatory commit (ADR 0053 §4): omitted is refused by the factory's admission with no Attempt, the explicit commit claims GREEN", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-engineer-commit-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });

  const liveAgents = new Map<string, { id: string; status: string; archivedAt: string | null; cwd: string; labels: Record<string, string> }>();
  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const entries = [...liveAgents.values()]
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      create: async (options: { config: { provider: string }; cwd: string; title: string; labels: Record<string, string>; prompt?: string }) => {
        const id = `peer-created-${liveAgents.size + 1}`;
        liveAgents.set(id, { id, status: "idle", archivedAt: null, cwd: options.cwd, labels: options.labels });
        return { id };
      },
      ref: (id: string) => ({
        send: async () => ({ messageId: `msg-${id}` }),
        cancel: async () => {},
        archive: async () => {},
      }),
    },
  };
  const spool = startSpool(stateDir, factory, { registry, pollMs: 25, daemon: fakeDaemon as never });
  t.after(() => spool.stop());

  const correlations = new CorrelationRegistry(stateDir);
  const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir });
  correlations.associate(leadCorr.correlationId, "lead-1");
  // An engineer Task (the disposition default, stated explicitly here).
  const leadCall = await runMcpSession({
    args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "ENG-1", gate: "/usr/bin/true", artifact: "README.md", disposition: "engineer", description: brief4("Land the engineer slice") } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["ENG-1"] } } },
    ],
  });
  for (const res of leadCall) {
    const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(result.isError, true, result.content[0].text);
  }
  const worktreePath = registry.factoryForProject(reg.slug).worktreeFor("ENG-1");
  assert.ok(worktreePath, "the dispatch allocated the Task worktree");

  const agentCorr = correlations.issue({ role: "agent", projectSlug: reg.slug, projectRoot: repoDir, task: "ENG-1" });
  const handoff = { outcome: "complete", scope: "s", verification: "v", unknowns: "none" };
  // 1. `commit` omitted: the bridge forwards the omission — the factory's
  //    admission refuses the engineer claim; no Attempt opens.
  const refused = await runMcpSession({
    args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
    cwd: worktreePath,
    requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_claim", arguments: handoff } }],
  });
  const refusal = refused[0].result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(refusal.isError, true, "the commit-less engineer claim is an error result");
  assert.match(refusal.content[0].text, /invalid-claim/, "the refusal carries the factory's admission code");
  assert.match(refusal.content[0].text, /mandatory for the engineer disposition/, "the refusal names the engineer commit law");

  // 2. The explicit commit claims GREEN on the same Task.
  const engSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktreePath, encoding: "utf8" }).trim();
  const claimed = await runMcpSession({
    args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
    cwd: worktreePath,
    requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_claim", arguments: { ...handoff, commit: engSha } } }],
  });
  const claimRes = claimed[0].result as { isError?: boolean; content: Array<{ text: string }> };
  assert.notEqual(claimRes.isError, true, claimRes.content[0].text);
  assert.match(claimRes.content[0].text, /Status: QUEUED/);
  {
    const projFactory = registry.factoryForProject(reg.slug);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !projFactory.ledger.eventsFor("ENG-1").some((e) => e.event === "report_written")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(projFactory.ledger.eventsFor("ENG-1").findLast((e) => e.event === "gate_finished")?.verdict, "green");
  }

  // 3. The refused call opened exactly no Attempt; the attested claim opened one.
  const ledgerLines = readFileSync(join(stateDir, "projects", reg.slug, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const engEvents = ledgerLines.filter((e) => e.task === "ENG-1");
  assert.equal(engEvents.filter((e) => e.event === "claim_reported").length, 1, "only the commit-attesting claim opened an Attempt");
  assert.equal(engEvents.filter((e) => e.event === "gate_started").length, 1, "the refused claim started no Gate");
  assert.equal(engEvents.find((e) => e.event === "claim_reported").sha, engSha, "the claim attests the explicit commit");
});

test("lead_verify claims through the bridge with the mechanical marker and no forged handoff (ADR 0053 §4 scope): the report names the Lead's re-run and renders no Peer Outcome", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-lead-verify-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });

  const liveAgents = new Map<string, { id: string; status: string; archivedAt: string | null; cwd: string; labels: Record<string, string> }>();
  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string> } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const entries = [...liveAgents.values()]
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      create: async (options: { config: { provider: string }; cwd: string; title: string; labels: Record<string, string>; prompt?: string }) => {
        const id = `peer-created-${liveAgents.size + 1}`;
        liveAgents.set(id, { id, status: "idle", archivedAt: null, cwd: options.cwd, labels: options.labels });
        return { id };
      },
      ref: (id: string) => ({
        send: async () => ({ messageId: `msg-${id}` }),
        cancel: async () => {},
        archive: async () => {},
      }),
    },
  };
  const spool = startSpool(stateDir, factory, { registry, pollMs: 25, daemon: fakeDaemon as never });
  t.after(() => spool.stop());

  const correlations = new CorrelationRegistry(stateDir);
  const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir });
  correlations.associate(leadCorr.correlationId, "lead-1");
  const leadCall = await runMcpSession({
    args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "ENG-LV", gate: "/usr/bin/true", artifact: "README.md", description: brief4("Land the lead_verify slice") } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["ENG-LV"] } } },
    ],
  });
  for (const res of leadCall) {
    const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(result.isError, true, result.content[0].text);
  }
  const worktreePath = registry.factoryForProject(reg.slug).worktreeFor("ENG-LV");
  assert.ok(worktreePath, "the dispatch allocated the Task worktree");

  // The Lead's mechanical re-verification at the worktree HEAD — no commit
  // argument, no handoff: the bridge sends the `lead_verify` marker alone.
  const verifyCall = await runMcpSession({
    args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_verify", arguments: { task: "ENG-LV" } } }],
  });
  const verifyRes = verifyCall[0].result as { isError?: boolean; content: Array<{ text: string }> };
  assert.notEqual(verifyRes.isError, true, verifyRes.content[0].text);
  const reply = JSON.parse(verifyRes.content[0].text) as { ok: boolean; status?: string; verdict?: string; reportPath?: string };
  assert.equal(reply.ok, true);
  assert.equal(reply.status, "queued");
  {
    const projFactory = registry.factoryForProject(reg.slug);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !projFactory.ledger.eventsFor("ENG-LV").some((e) => e.event === "report_written")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(projFactory.ledger.eventsFor("ENG-LV").findLast((e) => e.event === "gate_finished")?.verdict, "green");
  }

  const ledgerLines = readFileSync(join(stateDir, "projects", reg.slug, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const claimLine = ledgerLines.find((e) => e.event === "claim_reported" && e.task === "ENG-LV");
  assert.ok(claimLine, "the mechanical claim opened its Attempt");
  assert.equal(claimLine.mechanical, "lead_verify", "the claim line carries the mechanical marker");
  assert.equal(claimLine.handoff, undefined, "no synthetic handoff is forged onto the Lead's re-run");

  const reportEvt = ledgerLines.find((e) => e.event === "report_written" && e.task === "ENG-LV");
  const report = readFileSync(String(reportEvt.path), "utf8");
  assert.match(report, /- Lead verification \(`lead_verify`\): mechanical re-run of the Contract Gate by the Lead — no Peer handoff on this claim/);
  assert.doesNotMatch(report, /- Outcome:/, "the report renders no Peer outcome for the mechanical re-run");
  assert.match(report, /- Verdict: GREEN/);
});

test("lead_accept_task on a GREEN read-only Task closes merge-free (ADR 0053 §3): attempt_accepted with no landing, the Peer archived, the Task worktree removed, and <project-root>'s HEAD untouched", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-readonly-accept-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registration = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(registration.ok);
  const slug = registration.ok ? registration.slug : "demo";
  const registry = createFactoryRegistry({ stateDir, root: factory });

  const archived: string[] = [];
  const liveAgents = new Map<string, { id: string; status: string; archivedAt: string | null; cwd: string; labels: Record<string, string> }>();
  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const entries = [...liveAgents.values()]
          .filter((a) => (opts?.filter?.includeArchived === true ? true : a.archivedAt === null))
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      create: async (options: { config: { provider: string }; cwd: string; title: string; labels: Record<string, string>; prompt?: string }) => {
        const id = `peer-created-${liveAgents.size + 1}`;
        liveAgents.set(id, { id, status: "idle", archivedAt: null, cwd: options.cwd, labels: options.labels });
        return { id };
      },
      ref: (id: string) => ({
        send: async () => ({ messageId: `msg-${id}` }),
        cancel: async () => {},
        archive: async () => {
          archived.push(id);
          const agent = liveAgents.get(id);
          if (agent) liveAgents.set(id, { ...agent, archivedAt: new Date().toISOString() });
          return { archivedAt: new Date().toISOString() };
        },
      }),
    },
  };
  const spool = startSpool(stateDir, factory, { registry, pollMs: 10, daemon: fakeDaemon as never, home: homeDir });
  t.after(() => spool.stop());

  const correlations = new CorrelationRegistry(stateDir);
  const lead = correlations.issue({ role: "lead", projectSlug: slug, projectRoot: repoDir, agentId: "lead-ro" });
  const headAt = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  // 1. The Lead contracts the Task read-only (scout) and dispatches its Peer.
  const headBefore = headAt();
  const leadCall = await runMcpSession({
    args: ["--correlation", lead.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "RO-ACC", gate: "/usr/bin/true", disposition: "scout", description: brief4("Reconnoiter the module boundaries") } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["RO-ACC"] } } },
    ],
  });
  const okText = (response: Record<string, unknown>, context: string): string => {
    const result = response.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(result.isError, true, `${context}: ${result.content[0].text}`);
    return result.content[0].text;
  };
  okText(leadCall[0], "the scout contract");
  okText(leadCall[1], "the scout dispatch");
  const projectFactory = registry.factoryForProject(slug);
  const worktree = projectFactory.worktreeFor("RO-ACC");
  assert.ok(typeof worktree === "string", "the scout dispatch allocated the Task worktree");
  assert.ok(existsSync(worktree), "the Task worktree exists before acceptance");

  // 2. The read-only Peer claims at the worktree HEAD — no new commit, but
  //    with the mandatory 6-Field Handoff (ADR 0053 §4, ticket 04): `commit`
  //    omitted is the read-only Peer's word, the four handoff fields are not.
  const agentCorr = correlations.issue({ role: "agent", projectSlug: slug, projectRoot: repoDir, task: "RO-ACC", agentId: "peer-ro" });
  const agentCall = await runMcpSession({
    args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
    cwd: worktree!,
    requests: [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "agent_claim",
          arguments: {
            outcome: "complete",
            scope: "read README.md and traced the module boundaries from the worktree HEAD",
            verification: "gate ran green at the worktree HEAD; no new commit — read-only disposition",
            unknowns: "none",
          },
        },
      },
    ],
  });
  assert.match(okText(agentCall[0], "the read-only claim"), /Status: QUEUED/);
  {
    const projFactory = registry.factoryForProject(slug);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !projFactory.ledger.eventsFor("RO-ACC").some((e) => e.event === "report_written")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(projFactory.ledger.eventsFor("RO-ACC").findLast((e) => e.event === "gate_finished")?.verdict, "green", "the read-only claim ends GREEN at the worktree HEAD");
  }

  // 3. Lead acceptance: merge-free. No landing fields, HEAD untouched, the
  //    Peer archived, the Task worktree removed.
  const acceptCall = await runMcpSession({
    args: ["--correlation", lead.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_merge", arguments: { task: "RO-ACC", attempt: 1 } } }],
  });
  const acceptText = okText(acceptCall[0], "the read-only acceptance");
  assert.match(acceptText, /accepted/i);
  assert.doesNotMatch(acceptText, /landed into <project-root>/, "the reply names no landing");
  const accepted = readFileSync(join(stateDir, "projects", slug, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .findLast((e) => e.event === "attempt_accepted" && e.task === "RO-ACC") as Record<string, unknown> | undefined;
  assert.ok(accepted, "attempt_accepted recorded");
  assert.equal("landing" in (accepted ?? {}), false, "the read-only acceptance carries no landing field");
  assert.equal("landingNote" in (accepted ?? {}), false, "the read-only acceptance carries no landingNote field");
  assert.equal(headAt(), headBefore, "<project-root>'s HEAD is unchanged — no branch merge ran");
  const merges = execFileSync("git", ["log", "--oneline", "--merges", "-3"], { cwd: repoDir, encoding: "utf8" });
  assert.doesNotMatch(merges, /factory\/RO-ACC/, "no factory/RO-ACC merge commit exists");
  await untilBridge(() => assert.equal(existsSync(worktree), false, "the read-only Task worktree is removed"));
  await untilBridge(() => assert.ok(archived.length > 0, "the read-only Task's Peer is archived on acceptance"));
});

/** Bounded retry for the bridge's asynchronous spool effects (file removal, archive). */
async function untilBridge(assertion: () => void, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      assertion();
      return;
    } catch (err) {
      if (Date.now() >= deadline) throw err;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
  }
}

test("bridge default Spool wait is 600 seconds, including an invalid override", async (t) => {
  const repoDir = makeGitRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "factory-bridge-wait-"));
  t.after(() => { rmSync(repoDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
  const clock = join(stateDir, "clock.mjs");
  // Advance wall time at the process boundary; exercise the real timeout response without a ten-minute wait.
  writeFileSync(clock, "let now = Date.now(); Date.now = () => (now += 601_000);\n");
  const agent = new CorrelationRegistry(stateDir).issue({ role: "agent", projectSlug: "demo", projectRoot: repoDir, task: "WAIT", agentId: "agent-1" });
  for (const override of ["", "invalid"]) {
    const responses = await runMcpSession({
      args: ["--correlation", agent.correlationId, "--state-dir", stateDir], cwd: repoDir,
      env: { ...process.env, NODE_OPTIONS: `--import=${clock}`, PASEO_FACTORY_SPOOL_WAIT_MS: override },
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_claim", arguments: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } } }],
    });
    const result = responses[0]!.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /No reply from the factory plugin after 600s/);
  }
});

test("bridge Task allocation inherits root dependencies and keeps them clean", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-deps-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  writeFileSync(join(repoDir, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repoDir, ".worktreeinclude"), "runtime/**/*.json\n.env.local\n");
  execFileSync("git", ["add", ".gitignore", ".worktreeinclude"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "ignore installed dependencies"], { cwd: repoDir });
  const rootDependencies = join(repoDir, "node_modules");
  mkdirSync(rootDependencies);
  writeFileSync(join(rootDependencies, "root-package"), "root install\n");
  mkdirSync(join(repoDir, "runtime/deep"), { recursive: true });
  writeFileSync(join(repoDir, "runtime/config.json"), "selected at root\n");
  writeFileSync(join(repoDir, "runtime/deep/config.json"), "selected nested\n");
  writeFileSync(join(repoDir, ".env.local"), "selected env\n");
  writeFileSync(join(repoDir, "private.txt"), "unselected private content\n");
  writeFileSync(join(repoDir, "runtime/private.txt"), "unselected nested private content\n");
  const copiedBridge = join(homeDir, "bridge.mjs");
  copyFileSync(BRIDGE_BIN, copiedBridge);
  copyFileSync(resolve(import.meta.dirname, "../plugin/bin/ledger-project.mjs"), join(homeDir, "ledger-project.mjs"));
  copyFileSync(resolve(import.meta.dirname, "../plugin/bin/project.mjs"), join(homeDir, "project.mjs"));
  copyFileSync(resolve(import.meta.dirname, "../plugin/bin/worktree-policy.mjs"), join(homeDir, "worktree-policy.mjs"));
  const commonExclude = readFileSync(join(repoDir, ".git", "info", "exclude"), "utf8");
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  // v0.0.92 production parity: the Contract lives in the Project's isolated
  // ledger (ADR 0045 §1), and the Spool routes through the registry.
  const registry = createFactoryRegistry({ stateDir, root: factory });
  registry.factoryForProject(reg.slug).setContract({ task: "deps", workspace: repoDir, gate: "true", artifact: "README.md", scope: ["README.md"] });
  const correlation = new CorrelationRegistry(stateDir).issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir });
  const spool = startSpool(stateDir, factory, { registry, pollMs: 25 });
  const spawnTask = async () => {
    const responses = await runMcpSession({
      script: copiedBridge,
      args: ["--correlation", correlation.correlationId, "--state-dir", stateDir, "--home", homeDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["deps"] } } }],
    });
    const result = responses[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(result.isError, true, result.content[0].text);
    const worktree = registry.factoryForProject(reg.slug).worktreeFor("deps");
    assert.ok(worktree);
    return worktree;
  };
  try {
    const worktree = await spawnTask();
    assert.equal(existsSync(join(worktree, "private.txt")), false);
    assert.equal(existsSync(join(worktree, "runtime/private.txt")), false);
    assert.equal(readFileSync(join(worktree, "runtime/config.json"), "utf8"), "selected at root\n");
    assert.equal(readFileSync(join(worktree, "runtime/deep/config.json"), "utf8"), "selected nested\n");
    assert.equal(readFileSync(join(worktree, ".env.local"), "utf8"), "selected env\n");
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: worktree, encoding: "utf8" }).trim(), "");
    const inherited = join(worktree, "node_modules");
    assert.equal(lstatSync(inherited).isSymbolicLink(), true);
    assert.equal(realpathSync(inherited), realpathSync(rootDependencies));
    assert.equal(readFileSync(join(inherited, "root-package"), "utf8"), "root install\n");
    // A resumed task keeps its commits and gains dependencies if the previous
    // allocation predated the root install (or its inherited link was removed).
    writeFileSync(join(worktree, "README.md"), "# task progress\n");
    execFileSync("git", ["add", "README.md"], { cwd: worktree });
    execFileSync("git", ["commit", "-m", "task progress"], { cwd: worktree });
    const taskHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();
    unlinkSync(inherited);
    assert.equal(await spawnTask(), worktree);
    assert.equal(lstatSync(inherited).isSymbolicLink(), true, "reuse also inherits missing dependencies");
    assert.equal(realpathSync(inherited), realpathSync(rootDependencies));
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim(), taskHead);
    unlinkSync(inherited);
    mkdirSync(inherited);
    writeFileSync(join(inherited, "task-package"), "task installation\n");
    await spawnTask();
    assert.equal(lstatSync(inherited).isDirectory(), true, "reuse preserves a real task installation");
    assert.equal(readFileSync(join(inherited, "task-package"), "utf8"), "task installation\n");
    assert.equal(existsSync(join(inherited, "root-package")), false, "root packages do not overwrite task dependencies");

    rmSync(inherited, { recursive: true });
    const alternate = join(homeDir, "alternate-dependencies");
    mkdirSync(alternate);
    symlinkSync(alternate, inherited, "dir");
    await spawnTask();
    assert.equal(realpathSync(inherited), realpathSync(alternate), "reuse preserves an existing dependency link");
    rmSync(alternate, { recursive: true });
    await spawnTask();
    assert.equal(readlinkSync(inherited), alternate, "a dangling existing link is not replaced either");
    assert.equal(readFileSync(join(rootDependencies, "root-package"), "utf8"), "root install\n");
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: worktree, encoding: "utf8" }).trim(), "");
    assert.equal(readFileSync(join(repoDir, ".git", "info", "exclude"), "utf8"), commonExclude);
    assert.equal(readFileSync(join(repoDir, ".gitignore"), "utf8"), "node_modules/\n");
  } finally {
    spool.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("MCP Lead acceptance binds its authenticated role despite forged attribution arguments", async (t) => {
  const repoDir = makeGitRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "factory-mcp-auth-"));
  t.after(() => { rmSync(repoDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.ok(reg.ok);
  const factory = createFactory({ stateDir });
  // v0.0.92 production parity: the seeded history and the acceptance land in
  // the Project's isolated ledger through the registry-routed Spool.
  const factoryRegistry = createFactoryRegistry({ stateDir, root: factory });
  const projectFactory = factoryRegistry.factoryForProject(reg.slug);
  projectFactory.setContract({ task: "mcp-bound", workspace: repoDir, gate: "true", artifact: "README.md" });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  await projectFactory.claim({ task: "mcp-bound", sha, handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } });
  projectFactory.ledger.append({ event: "fresh_eyes_written", task: "mcp-bound", attempt: 1, model: "eye", outcome: "concern", finding: "Owner decision needed", durationMs: 1 });
  const denial = projectFactory.ledger.append({ event: "permit_denied", task: "mcp-bound", agent: "peer", name: "Bash", kind: "tool", rule: "scope", reason: "denied" });
  const poke = projectFactory.ledger.append({ event: "repoke_dispatched", task: "mcp-bound", agent: "peer" });
  projectFactory.ledger.append({ event: "needs_human", task: "mcp-bound", reason: "denied-again", evidence: { denial: denial.seq, repoke: poke.seq } });
  const registry = new CorrelationRegistry(stateDir);
  const lead = registry.issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir, agentId: "mcp-lead" });
  const supervisor = registry.issue({ role: "supervisor", projectSlug: reg.slug, projectRoot: repoDir, agentId: "mcp-supervisor" });
  const spool = startSpool(stateDir, factory, { registry: factoryRegistry, pollMs: 10 });
  t.after(() => spool.stop());
  const refused = await runMcpSession({
    args: ["--correlation", lead.correlationId, "--state-dir", stateDir], cwd: repoDir,
    requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_merge", arguments: { task: "mcp-bound", attempt: 1, by: "owner", submitter: "owner" } } }],
  });
  const denied = refused[0]!.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(denied.isError, true);
  assert.match(denied.content[0]!.text, /lead-accept-refused/);
  assert.equal(projectFactory.ledger.eventsFor("mcp-bound").some((event) => event.event === "attempt_accepted"), false);
  const allowed = await runMcpSession({
    args: ["--correlation", supervisor.correlationId, "--state-dir", stateDir], cwd: repoDir,
    requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "supervisor_accept_task", arguments: { task: "mcp-bound", attempt: 1 } } }],
  });
  const accepted = allowed[0]!.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.notEqual(accepted.isError, true);
  const acceptance = projectFactory.ledger.eventsFor("mcp-bound").find(event => event.event === "attempt_accepted");
  assert.equal(acceptance?.accepted_by, "supervisor");
  assert.equal(existsSync(join(stateDir, "ledger.jsonl")), false, "no root ledger exists");
});

test("bridge lead_dispatch_agent resolves real system git and ignores a broken <stateDir>/bin/git shim on PATH", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-realgit-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  // Put a broken <stateDir>/bin/git first on PATH (simulating a stale/broken git shim)
  const brokenBinDir = join(stateDir, "bin");
  mkdirSync(brokenBinDir, { recursive: true });
  writeFileSync(
    join(brokenBinDir, "git"),
    "#!/bin/sh\necho \"Error: Cannot find module '/deleted/git-shim.mjs'\" >&2\nexit 1\n",
    { mode: 0o755 },
  );

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  // v0.0.92 production parity: the Contract lives in the Project's isolated
  // ledger, the Spool routes through the registry, and the worktree registers
  // on the Project's Factory (ADR 0045 §1).
  const registry = createFactoryRegistry({ stateDir, root: factory });
  registry.factoryForProject(reg.slug).setContract({
    task: "T-01",
    workspace: repoDir,
    gate: "/usr/bin/true",
    artifact: "README.md",
  });
  const leadCorr = new CorrelationRegistry(stateDir).issue({
    role: "lead",
    projectSlug: reg.slug,
    projectRoot: repoDir,
    agentId: "lead-realgit-1",
  });
  const spool = startSpool(stateDir, factory, { registry, pollMs: 20 });
  t.after(() => spool.stop());

  const responses = await runMcpSession({
    args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir, "--home", homeDir],
    cwd: repoDir,
    env: {
      PATH: `${brokenBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      PASEO_FACTORY_STATE_DIR: stateDir,
      PASEO_FACTORY_SEAT: "lead",
    },
    requests: [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "lead_dispatch_agent",
          arguments: { tasks: ["T-01"], workspace: repoDir },
        },
      },
    ],
  });

  const spawnRes = responses[0]!.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.notEqual(spawnRes.isError, true, `Expected lead_dispatch_agent to succeed even with broken <stateDir>/bin/git, got: ${spawnRes.content[0]?.text}`);
  const worktree = registry.factoryForProject(reg.slug).worktreeFor("T-01");
  assert.ok(worktree && existsSync(worktree), "Task worktree was allocated using real system git");
});

test("MCP lead_dispatch_agent routes directly through Spool even when endpoint.sock and factory.mjs exist", async t => {
  const home = mkdtempSync(join(tmpdir(), "factory-bridge-background-"));
  const stateDir = join(home, "plugin-state", "paseo-factory"), repo = makeGitRepo();
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); });
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const project = ensureProjectRegistered(stateDir, repo);
  assert.ok(project.ok); if (!project.ok) return;
  const registry = createFactoryRegistry({ stateDir, root: factory });
  t.after(() => registry.stop());
  const projectFactory = registry.factoryForProject(project.slug);
  projectFactory.setContract({ task: "specialist", workspace: repo, gate: "true" });
  const correlation = new CorrelationRegistry(stateDir).issue({ role: "lead", projectSlug: project.slug, projectRoot: repo, agentId: "lead-fixture" });
  const bin = join(home, "fixture-bin"); mkdirSync(bin);
  copyFileSync(BRIDGE_BIN, join(bin, "bridge.mjs"));
  copyFileSync(resolve(import.meta.dirname, "../plugin/bin/ledger-project.mjs"), join(bin, "ledger-project.mjs"));
  copyFileSync(resolve(import.meta.dirname, "../plugin/bin/project.mjs"), join(bin, "project.mjs"));
  copyFileSync(resolve(import.meta.dirname, "../plugin/bin/worktree-policy.mjs"), join(bin, "worktree-policy.mjs"));
  writeFileSync(join(home, "endpoint.sock"), "fixture presence marker");
  const driverSentinel = join(home, "driver-was-spawned");
  writeFileSync(join(bin, "factory.mjs"), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(driverSentinel)}, 'spawned');\n`);

  const createdAgents: Array<{ provider: string; labels?: Record<string, string>; prompt?: string }> = [];
  const fakeDaemon = {
    agents: {
      list: async () => ({ entries: [] }),
      create: async (input: { config: { provider: string }; labels?: Record<string, string>; prompt?: string }) => {
        createdAgents.push({
          provider: input.config.provider,
          ...(input.labels ? { labels: input.labels } : {}),
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        });
        return { id: "peer-specialist-1" };
      },
      ref: () => ({
        send: async () => ({ messageId: "m-1" }),
      }),
    },
  };
  const spool = startSpool(stateDir, factory, { registry, pollMs: 20, daemon: fakeDaemon as never });
  t.after(() => spool.stop());

  const responses = await runMcpSession({
    script: join(bin, "bridge.mjs"),
    cwd: repo,
    args: ["--home", home, "--state-dir", stateDir, "--correlation", correlation.correlationId],
    requests: [{
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "lead_dispatch_agent", arguments: { tasks: ["specialist"], provider: "claude/pm-frozen" } },
    }],
  });
  assert.ok(responses[0].result, JSON.stringify(responses));
  const result = responses[0].result as { isError?: boolean; content: { text: string }[] };
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.match(result.content[0].text, /Working Agent spawn dispatched/);
  assert.equal(existsSync(driverSentinel), false, "MCP lead_dispatch_agent must never spawn driver.mjs even when endpoint.sock exists");
  assert.equal(createdAgents.length, 1);
  assert.equal(createdAgents[0]!.provider, "claude/pm-frozen");
  assert.ok((createdAgents[0]!.prompt ?? "").includes("specialist"));
  assert.equal(projectFactory.ledger.eventsFor("specialist").some((e) => e.event === "spawn_dispatched" && e.provider === "claude/pm-frozen"), true);
});

test("MCP lead_needs_human supports stalled-life-signal and epoch-scoped attempt-ceiling (A2)", async t => {
  const home = mkdtempSync(join(tmpdir(), "factory-bridge-needs-human-"));
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const repo = makeGitRepo();
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); });
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const project = ensureProjectRegistered(stateDir, repo);
  assert.ok(project.ok); if (!project.ok) return;
  const registry = createFactoryRegistry({ stateDir, root: factory });
  t.after(() => registry.stop());
  const projectFactory = registry.factoryForProject(project.slug);
  const correlation = new CorrelationRegistry(stateDir).issue({ role: "lead", projectSlug: project.slug, projectRoot: repo, agentId: "lead-nh-1" });
  const spool = startSpool(stateDir, factory, { registry, pollMs: 20 });
  t.after(() => spool.stop());

  // Task 1: stalled-life-signal resolves { contract: contract.seq }
  const cStall = projectFactory.setContract({ task: "T-STALL", workspace: repo, gate: "true" });

  // Task 2: Epoch 1 with 3 attempts (1, 2, 3) passes end-to-end through Spool
  projectFactory.setContract({ task: "T-CEIL-1", workspace: repo, gate: "false" });
  const redHandoff = { outcome: "complete" as const, scope: "s", verification: "v", unknowns: "n" };
  let epoch1RedGateSeq = 0;
  for (let i = 0; i < 3; i += 1) {
    projectFactory.requestSpawn({ task: "T-CEIL-1", provider: "pi/zai/glm-5.3", arity: 1, worktree: repo });
    const claim = await projectFactory.claim({ task: "T-CEIL-1", sha: cStall.base!, agent: "peer-c1", handoff: redHandoff });
    epoch1RedGateSeq = claim.gate.seq;
  }

  // Task 3: Epoch 1 had 2 attempts (1, 2); Epoch 2 has 3 attempts (3, 4, 5) — bridge emits { attempt: 5, gate: lastRedGateSeq }
  projectFactory.setContract({ task: "T-EPOCH", workspace: repo, gate: "false" });
  for (let i = 0; i < 2; i += 1) {
    projectFactory.requestSpawn({ task: "T-EPOCH", provider: "pi/zai/glm-5.3", arity: 1, worktree: repo });
    await projectFactory.claim({ task: "T-EPOCH", sha: cStall.base!, agent: "peer-e1", handoff: redHandoff });
  }
  projectFactory.setContract({ task: "T-EPOCH", workspace: repo, gate: "false" });
  let lastRedAttempt = 0;
  let lastRedGateSeq = 0;
  for (let i = 0; i < 3; i += 1) {
    projectFactory.requestSpawn({ task: "T-EPOCH", provider: "pi/zai/glm-5.3", arity: 1, worktree: repo });
    const claim = await projectFactory.claim({ task: "T-EPOCH", sha: cStall.base!, agent: "peer-e2", handoff: redHandoff });
    lastRedAttempt = claim.attempt;
    lastRedGateSeq = claim.gate.seq;
  }
  assert.equal(lastRedAttempt, 5, "monotonic attempt across epochs reaches 5 on 3rd epoch-2 attempt");

  const responses = await runMcpSession({
    cwd: repo,
    args: ["--home", home, "--state-dir", stateDir, "--correlation", correlation.correlationId],
    requests: [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "lead_needs_human",
          arguments: { task: "T-STALL", reason: "stalled-life-signal", summary: "Peer stalled past 15m" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "lead_needs_human",
          arguments: { task: "T-CEIL-1", reason: "attempt-ceiling", summary: "3 attempts in epoch 1 failed" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "lead_needs_human",
          arguments: { task: "T-EPOCH", reason: "attempt-ceiling", summary: "3 attempts in epoch 2 failed" },
        },
      },
    ],
  });

  const stallRes = responses[0]!.result as { isError?: boolean; content: { text: string }[] };
  assert.notEqual(stallRes.isError, true, stallRes.content[0]?.text);
  const stallEv = projectFactory.ledger.eventsFor("T-STALL").findLast((e) => e.event === "needs_human");
  assert.ok(stallEv && stallEv.event === "needs_human");
  assert.equal(stallEv.reason, "stalled-life-signal");
  assert.deepEqual(stallEv.evidence, { contract: cStall.seq });

  const ceil1Res = responses[1]!.result as { isError?: boolean; content: { text: string }[] };
  assert.notEqual(ceil1Res.isError, true, ceil1Res.content[0]?.text);
  const ceil1Ev = projectFactory.ledger.eventsFor("T-CEIL-1").findLast((e) => e.event === "needs_human");
  assert.ok(ceil1Ev && ceil1Ev.event === "needs_human");
  assert.equal(ceil1Ev.reason, "attempt-ceiling");
  assert.deepEqual(ceil1Ev.evidence, { attempt: 3, gate: epoch1RedGateSeq });

  // Verify bridge.mjs submitted epoch-2 attempt-ceiling evidence { attempt: 5, gate: lastRedGateSeq } to Spool
  const processedDir = join(stateDir, "spool", "processed");
  const processedPayloads = readdirSync(processedDir)
    .map((f) => JSON.parse(readFileSync(join(processedDir, f), "utf8")) as { kind?: string; task?: string; evidence?: unknown })
    .filter((p) => p.kind === "needs_human" && p.task === "T-EPOCH");
  assert.equal(processedPayloads.length, 1);
  assert.deepEqual(processedPayloads[0]!.evidence, { attempt: 5, gate: lastRedGateSeq });
});

test("the MCP catalog is SLP-only: a stale `--mode scrum` argument still serves the SLP schemas and Scrum tools are refused (ADR 0056)", async () => {
  const state = mkdtempSync(join(tmpdir(), "bridge-modes-"));
  try {
    for (const role of ["supervisor", "lead"]) {
      for (const extraArgs of [[], ["--mode", "slp"], ["--mode", "scrum"]]) {
        const onlyScrum = role === "lead" ? "lead_scrum_operation" : "supervisor_scrum_decision";
        const responses = await runMcpSession({ args: ["--state-dir", state, "--role", role, ...extraArgs], requests: [
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: onlyScrum, arguments: {} } },
        ] });
        const tools = (responses[0].result as { tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] }).tools;
        assert.equal(tools.some(t => /scrum/.test(t.name)), false, `${role} ${extraArgs.join(" ")}: no Scrum tool is listed`);
        const properties = tools.find(t => t.name === (role === "lead" ? "lead_set_contract" : "supervisor_dispatch_lead"))!.inputSchema.properties;
        assert.equal("runId" in properties, false);
        if (role === "lead") {
          assert.ok("scope" in properties);
          assert.equal("role" in properties, false);
          assert.equal("artifactRefs" in properties, false);
          assert.ok("mutationMode" in properties);
        }
        assert.equal((responses[1].result as { isError: boolean }).isError, true);
        assert.match(JSON.stringify(responses[1]), /not permitted/);
      }
    }
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test("v0.0.93 quiet-point regression: Lead dispatches a Peer then crosses 160k — the rotation holds in rotation_pending (outgoing Lead live, Peer untouched, no successor) until the Peer's verdict pump begins the handoff and the Successor Lead receives Turn 1 immediately", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-handoff-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });

  interface FakeAgentShape {
    id: string;
    status: string;
    archivedAt: string | null;
    cwd: string;
    labels: Record<string, string>;
    lastUsage?: { contextWindowUsedTokens: number };
    lastUserMessageAt?: string | null;
  }
  const agents = new Map<string, FakeAgentShape>();
  const sent: Array<{ agentId: string; text: string }> = [];
  const workspaceDirs = new Map<string, string>();
  let createdSeq = 0;
  const registerAgent = (agent: FakeAgentShape) => agents.set(agent.id, agent) && agent;

  const lead: FakeAgentShape = {
    id: "lead-kick-1",
    status: "idle",
    archivedAt: null,
    cwd: repoDir,
    labels: { seat: "lead", project: reg.slug },
    lastUsage: { contextWindowUsedTokens: LEAD_ROTATE_TOKENS + 500 },
  };
  registerAgent(lead);
  const supervisor: FakeAgentShape = { id: "sup-kick-1", status: "idle", archivedAt: null, cwd: repoDir, labels: { seat: "supervisor", project: reg.slug } };
  registerAgent(supervisor);

  const createAgentIn = (workspaceId: string | undefined, input: { labels?: Record<string, string>; cwd?: string; parent?: string }): string => {
    createdSeq += 1;
    const id = `agent-created-${createdSeq}`;
    const wsCwd = workspaceId !== undefined ? workspaceDirs.get(workspaceId) : undefined;
    registerAgent({
      id,
      status: "idle",
      archivedAt: null,
      cwd: wsCwd ?? input.cwd ?? repoDir,
      labels: { ...(input.labels ?? {}) },
      ...(input.parent !== undefined && agents.has(input.parent) ? {} : {}),
      lastUserMessageAt: null,
    });
    return id;
  };

  const fakeDaemon = {
    agents: {
      list: async (opts?: { filter?: { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean } }) => {
        const wanted = opts?.filter?.labels ?? {};
        const entries = [...agents.values()]
          .filter((a) => Object.entries(wanted).every(([k, v]) => a.labels[k] === v))
          .map((agent) => ({ agent }));
        return { entries };
      },
      ref: (id: string) => ({
        send: async (text: string) => {
          sent.push({ agentId: id, text });
          return { messageId: `msg-${sent.length}` };
        },
        cancel: async () => {},
        archive: async () => {
          const agent = agents.get(id);
          if (agent !== undefined) agent.archivedAt = new Date().toISOString();
        },
      }),
    },
    workspaces: {
      open: async () => ({ id: "project-workspace-main", projectId: "paseo-project-1" }),
      create: async (input: { source: { path: string } }) => {
        const id = `task-workspace-${workspaceDirs.size + 1}`;
        workspaceDirs.set(id, input.source.path);
        return { id };
      },
      ref: (id: string) => ({ agents: { create: async (input: { labels?: Record<string, string>; parent?: string }) => ({ id: createAgentIn(id, input) }) } }),
    },
  };

  let leadRetired = false;
  const mailRuntime = createLeadMailRuntime({
    stateDir,
    factory,
    registry,
    daemon: fakeDaemon as never,
    ensureLead: async () =>
      leadRetired
        ? { ok: true, agentId: createAgentIn(undefined, { cwd: repoDir, labels: { seat: "lead", project: reg.slug } }), created: true, projectRoot: repoDir, slug: reg.slug }
        : { ok: true, agentId: lead.id, created: false, projectRoot: repoDir, slug: reg.slug },
    retireLead: async () => {
      leadRetired = true;
      lead.archivedAt = new Date().toISOString();
      return { ok: true, agentId: lead.id };
    },
  });

  const spool = startSpool(stateDir, factory, {
    registry,
    pollMs: 25,
    leadDispatch: mailRuntime.dispatchLead,
    supervisorDispatch: mailRuntime.dispatchSupervisor,
    supervisorReport: mailRuntime.reportSupervisor,
    peerMail: mailRuntime.notifyPeer,
    daemon: fakeDaemon as never,
  });

  try {
    // The rotation state machine keys on the REGISTERED Lead seat — the
    // seating act surface.leadEnsure performs in production. The root must be
    // the CANONICAL git root (`resolveProject`'s realpath), the same value the
    // registration and every workspace comparison key on.
    const canonicalRoot = reg.ok ? reg.root : repoDir;
    writeProjectRegistration(stateDir, reg.slug, { root: canonicalRoot, lead: lead.id, supervisor: supervisor.id });
    const correlations = new CorrelationRegistry(stateDir);
    const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: canonicalRoot });
    correlations.associate(leadCorr.correlationId, lead.id);

    // 1. Lead contracts and dispatches the Peer through the bridge — the
    //    direct Spool path (no daemon socket), production registry wiring.
    const leadCall = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir, "--home", homeDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "T-KICK", gate: "/usr/bin/true", artifact: "README.md", scope: ["README.md"], description: brief4("Land the kickoff slice") } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["T-KICK"] } } },
      ],
    });
    const contractRes = leadCall[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(contractRes.isError, true, contractRes.content[0].text);
    const spawnRes = leadCall[1].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(spawnRes.isError, true, spawnRes.content[0].text);
    assert.match(spawnRes.content[0].text, /worktree: /);

    const worktree = join(stateDir, "projects", reg.slug, "worktrees", "T-KICK");
    assert.ok(existsSync(worktree), "the Task worktree exists");
    assert.equal(existsSync(join(stateDir, "ledger.jsonl")), false, "no root ledger exists anywhere");
    const projectFactory = registry.factoryForProject(reg.slug);
    const peerAgentId = projectFactory.ledger.eventsFor("T-KICK").findLast((e) => e.event === "spawn_dispatched");
    assert.ok(peerAgentId, "the spawn round is recorded");
    const peer = [...agents.values()].find((a) => a.labels.task === "T-KICK");
    assert.ok(peer, "the Peer agent was created in the Task workspace");
    assert.equal(peer.cwd, worktree, "the Peer's cwd is the isolated Task worktree, never <project-root>");
    peer.status = "running";

    // 2. The Lead finishes its dispatch turn already past LEAD_ROTATE_TOKENS
    //    while the Peer runs: the rotation is held in rotation_pending — the
    //    outgoing Lead stays the live seat, no extraction prompt is sent, and
    //    no successor exists (the blank 0-message window never happens).
    await mailRuntime.onLeadTurnEnded({ agentId: lead.id, outcome: { kind: "completed" }, timeline: [] });
    assert.equal(readProjectRegistration(stateDir, reg.slug)?.rotationState, "rotation_pending");
    assert.equal(lead.archivedAt, null, "the outgoing Lead was NOT archived while the Peer runs");
    assert.equal(peer.archivedAt, null, "the running Peer was NOT cascade-archived");
    assert.equal(peer.status, "running", "the Peer keeps running in its Task worktree");
    assert.equal(readProjectRegistration(stateDir, reg.slug)?.lead, lead.id, "the outgoing Lead remains the registered seat");
    assert.equal([...agents.values()].some((a) => a.labels.seat === "lead" && a.id !== lead.id), false, "no Successor Lead exists yet");
    assert.equal(sent.length, 0, "no prompt of any kind was sent while the Peer runs");

    // 3. v0.0.99 (ADR 0031 §1-§3): while the Peer is STILL RUNNING inside its
    //    active turn (`peer.status === "running"`), it calls `agent_claim` over
    //    MCP. Verify that:
    //    (a) `tools/list` advertises `_meta: { timeoutMs: 600000 }` on `agent_claim`
    //        so ZCode does not abort long Gates at 30s;
    //    (b) `notifyPeer` sees `task.status === "ready-to-accept"` in the Ledger
    //        and transitions `rotation_pending -> handing_over` IMMEDIATELY while
    //        `peer.status === "running"` (without waiting for `peer.status = "idle"`);
    //    (c) an idempotent second `agent_claim` on the same SHA returns GREEN
    //        without queuing a duplicate verdict mail item in `mailbox.jsonl`.
    const peerCorr = correlations.issue({ role: "agent", projectSlug: reg.slug, projectRoot: canonicalRoot, task: "T-KICK", agentId: peer.id });
    // The engineer disposition's mandatory attestation (ADR 0053 §4): the Peer
    // names its exact commit; the bridge never defaults it on this path.
    const kickSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();
    const peerMcpCall = await runMcpSession({
      args: ["--correlation", peerCorr.correlationId, "--state-dir", stateDir, "--home", homeDir],
      cwd: worktree,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agent_claim", arguments: { task: "T-KICK", commit: kickSha, outcome: "complete", scope: "s", verification: "v", unknowns: "n" } } },
      ],
    });
    const peerTools = (peerMcpCall[0].result as { tools: Array<{ name: string; _meta?: { timeoutMs?: number } }> }).tools;
    const claimTool = peerTools.find((t) => t.name === "agent_claim");
    assert.deepEqual(claimTool?._meta, { timeoutMs: 600_000 }, "agent_claim must advertise _meta.timeoutMs = 600000 for ZCode");
    const firstClaim = peerMcpCall[1].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(firstClaim.isError, true, firstClaim.content[0].text);
    assert.match(firstClaim.content[0].text, /Status: QUEUED/);
    {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline && readProjectRegistration(stateDir, reg.slug)?.rotationState !== "handing_over") {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    const replayMcpCall = await runMcpSession({
      args: ["--correlation", peerCorr.correlationId, "--state-dir", stateDir, "--home", homeDir],
      cwd: worktree,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_claim", arguments: { task: "T-KICK", commit: kickSha, outcome: "complete", scope: "s", verification: "v", unknowns: "n" } } },
      ],
    });
    const replayClaim = replayMcpCall[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(replayClaim.isError, true, replayClaim.content[0].text);
    assert.match(replayClaim.content[0].text, /Verdict: GREEN/);

    const queuedBeforeHandoffComplete = readLeadMailbox(join(stateDir, "projects", reg.slug, "mailbox.jsonl")).queued;
    assert.equal(queuedBeforeHandoffComplete.filter((m) => m.kind === "verdict" && m.task === "T-KICK").length, 1, "idempotent claim replay must not enqueue duplicate verdict mail");
    assert.equal(peer.status, "running", "the Peer turn is still active when rotation_pending transitions to handing_over");
    assert.equal(readProjectRegistration(stateDir, reg.slug)?.rotationState, "handing_over");
    const extractionSends = sent.filter((s) => s.agentId === lead.id);
    assert.equal(extractionSends.length, 1, "the extraction prompt reached the outgoing Lead as soon as the Ledger recorded GREEN, even while Peer is running");
    assert.match(extractionSends[0].text, /Lead handoff extraction/);
    assert.equal(lead.archivedAt, null, "the outgoing Lead is archived only at completion, not at extraction");

    // 4. The extraction turn completes: retirement, successor creation, and
    //    the immediate unified Turn-1 kickoff with the Peer's verdict.
    peer.status = "idle";
    await mailRuntime.onLeadTurnEnded({
      agentId: lead.id,
      outcome: { kind: "completed" },
      timeline: [{ type: "assistant_message", text: "# Handoff during T-KICK\nWatch T-KICK to its verdict." }],
    });
    assert.equal(readProjectRegistration(stateDir, reg.slug)?.rotationState, "normal");
    assert.equal(lead.archivedAt !== null, true, "the outgoing Lead was retired");
    assert.equal(peer.archivedAt, null, "the finished Peer was not archived by the handoff");
    const successor = [...agents.values()].find((a) => a.labels.seat === "lead" && a.id !== lead.id);
    assert.ok(successor, "a fresh Successor Lead was created");
    const successorSends = sent.filter((s) => s.agentId === successor.id);
    assert.equal(successorSends.length, 1, "the Successor Lead receives its Turn-1 kickoff immediately upon creation");
    assert.match(successorSends[0].text, /Task T-KICK attempt 1 ended GREEN/);
    assert.match(successorSends[0].text, /# Handoff during T-KICK/);
    assert.match(successorSends[0].text, /# Lead handoff — project/);

    // 5. v0.2.2 (ADR 0050 §1): a Peer that ends its turn (`onLeadTurnEnded`)
    //    WITHOUT reaching a verdict no longer wakes the rotation by itself —
    //    `idle`-because-paused and `idle`-between-turns are indistinguishable
    //    at the only layer that survives restarts, so a live-not-error Peer on
    //    an open spawn round holds `rotation_pending` durably (the v0.0.99
    //    `interruptedPeerIds` wake is an accelerator only). The hold releases
    //    through the Task's own outcome, queued `from: "peer"` mail, or the
    //    Peer's death — so `rotation_pending` still never deadlocks.
    successor.lastUsage = { contextWindowUsedTokens: LEAD_ROTATE_TOKENS + 2_000 };
    const sucessorCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: canonicalRoot, agentId: successor.id });
    const wave2Call = await runMcpSession({
      args: ["--correlation", sucessorCorr.correlationId, "--state-dir", stateDir, "--home", homeDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "T-IDLE", gate: "/usr/bin/false", description: brief4("Probe the idle path") } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["T-IDLE"] } } },
      ],
    });
    assert.notEqual((wave2Call[1].result as { isError?: boolean }).isError, true);
    const peer2 = [...agents.values()].find((a) => a.labels.task === "T-IDLE");
    assert.ok(peer2, "second wave Peer created");
    peer2.status = "running";
    writeProjectRegistration(stateDir, reg.slug, { root: canonicalRoot, lead: successor.id, supervisor: supervisor.id });
    await mailRuntime.onLeadTurnEnded({ agentId: successor.id, outcome: { kind: "completed" }, timeline: [] });
    assert.equal(readProjectRegistration(stateDir, reg.slug)?.rotationState, "rotation_pending");

    peer2.status = "idle";
    await mailRuntime.onLeadTurnEnded({ agentId: peer2.id, outcome: { kind: "completed" }, timeline: [] });
    assert.equal(readProjectRegistration(stateDir, reg.slug)?.rotationState, "rotation_pending", "a live-idle Peer on an open round holds rotation_pending even after a verdict-less turn end (v0.2.2, ADR 0050 §1)");
    assert.equal(sent.filter((s) => s.agentId === successor.id).length, 1, "no extraction prompt reached the outgoing Lead while the hold stands");

    // The Owner kills the paused-looking Peer: the open round's liveness arm
    // drops it and `sweepPeers` (the periodic door) begins the handoff —
    // `rotation_pending` never deadlocks on a Peer that will never return.
    peer2.archivedAt = new Date().toISOString();
    await mailRuntime.sweepPeers();
    assert.equal(readProjectRegistration(stateDir, reg.slug)?.rotationState, "handing_over", "a dead Peer releases the hold and the sweep begins the handoff");
  } finally {
    spool.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---- per-dispatch thinking effort through the bridge (v0.5.0 ticket 04, ADR 0054 §4; spec Seam 2) ----

test("lead_dispatch_agent accepts thinking/thinkingReason end-to-end: a tier without a reason refuses invalid-spawn, a reasoned tier records on spawn_dispatched", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-thinking-home-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const created: { config: { provider: string; thinkingOptionId?: string } }[] = [];
  const fakeDaemon = {
    agents: {
      list: async () => ({ entries: [] as never[] }),
      create: async (input: { config: { provider: string; thinkingOptionId?: string } }) => {
        created.push({ config: input.config });
        return { id: `agent-created-${created.length}` };
      },
      ref: (id: string) => ({ send: async () => {}, cancel: async () => {}, archive: async () => {} }),
    },
  };
  const spool = startSpool(stateDir, factory, { registry, pollMs: 25, daemon: fakeDaemon as never });
  try {
    const correlations = new CorrelationRegistry(stateDir);
    const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir });
    correlations.associate(leadCorr.correlationId, "lead-thinking-1");

    const refusal = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "TH-BR", gate: "/usr/bin/true", artifact: "README.md", scope: ["README.md"], description: "1. Bounded Outcome\nThe bridge threads lead_dispatch_agent's thinking/thinkingReason end-to-end: an unexplained tier refuses invalid-spawn before any Peer exists, and a reasoned tier records both fields on spawn_dispatched.\n\n2. Contract Boundary & Regression Invariants\nThe pre-existing dispatch surfaces keep their shape; only the two new parameters and the ledger fields change.\n\n3. Excluded / Deferred\nNone.\n\n4. Verification\nThe bridge seam suite asserting the refusal, the ledger line, and the single Peer create." } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["TH-BR"], thinking: "high" } } },
      ],
    });
    assert.notEqual((refusal[0].result as { isError?: boolean }).isError, true, "the contract lands");
    const refused = refusal[1].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(refused.isError, true, "a tier without its reason never dispatches");
    assert.match(refused.content[0].text, /invalid-spawn: thinkingReason is required when thinking is specified/);

    const dispatch = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["TH-BR"], thinking: "high", thinkingReason: "The fix spans the spool router and the ledger fold — high verification burden." } } },
      ],
    });
    const spawned = dispatch[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(spawned.isError, true, spawned.content[0].text);

    const ledgerPath = join(stateDir, "projects", reg.slug, "ledger.jsonl");
    const spawnLine = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((e) => e.event === "spawn_dispatched");
    assert.ok(spawnLine, "the reasoned dispatch is recorded");
    assert.equal(spawnLine.thinking, "high");
    assert.equal(spawnLine.thinkingReason, "The fix spans the spool router and the ledger fold — high verification burden.");
    assert.equal(created.length, 1, "the refusal created no Peer; the reasoned dispatch created exactly one");
  } finally {
    spool.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// ---- clean Task retirement over the bridge (v0.5.0, ADR 0054 §5, ticket 05) -------------------

test("bridge.mjs: lead_close_task (and the lead_retire_task alias) closes a Task end-to-end from the lead and supervisor seats — and stays out of the Agent catalog", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-close-home-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const fakeDaemon = {
    agents: {
      list: async () => ({ entries: [] }),
      ref: (id: string) => ({
        send: async () => {},
        cancel: async () => {},
        archive: async () => {},
      }),
    },
  };
  const spool = startSpool(stateDir, factory, { registry, pollMs: 25, daemon: fakeDaemon as never });
  try {
    const correlations = new CorrelationRegistry(stateDir);
    const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir });
    const supCorr = correlations.issue({ role: "supervisor", projectSlug: reg.slug, projectRoot: repoDir });
    const agentCorr = correlations.issue({ role: "agent", projectSlug: reg.slug, projectRoot: repoDir, task: "T-CLOSE" });

    const projectLedgerPath = join(stateDir, "projects", reg.slug, "ledger.jsonl");
    const closedLines = () =>
      readFileSync(projectLedgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.event === "task_closed");

    // The two Tasks the seats retire — contracted through the bridge so they
    // land on the Project's isolated ledger, exactly as production does.
    const setup = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "T-CLOSE", gate: "/usr/bin/true", artifact: "README.md", description: "1. Bounded Outcome\nlead_close_task retires a Task cleanly: task_closed lands on the Project ledger with the closing seat's stamp, and the Task's worktree and factory/<task> branch are gone.\n\n2. Contract Boundary & Regression Invariants\nThe close path never accepts or re-opens; a repeated close refuses already-closed; an in-flight Attempt refuses gate-running.\n\n3. Excluded / Deferred\nNone.\n\n4. Verification\nThe bridge seam suite asserting the Lead close, the alias refusal, and the Agent's exclusion." } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "T-CLOSE-2", gate: "/usr/bin/true", artifact: "README.md", description: "1. Bounded Outcome\nThe supervisor seat closes a second Task through the same lead_close_task surface, stamping supervisor on its task_closed line.\n\n2. Contract Boundary & Regression Invariants\nSeat law mirrors the acceptance's: the transport resolves authority; a bare by only claims.\n\n3. Excluded / Deferred\nNone.\n\n4. Verification\nThe bridge seam suite asserting the supervisor close and the second task_closed line." } } },
      ],
    });
    for (const response of setup) {
      assert.notEqual((response.result as { isError?: boolean }).isError, true, (response.result as { content: Array<{ text: string }> }).content[0].text);
    }

    // 1. The Lead closes through lead_close_task — task_closed lands with the Lead's stamp.
    const leadCall = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_close_task", arguments: { task: "T-CLOSE", reason: "superseded by the split" } } },
      ],
    });
    const leadText = (leadCall[0].result as { isError?: boolean; content: Array<{ text: string }> }).content[0].text;
    assert.notEqual((leadCall[0].result as { isError?: boolean }).isError, true, leadText);
    assert.match(leadText, /T-CLOSE closed .*superseded by the split/);
    assert.equal(closedLines().length, 1);
    assert.equal(closedLines()[0].closed_by, "lead");

    // 2. The alias resolves the same act — and the append-only ledger owes the repeat its refusal.
    const again = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_retire_task", arguments: { task: "T-CLOSE", reason: "twice" } } },
      ],
    });
    const againText = (again[0].result as { isError?: boolean; content: Array<{ text: string }> }).content[0].text;
    assert.equal((again[0].result as { isError?: boolean }).isError, true, "a repeated close is an error at the tool surface");
    assert.match(againText, /already-closed/);

    // 3. The supervisor seat carries the tool too (spec line 101) and stamps its own act.
    const supCall = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_close_task", arguments: { task: "T-CLOSE-2", reason: "owner retired it" } } },
      ],
    });
    const supText = (supCall[0].result as { isError?: boolean; content: Array<{ text: string }> }).content[0].text;
    assert.notEqual((supCall[0].result as { isError?: boolean }).isError, true, supText);
    assert.equal(closedLines().length, 2);
    assert.equal(closedLines().find((e) => e.task === "T-CLOSE-2").closed_by, "supervisor");

    // 4. The working Agent never sees the tool — and a direct call is refused by role.
    const agentSession = await runMcpSession({
      args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_close_task", arguments: { task: "T-CLOSE", reason: "agent tries" } } },
      ],
    });
    const agentToolNames = ((agentSession[0].result as { tools: Array<{ name: string }> }).tools).map((tool) => tool.name);
    assert.ok(!agentToolNames.includes("lead_close_task"), "the Agent catalog carries no close tool");
    const agentCallText = (agentSession[1].result as { isError?: boolean; content: Array<{ text: string }> }).content[0].text;
    assert.equal((agentSession[1].result as { isError?: boolean }).isError, true);
    assert.match(agentCallText, /not permitted/i);
  } finally {
    spool.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("bridge.mjs: lead_release runs end-to-end via the Spool against a real bare origin and fake gh, enforcing mode, request, idempotency, and role boundaries", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-release-home-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const bareOrigin = mkdtempSync(join(tmpdir(), "factory-bridge-release-origin-"));
  execFileSync("git", ["init", "--bare", bareOrigin], { stdio: "pipe" });
  execFileSync("git", ["remote", "add", "origin", bareOrigin], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["push", "origin", "HEAD:refs/heads/main"], { cwd: repoDir, stdio: "pipe" });

  const ghCalls: VaultRunnerCall[] = [];
  let failGhCreate = false;
  let releaseExistsOnGh = false;
  const project = ensureProjectRegistered(stateDir, realpathSync(repoDir));
  assert.ok(project.ok);
  const registry = createFactoryRegistry({ stateDir, root: createFactory({ stateDir }) });
  const projectSpool = startSpool(stateDir, registry.root, {
    pollMs: 25,
    registry,
    vaultRunner: async (call) => {
      if (call.command === "gh") {
        ghCalls.push(call);
        if (call.args[0] === "auth" && call.args[1] === "status") {
          return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ active: true, login: "owner", state: "success" }] } }));
        }
        if (call.args[0] === "repo" && call.args[1] === "view") {
          return Buffer.from(JSON.stringify({ nameWithOwner: "owner/demo", isPrivate: true, defaultBranchRef: { name: "main" } }));
        }
        if (call.args[0] === "release" && call.args[1] === "view") {
          if (releaseExistsOnGh) return Buffer.from(JSON.stringify({ url: "https://github.com/owner/demo/releases/tag/v0.14.0" }));
          throw new Error("release not found");
        }
        if (call.args[0] === "release" && call.args[1] === "create") {
          if (failGhCreate) throw new Error("GitHub API 502 Bad Gateway");
          releaseExistsOnGh = true;
          return Buffer.from("https://github.com/owner/demo/releases/tag/v0.14.0\n");
        }
      }
      return builtinVaultRunner(call);
    },
  });

  try {
    try {
      const corr = new CorrelationRegistry(stateDir);
      const leadCorr = corr.issue({ role: "lead", projectSlug: project.slug, projectRoot: realpathSync(repoDir) });
      const supCorr = corr.issue({ role: "supervisor", projectSlug: project.slug, projectRoot: realpathSync(repoDir) });
      const agentCorr = corr.issue({ role: "agent", projectSlug: project.slug, projectRoot: realpathSync(repoDir), task: "T-REL" });

      // Land a real accepted wave with CHANGELOG.md on repoDir
      writeFileSync(join(repoDir, "CHANGELOG.md"), "# Changelog\n\n## [0.14.0] - 2026-11-18\n- Lead-owned release.\n");
      const landedSha = (() => {
        execFileSync("git", ["add", "CHANGELOG.md"], { cwd: repoDir });
        execFileSync("git", ["commit", "-m", "chore: prep 0.14.0"], { cwd: repoDir });
        return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
      })();
      const pf = registry.factoryForProject(project.slug);
      pf.setContract({ task: "T-REL", workspace: realpathSync(repoDir), gate: "true", artifact: "CHANGELOG.md" });
      pf.ledger.append({ event: "claim_reported", task: "T-REL", attempt: 1, sha: landedSha });
      pf.ledger.append({ event: "gate_started", task: "T-REL", attempt: 1, cmd: "true" });
      pf.ledger.append({ event: "gate_finished", task: "T-REL", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: landedSha });
      pf.ledger.append({ event: "report_written", task: "T-REL", attempt: 1, path: "report-T-REL-1.md" });
      await pf.accept({ task: "T-REL", attempt: 1, accepted_by: "lead" });

      const callLeadRelease = async (version: string) =>
        runMcpSession({
          args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
          cwd: repoDir,
          requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_release", arguments: { version } } }],
        });

      const checkpoint = await runMcpSession({
        args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
        cwd: repoDir,
        requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_release", arguments: { action: "checkpoint", sha: landedSha } } }],
      });
      assert.match(JSON.stringify(checkpoint[0].result), /release-not-granted/);
      assert.equal(ghCalls.length, 0);
      // 1. Supervisor and Agent cannot call lead_release
      for (const [roleCorr, label] of [[supCorr, "supervisor"], [agentCorr, "agent"]] as const) {
        const res = await runMcpSession({
          args: ["--correlation", roleCorr.correlationId, "--state-dir", stateDir],
          cwd: repoDir,
          requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_release", arguments: { version: "0.14.0" } } }],
        });
        assert.equal((res[0].result as { isError?: boolean }).isError, true, `${label} must be refused`);
      }

      // 2. Mode off -> release-not-granted
      const offRes = await callLeadRelease("0.14.0");
      assert.equal((offRes[0].result as { isError?: boolean }).isError, true);
      assert.match((offRes[0].result as { content: Array<{ text: string }> }).content[0].text, /release-not-granted/);

      // 3. Mode on-request without pending request -> no-release-intent
      setProjectReleaseSettings(stateDir, project.slug, { mode: "on-request" });
      const noIntentRes = await callLeadRelease("0.14.0");
      assert.equal((noIntentRes[0].result as { isError?: boolean }).isError, true);
      assert.match((noIntentRes[0].result as { content: Array<{ text: string }> }).content[0].text, /no-release-intent/);

      // 4. Pinned version mismatch -> version-mismatch
      setReleaseRequest(stateDir, project.slug, { version: "0.14.1", requestedAt: "2026-11-18T12:00:00.000Z" });
      const mismatchRes = await callLeadRelease("0.14.0");
      assert.equal((mismatchRes[0].result as { isError?: boolean }).isError, true);
      assert.match((mismatchRes[0].result as { content: Array<{ text: string }> }).content[0].text, /version-mismatch/);

      // 5. Force gh failure on step 4 -> release_failed recorded, tag & push already landed
      setReleaseRequest(stateDir, project.slug, { version: "0.14.0", requestedAt: "2026-11-18T12:01:00.000Z" });
      failGhCreate = true;
      const failedRes = await callLeadRelease("0.14.0");
      assert.equal((failedRes[0].result as { isError?: boolean }).isError, true);
      assert.match((failedRes[0].result as { content: Array<{ text: string }> }).content[0].text, /release-create-failed/);
      assert.ok(pf.ledger.events.some((e) => e.event === "release_failed" && e.step === "github-release" && e.code === "release-create-failed"));
      assert.ok(readReleaseRequest(stateDir, project.slug) !== undefined, "failed release keeps request for retry");

      // 6. Re-run after fixing gh -> idempotent skip of tag, push-branch, push-tag; gh release create receives changelog notes; request consumed
      failGhCreate = false;
      const okRes = await callLeadRelease("0.14.0");
      assert.notEqual((okRes[0].result as { isError?: boolean }).isError, true, (okRes[0].result as { content: Array<{ text: string }> }).content[0].text);
      assert.equal(readReleaseRequest(stateDir, project.slug), undefined, "successful release consumes pending request");
      const pub = pf.ledger.events.findLast((e) => e.event === "release_published");
      assert.ok(pub && pub.event === "release_published");
      assert.equal(pub.version, "0.14.0");
      assert.equal(pub.tag, "v0.14.0");
      assert.equal(pub.commit, landedSha);
      assert.equal(pub.branch, "main");
      assert.deepEqual(pub.skipped, ["tag", "push-branch", "push-tag"]);
      const createCall = ghCalls.findLast((c) => c.args[0] === "release" && c.args[1] === "create");
      assert.ok(createCall);
      assert.ok(createCall.args.includes("--notes"));
      const notesIdx = createCall.args.indexOf("--notes");
      assert.match(createCall.args[notesIdx + 1]!, /Lead-owned release\./);
      assert.equal(execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: bareOrigin, encoding: "utf8" }).trim(), landedSha);
      assert.equal(execFileSync("git", ["rev-list", "-n", "1", "refs/tags/v0.14.0"], { cwd: bareOrigin, encoding: "utf8" }).trim(), landedSha);
    } finally {
      projectSpool.stop();
      registry.stop();
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(bareOrigin, { recursive: true, force: true });
  }
});

test("supervisor_dispatch_lead carries optional release intent into release-request.json without clobbering on unrelated dispatches", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-dispatch-rel-home-"));
  const repoDir = makeGitRepo();
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const project = ensureProjectRegistered(stateDir, realpathSync(repoDir));
  assert.ok(project.ok);

  const mailCalls: Array<Record<string, unknown>> = [];
  const runtime = await import("../plugin/server/lead-mailbox.ts");
  const factory = createFactory({ stateDir });
  const daemon: any = {
    agents: {
      list: async () => ({ agents: [] }),
      create: async (opts: any) => ({ agent: { id: "lead-1", ...opts } }),
      sendMessage: async () => {},
      ref: () => ({ archive: async () => {}, timeline: { refetch: async () => ({ entries: [] }) }, cancel: async () => {} }),
    },
    providers: { listAvailable: async () => ({ providers: [] }), listModels: async () => ({ models: [] }) },
  };
  const mailRuntime = runtime.createLeadMailRuntime({
    factory,
    stateDir,
    daemon,
    ensureLead: async () => ({
      ok: true,
      agentId: "lead-1",
      created: false,
      projectRoot: realpathSync(repoDir),
      slug: project.slug,
    }),
    retireLead: async () => ({ ok: true, agentId: "lead-1" }),
  });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const spool = startSpool(stateDir, registry.root, {
    pollMs: 25,
    registry,
    leadDispatch: async (req) => {
      mailCalls.push(req as unknown as Record<string, unknown>);
      return mailRuntime.dispatchLead(req);
    },
    supervisorDispatch: async (req) => mailRuntime.dispatchSupervisor(req),
  });

  try {
    const corr = new CorrelationRegistry(stateDir);
    const supCorr = corr.issue({ role: "supervisor", projectSlug: project.slug, projectRoot: realpathSync(repoDir) });

    // Schema exposes release.version
    const listRes = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
    });
    const tools = (listRes[0].result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> }).tools;
    const supDispatch = tools.find((t) => t.name === "supervisor_dispatch_lead");
    assert.ok(supDispatch?.inputSchema.properties.release, "supervisor_dispatch_lead schema exposes release");
    assert.equal(tools.some((t) => t.name === "lead_release"), false, "Supervisor catalog excludes lead_release");

    // 1. Dispatch with release: { version: "0.14.0" } writes release-request.json (requires mode !== "off")
    setProjectReleaseSettings(stateDir, project.slug, { mode: "on-request" });
    const r1 = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { message: "Ship v0.14.0", release: { version: "0.14.0" } } },
      }],
    });
    assert.notEqual((r1[0].result as { isError?: boolean }).isError, true);
    const req1 = readReleaseRequest(stateDir, project.slug);
    assert.ok(req1 !== undefined);
    assert.equal(req1.version, "0.14.0");
    assert.equal(req1.requestedBy, "supervisor");

    // 2. Subsequent dispatch WITHOUT release preserves pending request
    const r2 = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { message: "Unrelated fix" } },
      }],
    });
    assert.notEqual((r2[0].result as { isError?: boolean }).isError, true);
    assert.equal(readReleaseRequest(stateDir, project.slug)?.version, "0.14.0");

    // 3. Subsequent dispatch WITH release: {} (no pinned version) replaces the prior request cleanly
    const r3 = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { message: "Ship next release", release: {} } },
      }],
    });
    assert.notEqual((r3[0].result as { isError?: boolean }).isError, true);
    const req3 = readReleaseRequest(stateDir, project.slug);
    assert.ok(req3 !== undefined);
    assert.equal(req3.version, undefined);
    assert.equal(mailCalls.length >= 2, true);
  } finally {
    spool.stop();
    registry.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("bridge.mjs: lead_store_release, supervisor_dispatch_lead({ storeRelease }), and store_record_note run end-to-end over Spool with Lead mailbox wakeups", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-store-home-"));
  const repoDir = makeGitRepo();
  mkdirSync(join(repoDir, "android", "app"), { recursive: true });
  writeFileSync(join(repoDir, "android", "app", "build.gradle"), "android {}\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "chore: android marker"], { cwd: repoDir });
  const landedSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const project = ensureProjectRegistered(stateDir, realpathSync(repoDir));
  assert.ok(project.ok);

  // Install fake release-lab plugin & Vault credentials
  const pluginRoot = join(homeDir, "plugins", "factory-release-lab", "v1");
  mkdirSync(join(pluginRoot, "bin"), { recursive: true });
  mkdirSync(join(pluginRoot, "plugin"), { recursive: true });
  writeFileSync(join(pluginRoot, "bin", "release-lab.mjs"), "#!/usr/bin/env node\n");
  mkdirSync(join(homeDir, "vault-runtime", "secrets", "shared"), { recursive: true });
  writeFileSync(join(homeDir, "vault-runtime", "secrets", "shared", "gplay-service-account.json"), "{}\n");
  writeFileSync(join(homeDir, "vault-runtime", "env.json"), JSON.stringify({ GPLAY_KEY_PATH: join(homeDir, "vault-runtime", "secrets", "shared", "gplay-service-account.json") }));

  // Configure bare Vault remote for store-memory sync
  const bareVault = mkdtempSync(join(tmpdir(), "factory-bridge-store-vault-"));
  execFileSync("git", ["init", "--bare", bareVault], { stdio: "pipe" });
  const seedVault = mkdtempSync(join(tmpdir(), "factory-bridge-store-seed-"));
  execFileSync("git", ["clone", bareVault, seedVault], { stdio: "pipe" });
  execFileSync("git", ["-C", seedVault, "checkout", "-b", "main"], { stdio: "pipe" });
  writeFileSync(join(seedVault, "README.md"), "# Vault\n");
  execFileSync("git", ["-C", seedVault, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", seedVault, "-c", "user.name=Test", "-c", "user.email=t@test.invalid", "commit", "-m", "init"], { stdio: "pipe" });
  execFileSync("git", ["-C", seedVault, "push", "-u", "origin", "main"], { stdio: "pipe" });
  rmSync(seedVault, { recursive: true, force: true });
  saveVaultConfig(homeDir, { repo: bareVault, branch: "main", nodeId: "bridge-node" });

  const sentToLead: string[] = [];
  const daemon: any = {
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              id: "lead-store-1",
              provider: "claude-code",
              title: "Lead",
              status: "idle",
              model: null,
              labels: { role: "lead", seat: "lead", project: project.slug },
              archivedAt: null,
              requiresAttention: false,
              attentionReason: null,
              updatedAt: new Date().toISOString(),
              cwd: realpathSync(repoDir),
            },
          },
        ],
      }),
      create: async (opts: any) => ({ agent: { id: "lead-store-1", ...opts } }),
      ref: () => ({
        send: async (text: string) => { sentToLead.push(text); },
        archive: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
        cancel: async () => {},
      }),
    },
    providers: { listAvailable: async () => ({ providers: [] }), listModels: async () => ({ models: [] }) },
  };
  const registry = createFactoryRegistry({ stateDir, root: createFactory({ stateDir }) });
  const pf = registry.factoryForProject(project.slug);
  pf.setContract({ task: "T-ST", workspace: realpathSync(repoDir), gate: "true", artifact: "README.md" });
  pf.ledger.append({ event: "claim_reported", task: "T-ST", attempt: 1, sha: landedSha });
  pf.ledger.append({ event: "gate_started", task: "T-ST", attempt: 1, cmd: "true" });
  pf.ledger.append({ event: "gate_finished", task: "T-ST", attempt: 1, exit: 0, verdict: "green", note: "ok", sha: landedSha });
  pf.ledger.append({ event: "report_written", task: "T-ST", attempt: 1, path: "report-T-ST-1.md" });
  await pf.accept({ task: "T-ST", attempt: 1, accepted_by: "lead" });

  const mailRuntime = createLeadMailRuntime({
    factory: registry.root,
    stateDir,
    daemon,
    ensureLead: async () => ({
      ok: true,
      agentId: "lead-store-1",
      created: false,
      projectRoot: realpathSync(repoDir),
      slug: project.slug,
    }),
    retireLead: async () => ({ ok: true, agentId: "lead-store-1" }),
  });

  const runnerCalls: string[][] = [];
  let pauseWithConsoleGuide = false;
  const guideFilePath = join(repoDir, ".store-release", "day0-kit", "CONSOLE_GUIDE.md");
  const spool = startSpool(stateDir, registry.root, {
    pollMs: 25,
    home: homeDir,
    registry,
    leadDispatch: (req) => mailRuntime.dispatchLead(req),
    supervisorDispatch: (req) => mailRuntime.dispatchSupervisor(req),
    supervisorReport: (req) => mailRuntime.reportSupervisor(req),
    listPlugins: async () => ({
      ok: true,
      plugins: [{ id: "factory-release-lab", path: join(pluginRoot, "plugin"), enabled: true, status: "running" }],
    }),
    storeReleaseNotify: async ({ slug, text }) => {
      await mailRuntime.enqueueLeadMail(slug, { from: "system", kind: "report", text });
      await mailRuntime.pumpProjectLead(slug);
    },
    storeReleaseRunner: async (call) => {
      runnerCalls.push([...call.args]);
      if (call.args[0] === "inspect-store") {
        return { exitCode: 0, stdout: JSON.stringify({ action: "inspect-store", runId: "rel-3", state: "PUBLISHED" }), stderr: "" };
      }
      if (call.args[0] === "probe") {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, platforms: ["android"], nextVersionCode: 12 }), stderr: "" };
      }
      if (pauseWithConsoleGuide) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: "run-bridge-guide-1",
            playbook: "stage-release",
            status: "paused-hole",
            platforms: ["android"],
            phases: [{ id: "phase-2-day0-and-signing", state: "paused-hole", hole: "day0-store-init" }],
            pausedAtHole: {
              phase: "phase-2-day0-and-signing",
              kind: "day0-store-init",
              resolutionSpec: { kind: "day0-store-init", type: "object", properties: { completed: "boolean" } },
              payload: {
                packageName: "com.example.demoapp",
                consoleGuidePath: guideFilePath,
                consoleGuide: {
                  version: "2026-11",
                  consoleGuideVersion: "2026-11",
                  generatedAt: "2026-11-22T00:00:00.000Z",
                  appName: "Demo App",
                  slug: "demo-app",
                  platforms: ["android"],
                  completedByApi: [
                    { id: "gplay-draft", platform: "android", label: "Upload keystore generated", detail: "Backed up to Private vault" },
                  ],
                  antiRejectionWarnings: [
                    { id: "warn-ads", platform: "android", title: "Ads declaration accuracy", lesson: "Match Play Console ads toggle with manifest SDKs.", matchedTraits: ["no-ads"] },
                  ],
                  sections: [
                    {
                      id: "android-console",
                      platform: "android",
                      title: "Google Play Console",
                      steps: [
                        {
                          id: "gplay-init",
                          order: 1,
                          title: "Create Play Console listing",
                          menuPath: "All apps -> Create app",
                          url: "https://console.example.invalid/play/setup",
                          instructions: ["Create the initial Play Console app record."],
                          copyFields: [{ id: "pkg", label: "Package name", value: "com.example.demoapp" }],
                          answers: [{ question: "Contains ads?", answer: "No", reason: "No ad SDKs present" }],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "run-bridge-1", status: "completed", platforms: ["android"], phases: [] }),
        stderr: "",
      };
    },
  });

  try {
    const corr = new CorrelationRegistry(stateDir);
    const leadCorr = corr.issue({ role: "lead", agentId: "lead-store-1", projectSlug: project.slug, projectRoot: realpathSync(repoDir) });
    const supCorr = corr.issue({ role: "supervisor", projectSlug: project.slug, projectRoot: realpathSync(repoDir) });
    const agentCorr = corr.issue({ role: "agent", projectSlug: project.slug, projectRoot: realpathSync(repoDir), task: "T-ST" });

    // 1. Supervisor and Agent refused on lead_store_release
    for (const roleCorr of [supCorr, agentCorr]) {
      const res = await runMcpSession({
        args: ["--correlation", roleCorr.correlationId, "--state-dir", stateDir],
        cwd: repoDir,
        requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_store_release", arguments: { action: "probe" } } }],
      });
      assert.equal((res[0].result as { isError?: boolean }).isError, true);
    }

    // 2. Mode off -> store-release-not-granted
    const offRes = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_store_release", arguments: { action: "probe" } } }],
    });
    assert.equal((offRes[0].result as { isError?: boolean }).isError, true);
    assert.match((offRes[0].result as { content: Array<{ text: string }> }).content[0].text, /store-release-not-granted/);

    // 3. Supervisor dispatch carries storeRelease intent into store-release-request.json without clobbering
    setProjectStoreReleaseSettings(stateDir, project.slug, { mode: "on-request" });
    const disp1 = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "supervisor_dispatch_lead",
          arguments: {
            message: "@receipt staging stage Stage Android build to Google Play internal.",
            storeRelease: { target: "staging", platforms: ["android"] },
          },
        },
      }],
    });
    assert.notEqual((disp1[0].result as { isError?: boolean }).isError, true);
    const srReq = readStoreReleaseRequest(stateDir, project.slug);
    assert.ok(srReq !== undefined);
    assert.equal(srReq.target, "staging");
    assert.deepEqual(srReq.platforms, ["android"]);

    // Unrelated dispatch preserves pending store-release-request.json
    const disp2 = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "supervisor_dispatch_lead", arguments: { message: "@review status Check status" } },
      }],
    });
    assert.notEqual((disp2[0].result as { isError?: boolean }).isError, true);
    assert.equal(readStoreReleaseRequest(stateDir, project.slug)?.target, "staging");

    // Settle Lead's turn from dispatch mail (disp1 + disp2) so Lead is idle for async wakeup
    await mailRuntime.onLeadTurnEnded({ agentId: "lead-store-1", outcome: { kind: "completed" }, timeline: [] });
    await mailRuntime.onLeadTurnEnded({ agentId: "lead-store-1", outcome: { kind: "completed" }, timeline: [] });

    // 4. Lead probe returns structured JSON and preserves on-request
    const probeRes = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_store_release", arguments: { action: "probe" } } }],
    });
    assert.notEqual((probeRes[0].result as { isError?: boolean }).isError, true);
    const probeParsed = JSON.parse((probeRes[0].result as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(probeParsed.ok, true);
    assert.equal(probeParsed.action, "probe");
    assert.equal(probeParsed.probe.nextVersionCode, 12);
    assert.ok(readStoreReleaseRequest(stateDir, project.slug) !== undefined);

    const play = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_store_release",
        arguments: { action: "inspect-store", platforms: ["android"], runId: "rel-3" } } }],
    });
    assert.equal(JSON.parse((play[0].result as { content: Array<{ text: string }> }).content[0].text).state, "PUBLISHED");
    assert.equal(readStoreReleaseRequest(stateDir, project.slug)?.target, "staging");

    const read = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_read_ledger", arguments: { requirements: {} } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_read_ledger", arguments: { shadowPair: {} } } }],
    });
    const index = JSON.parse((read[0].result as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(index.rows.length, 2);
    assert.equal(JSON.parse((read[1].result as { content: Array<{ text: string }> }).content[0].text).execution,"serial");
    const {dispatchId,revision}=index.rows[1];
    const progress = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_report_to_supervisor", arguments: {
        message:"Checked status",outcome:"complete",dispatchId,revision,proofs:[{id:"status",verification:"Verified store probe and inspected release status"}]
      } } }],
    });
    assert.notEqual((progress[0].result as { isError?: boolean }).isError,true);
    // 5. Lead stage runs asynchronously, consumes on-request, records Ledger, wakes Lead via mailbox
    const stageRes = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_store_release", arguments: { action: "stage" } } }],
    });
    assert.notEqual((stageRes[0].result as { isError?: boolean }).isError, true);

    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      (!pf.ledger.events.some((e) => e.event === "store_release_completed") ||
        !sentToLead.some((msg) => /Store release completed/.test(msg)))
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pf.ledger.events.some((e) => e.event === "store_release_started"));
    assert.ok(pf.ledger.events.some((e) => e.event === "store_release_completed" && e.runId === "run-bridge-1"));
    assert.equal(readStoreReleaseRequest(stateDir, project.slug), undefined, "stage completion consumes on-request");
    assert.ok(sentToLead.some((msg) => /Store release completed/.test(msg)), "Lead woken via mailbox on completion");

    // 5b. Lead stage pausing at Hole with consoleGuide delivers formatted guide via Lead mailbox while keeping Ledger compact
    await mailRuntime.onLeadTurnEnded({ agentId: "lead-store-1", outcome: { kind: "completed" }, timeline: [] });
    pauseWithConsoleGuide = true;
    const dispGuide = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "supervisor_dispatch_lead",
          arguments: {
            message: "@receipt staging stage Stage Android build with Day-0 guide.",
            storeRelease: { target: "staging", platforms: ["android"] },
          },
        },
      }],
    });
    assert.notEqual((dispGuide[0].result as { isError?: boolean }).isError, true);
    await mailRuntime.onLeadTurnEnded({ agentId: "lead-store-1", outcome: { kind: "completed" }, timeline: [] });
    const guidedStageRes = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_store_release", arguments: { action: "stage", platforms: ["android"] } } }],
    });
    assert.notEqual((guidedStageRes[0].result as { isError?: boolean }).isError, true);

    const guideDeadline = Date.now() + 3000;
    while (
      Date.now() < guideDeadline &&
      (!pf.ledger.events.some((e) => e.event === "store_release_paused" && e.runId === "run-bridge-guide-1") ||
        !sentToLead.some((msg) => /run-bridge-guide-1/.test(msg)))
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const pausedMail = sentToLead.find((msg) => /run-bridge-guide-1/.test(msg)) ?? "";
    assert.match(pausedMail, /Console handoff guide/);
    assert.match(pausedMail, /2026-11/);
    assert.match(pausedMail, /https:\/\/console\.example\.invalid\/play\/setup/);
    assert.match(pausedMail, /com\.example\.demoapp/);
    assert.match(pausedMail, /Contains ads\? -> No/);
    assert.match(pausedMail, /Ads declaration accuracy/);
    assert.ok(pausedMail.includes(guideFilePath), "Lead mailbox wakeup includes CONSOLE_GUIDE.md path");
    const pausedLedgerEvt = pf.ledger.events.find((e) => e.event === "store_release_paused" && e.runId === "run-bridge-guide-1");
    assert.ok(pausedLedgerEvt !== undefined && pausedLedgerEvt.event === "store_release_paused");
    assert.equal(pausedLedgerEvt.hasConsoleGuide, true);
    assert.equal(pausedLedgerEvt.guidePath, guideFilePath);
    assert.doesNotMatch(JSON.stringify(pausedLedgerEvt), /console\.example\.invalid/);

    // 5c. Supervisor storeRelease.target="assets" and Lead lead_store_release(action="assets") both accepted by bridge.mjs
    await mailRuntime.onLeadTurnEnded({ agentId: "lead-store-1", outcome: { kind: "completed" }, timeline: [] });
    pauseWithConsoleGuide = false;
    const dispAssets = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "supervisor_dispatch_lead",
          arguments: {
            message: "@receipt listing assets Prepare store assets.",
            storeRelease: { target: "assets", platforms: ["ios"] },
          },
        },
      }],
    });
    assert.notEqual((dispAssets[0].result as { isError?: boolean }).isError, true, (dispAssets[0].result as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(readStoreReleaseRequest(stateDir, project.slug)?.target, "assets");
    await mailRuntime.onLeadTurnEnded({ agentId: "lead-store-1", outcome: { kind: "completed" }, timeline: [] });
    const assetsRes = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_store_release", arguments: { action: "assets", platforms: ["ios"] } } }],
    });
    assert.notEqual((assetsRes[0].result as { isError?: boolean }).isError, true, (assetsRes[0].result as { content: Array<{ text: string }> }).content[0].text);
    assert.match((assetsRes[0].result as { content: Array<{ text: string }> }).content[0].text, /Store release assets running asynchronously/);
    const assetsDeadline = Date.now() + 3000;
    while (
      Date.now() < assetsDeadline &&
      !runnerCalls.some((args) => args.includes("screenshot-studio"))
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(runnerCalls.some((args) => args.includes("screenshot-studio")), "action=assets must invoke screenshot-studio");
    assert.equal(readStoreReleaseRequest(stateDir, project.slug), undefined, "assets completion consumes on-request");

    // 6. Supervisor records Store note (lessons <= 120 lines + app card); over-limit refused; Agent refused; repo stays git-clean
    const noteBad = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "supervisor_record_store_note",
          arguments: { target: "lessons", content: Array.from({ length: 121 }, (_, i) => `row ${i + 1}`).join("\n") },
        },
      }],
    });
    assert.equal((noteBad[0].result as { isError?: boolean }).isError, true);
    assert.match((noteBad[0].result as { content: Array<{ text: string }> }).content[0].text, /store-notebook-limit-exceeded/);

    const noteOk = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "supervisor_record_store_note",
          arguments: { target: "lessons", content: "# Lessons\n| L-1 | android | Missing data safety | Fill form |\n" },
        },
      }],
    });
    assert.notEqual((noteOk[0].result as { isError?: boolean }).isError, true, (noteOk[0].result as { content: Array<{ text: string }> }).content[0].text);
    assert.ok(existsSync(join(homeDir, "vault-runtime", "store-memory", "lessons.md")));

    const appNoteOk = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "lead_record_store_note",
          arguments: { target: "app", appKey: "synth-bridge-app", content: "# Synth Bridge App\n- Staged Android internal\n" },
        },
      }],
    });
    assert.notEqual((appNoteOk[0].result as { isError?: boolean }).isError, true);
    assert.ok(existsSync(join(homeDir, "vault-runtime", "store-memory", "apps", "synth-bridge-app.md")));

    const agentNoteDenied = await runMcpSession({
      args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "supervisor_record_store_note",
          arguments: { target: "lessons", content: "# Denied" },
        },
      }],
    });
    assert.equal((agentNoteDenied[0].result as { isError?: boolean }).isError, true);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim(), "");
  } finally {
    spool.stop();
    registry.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(bareVault, { recursive: true, force: true });
  }
});

test("bridge.mjs agent_claim and lead_verify return structured queued guidance immediately and run FIFO", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-async-queue-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const spool = startSpool(stateDir, factory, { registry, pollMs: 15 });
  try {
    const correlations = new CorrelationRegistry(stateDir);
    const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir });
    const agentCorr = correlations.issue({ role: "agent", projectSlug: reg.slug, projectRoot: repoDir, task: "AQ-1" });
    const slowGate = `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 200)"`;

    await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "AQ-1", gate: slowGate, artifact: "README.md", description: "1. Bounded Outcome\nQueue test 1\n\n2. Contract Boundary & Regression Invariants\nNone\n\n3. Excluded / Deferred\nNone\n\n4. Verification\nGate" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "AQ-2", gate: "/usr/bin/true", artifact: "README.md", description: "1. Bounded Outcome\nQueue test 2\n\n2. Contract Boundary & Regression Invariants\nNone\n\n3. Excluded / Deferred\nNone\n\n4. Verification\nGate" } } },
      ],
    });

    const claimRes = await runMcpSession({
      args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "agent_claim",
          arguments: { task: "AQ-1", sha, outcome: "complete", scope: "README.md", verification: "ok", unknowns: "none" },
        },
      }],
    });
    const claimOut = claimRes[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(claimOut.isError, true);
    assert.match(claimOut.content[0].text, /Status: QUEUED/);
    assert.match(claimOut.content[0].text, /Position: 1 \(0 ahead\)/);
    assert.match(claimOut.content[0].text, /End your turn now/i);

    const verifyRes = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [{
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "lead_verify", arguments: { task: "AQ-2", commit: sha } },
      }],
    });
    const verifyOut = verifyRes[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(verifyOut.isError, true);
    const parsedVerify = JSON.parse(verifyOut.content[0].text) as Record<string, unknown>;
    assert.equal(parsedVerify.status, "queued");
    assert.equal(parsedVerify.position, 2);
    assert.equal(Array.isArray(parsedVerify.ahead) && parsedVerify.ahead.length, 1);

    const projFactory = registry.factoryForProject(reg.slug);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (projFactory.ledger.eventsFor("AQ-2").some((e) => e.event === "report_written")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(projFactory.ledger.eventsFor("AQ-1").findLast((e) => e.event === "gate_finished")?.verdict, "green");
    assert.equal(projFactory.ledger.eventsFor("AQ-2").findLast((e) => e.event === "gate_finished")?.verdict, "green");
  } finally {
    spool.stop();
    registry.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("ADR 0068: bridge lead_dispatch_agent refuses concurrent writable Peers per Project while allowing read-only Peers", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-single-writable-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const registry = createFactoryRegistry({ stateDir, root: factory });
  t.after(() => registry.stop());

  const liveAgents = new Map<string, { id: string; status: string; archivedAt: string | null; cwd: string; labels: Record<string, string> }>();
  let created = 0;
  const fakeDaemon = {
    agents: {
      list: async () => ({
        entries: [...liveAgents.values()].filter((a) => a.archivedAt === null).map((agent) => ({ agent })),
      }),
      create: async (options: { cwd?: string; labels?: Record<string, string> }) => {
        const id = `peer-sw-${++created}`;
        liveAgents.set(id, { id, status: "running", archivedAt: null, cwd: options.cwd ?? repoDir, labels: options.labels ?? {} });
        return { id };
      },
      ref: (id: string) => ({
        send: async () => ({ messageId: `msg-${id}` }),
        archive: async () => {
          const existing = liveAgents.get(id);
          if (existing) liveAgents.set(id, { ...existing, archivedAt: new Date().toISOString() });
          return { archivedAt: new Date().toISOString() };
        },
      }),
    },
  };
  const spool = startSpool(stateDir, factory, { registry, pollMs: 15, daemon: fakeDaemon as never, home: homeDir });
  t.after(() => spool.stop());

  const leadCorr = new CorrelationRegistry(stateDir).issue({ role: "lead", projectSlug: reg.slug, projectRoot: repoDir, agentId: "lead-1" });
  const brief = (summary: string) =>
    `1. Bounded Outcome\n${summary}\n\n2. Contract Boundary & Regression Invariants\nExisting HEAD stays green.\n\n3. Excluded / Deferred\nNone.\n\n4. Verification\ntrue`;

  const round1 = await runMcpSession({
    args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "ENG-A", gate: "true", description: brief("Writable A") } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["ENG-A"] } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "ENG-B", gate: "true", disposition: "engineer", description: brief("Writable B") } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["ENG-B"] } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "SCOUT-1", disposition: "scout", description: brief("Read-only scout") } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["SCOUT-1"] } } },
    ],
  });
  const byId1 = new Map(round1.map((r) => [r.id, r]));
  const resText = (map: Map<unknown, Record<string, unknown>>, id: number) =>
    map.get(id)!.result as { isError?: boolean; content: Array<{ text: string }> };

  assert.notEqual(resText(byId1, 2).isError, true, "ENG-A dispatches");
  const refusedB = resText(byId1, 4);
  assert.equal(refusedB.isError, true, "ENG-B is refused while ENG-A is live and unsettled");
  assert.match(refusedB.content[0].text, /writable-peer-in-flight/);
  assert.match(refusedB.content[0].text, /ENG-A/);
  assert.notEqual(resText(byId1, 6).isError, true, "SCOUT-1 dispatches concurrently alongside live ENG-A");
  assert.equal(created, 2, "only ENG-A and SCOUT-1 created Peers");

  const projFactory = registry.factoryForProject(reg.slug);
  const refusedEvt = projFactory.ledger.eventsFor("ENG-B").findLast((e) => e.event === "spawn_refused");
  assert.ok(refusedEvt && refusedEvt.event === "spawn_refused");
  assert.equal(refusedEvt.rule, "spawn:single-writable-peer");

  // Settle ENG-A GREEN, then dispatch [ENG-B, ENG-C] in one lead_dispatch_agent call:
  // ENG-B dispatches, ENG-C is refused, and the error surfaces both facts.
  const engAAgent = liveAgents.get("peer-sw-1")!;
  engAAgent.status = "idle";
  projFactory.ledger.append({ event: "claim_reported", task: "ENG-A", attempt: 1, sha, agent: "peer-sw-1" });
  projFactory.ledger.append({ event: "gate_started", task: "ENG-A", attempt: 1, cmd: "true" });
  projFactory.ledger.append({ event: "gate_finished", task: "ENG-A", attempt: 1, exit: 0, verdict: "green", note: "ok", sha });
  projFactory.ledger.append({ event: "report_written", task: "ENG-A", attempt: 1, path: "report-ENG-A-1.md" });

  const round2 = await runMcpSession({
    args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "ENG-C", gate: "true", description: brief("Writable C") } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: ["ENG-B", "ENG-C"] } } },
    ],
  });
  const byId2 = new Map(round2.map((r) => [r.id, r]));
  const multiRes = resText(byId2, 2);
  assert.equal(multiRes.isError, true);
  assert.match(multiRes.content[0].text, /spawn dispatched for ENG-B/);
  assert.match(multiRes.content[0].text, /writable-peer-in-flight/);
  assert.match(multiRes.content[0].text, /ENG-B/);
});

test("ADR 0071 slice 03: bridge.mjs dynamically gates tools/list and supervisor_dispatch_lead.storeRelease schema across mobile mode transitions without mutating the static catalog", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-adr0071-list-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const mobileRepo = makeGitRepo();
  mkdirSync(join(mobileRepo, "android", "app"), { recursive: true });
  writeFileSync(join(mobileRepo, "android", "app", "build.gradle"), "android {}\n");
  execFileSync("git", ["add", "."], { cwd: mobileRepo });
  execFileSync("git", ["commit", "-m", "chore: android marker"], { cwd: mobileRepo });

  try {
    const reg = ensureProjectRegistered(stateDir, realpathSync(mobileRepo));
    assert.equal(reg.ok, true);
    const correlations = new CorrelationRegistry(stateDir);
    const supCorr = correlations.issue({ role: "supervisor", projectSlug: reg.slug, projectRoot: realpathSync(mobileRepo) });
    const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: realpathSync(mobileRepo) });

    // 1. Mobile Project with mode: "off" -> Store Release tools and storeRelease param are omitted
    const supOff = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: mobileRepo,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    const supOffTools = (supOff[1].result as { tools: Array<{ name: string; description: string; inputSchema: { properties: Record<string, unknown> } }> }).tools;
    assert.equal(supOffTools.some((t) => t.name === "supervisor_record_store_note"), false);
    const supOffDispatch = supOffTools.find((t) => t.name === "supervisor_dispatch_lead");
    assert.ok(supOffDispatch);
    assert.equal("storeRelease" in supOffDispatch.inputSchema.properties, false);
    assert.doesNotMatch(supOffDispatch.description, /storeRelease|Store release|Hole/i);

    const leadOff = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: mobileRepo,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    const leadOffNames = (leadOff[1].result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.equal(leadOffNames.includes("lead_store_release"), false);
    assert.equal(leadOffNames.includes("lead_record_store_note"), false);

    // 2. Flip mode to "on-request" -> full Store Release tools and storeRelease param appear
    setProjectStoreReleaseSettings(stateDir, reg.slug, { mode: "on-request" });
    const supOn = await runMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: mobileRepo,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    const supOnTools = (supOn[1].result as { tools: Array<{ name: string; description: string; inputSchema: { properties: Record<string, unknown> } }> }).tools;
    assert.equal(supOnTools.some((t) => t.name === "supervisor_record_store_note"), true);
    const supOnDispatch = supOnTools.find((t) => t.name === "supervisor_dispatch_lead");
    assert.ok(supOnDispatch);
    assert.equal("storeRelease" in supOnDispatch.inputSchema.properties, true);
    assert.match(supOnDispatch.description, /storeRelease/);

    const leadOn = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: mobileRepo,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    const leadOnNames = (leadOn[1].result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.equal(leadOnNames.includes("lead_store_release"), true);
    assert.equal(leadOnNames.includes("lead_record_store_note"), true);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(mobileRepo, { recursive: true, force: true });
  }
});

test("ADR 0071 slice 03: bridge.mjs rejects disabled Store Release tools and supervisor_dispatch_lead.storeRelease on tools/call", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-adr0071-call-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const nonMobileRepo = makeGitRepo();
  const mobileRepo = makeGitRepo();
  mkdirSync(join(mobileRepo, "android", "app"), { recursive: true });
  writeFileSync(join(mobileRepo, "android", "app", "build.gradle"), "android {}\n");
  execFileSync("git", ["add", "."], { cwd: mobileRepo });
  execFileSync("git", ["commit", "-m", "chore: android marker"], { cwd: mobileRepo });

  try {
    const nonMobileReg = ensureProjectRegistered(stateDir, realpathSync(nonMobileRepo));
    const mobileReg = ensureProjectRegistered(stateDir, realpathSync(mobileRepo));
    assert.equal(nonMobileReg.ok, true);
    assert.equal(mobileReg.ok, true);
    const correlations = new CorrelationRegistry(stateDir);
    const nmSup = correlations.issue({ role: "supervisor", projectSlug: nonMobileReg.slug, projectRoot: realpathSync(nonMobileRepo) });
    const nmLead = correlations.issue({ role: "lead", projectSlug: nonMobileReg.slug, projectRoot: realpathSync(nonMobileRepo) });
    const mSup = correlations.issue({ role: "supervisor", projectSlug: mobileReg.slug, projectRoot: realpathSync(mobileRepo) });
    const mLead = correlations.issue({ role: "lead", projectSlug: mobileReg.slug, projectRoot: realpathSync(mobileRepo) });

    // 1. Non-mobile Project rejects all Store Release tools and storeRelease dispatch arg
    const nmSupRes = await runMcpSession({
      args: ["--correlation", nmSup.correlationId, "--state-dir", stateDir],
      cwd: nonMobileRepo,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "supervisor_record_store_note", arguments: { target: "lessons", content: "# Note" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "supervisor_dispatch_lead", arguments: { message: "Release app", storeRelease: { target: "staging" } } } },
      ],
    });
    const nmNoteErr = nmSupRes[0].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(nmNoteErr.isError, true);
    assert.match(nmNoteErr.content[0].text, /Store release.*disabled.*non-mobile/i);
    const nmDispatchErr = nmSupRes[1].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(nmDispatchErr.isError, true);
    assert.match(nmDispatchErr.content[0].text, /storeRelease.*disabled.*non-mobile|Store release.*disabled.*non-mobile/i);

    const nmLeadRes = await runMcpSession({
      args: ["--correlation", nmLead.correlationId, "--state-dir", stateDir],
      cwd: nonMobileRepo,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_store_release", arguments: { action: "probe" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_record_store_note", arguments: { target: "app", content: "# App" } } },
      ],
    });
    for (const r of nmLeadRes) {
      const err = r.result as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(err.isError, true);
      assert.match(err.content[0].text, /Store release.*disabled.*non-mobile/i);
    }

    // 2. Mobile Project with mode: "off" rejects Store Release tools and storeRelease dispatch arg
    const mSupRes = await runMcpSession({
      args: ["--correlation", mSup.correlationId, "--state-dir", stateDir],
      cwd: mobileRepo,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "supervisor_record_store_note", arguments: { target: "lessons", content: "# Note" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "supervisor_dispatch_lead", arguments: { message: "Release app", storeRelease: { target: "staging" } } } },
      ],
    });
    for (const r of mSupRes) {
      const err = r.result as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(err.isError, true);
      assert.match(err.content[0].text, /store-release-not-granted|Store release.*disabled/i);
    }

    const mLeadRes = await runMcpSession({
      args: ["--correlation", mLead.correlationId, "--state-dir", stateDir],
      cwd: mobileRepo,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_store_release", arguments: { action: "probe" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_record_store_note", arguments: { target: "app", content: "# App" } } },
      ],
    });
    for (const r of mLeadRes) {
      const err = r.result as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(err.isError, true);
      assert.match(err.content[0].text, /store-release-not-granted|Store release.*disabled/i);
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(nonMobileRepo, { recursive: true, force: true });
    rmSync(mobileRepo, { recursive: true, force: true });
  }
});

function openInteractiveMcpSession(options: { args: string[]; cwd: string }) {
  const child = spawn(process.execPath, [BRIDGE_BIN, ...options.args], {
    cwd: options.cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const byId = new Map<unknown, Record<string, unknown>>();
  const notifications: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  let stdoutBuf = Buffer.alloc(0);
  let stderrStr = "";
  let closed = false;
  let exitCode: number | null = null;

  child.stderr.on("data", (chunk: Buffer) => {
    stderrStr += chunk.toString("utf8");
  });

  const notifyWaiters = () => {
    for (const w of waiters.splice(0)) w();
  };

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    while (true) {
      const nlIndex = stdoutBuf.indexOf("\n");
      if (nlIndex === -1) break;
      const line = stdoutBuf.subarray(0, nlIndex).toString("utf8").trim();
      stdoutBuf = stdoutBuf.subarray(nlIndex + 1);
      if (line === "") continue;
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.id !== undefined && parsed.id !== null) {
        byId.set(parsed.id, parsed);
      } else {
        notifications.push(parsed);
      }
      notifyWaiters();
    }
  });

  const closePromise = new Promise<number | null>((resolveClose) => {
    child.on("close", (code) => {
      closed = true;
      exitCode = code;
      notifyWaiters();
      resolveClose(code);
    });
  });

  const waitUntil = (pred: () => boolean, label: string, timeoutMs = 5_000) =>
    new Promise<void>((resolveWait, rejectWait) => {
      if (pred()) return resolveWait();
      const timer = setTimeout(() => {
        rejectWait(new Error(`Timed out waiting for ${label}. stderr=${stderrStr} notifications=${JSON.stringify(notifications)}`));
      }, timeoutMs);
      const check = () => {
        if (pred()) {
          clearTimeout(timer);
          resolveWait();
        } else if (closed) {
          clearTimeout(timer);
          rejectWait(new Error(`Bridge closed while waiting for ${label}. code=${exitCode} stderr=${stderrStr}`));
        } else {
          waiters.push(check);
        }
      };
      waiters.push(check);
    });

  return {
    notifications,
    send(msg: Record<string, unknown>) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    },
    async request(id: number, method: string, params?: Record<string, unknown>) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })}\n`);
      await waitUntil(() => byId.has(id), `response id=${id} (${method})`);
      return byId.get(id)!;
    },
    async waitForNotificationCount(count: number, timeoutMs = 5_000) {
      await waitUntil(() => notifications.length >= count, `${count} notification(s)`, timeoutMs);
    },
    async close() {
      child.stdin.end();
      const code = await Promise.race([
        closePromise,
        new Promise<number | null>((_, reject) =>
          setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`Bridge did not exit cleanly after stdin.end() (dangling handle). stderr=${stderrStr}`));
          }, 3_000),
        ),
      ]);
      return code;
    },
  };
}

test("ADR 0071 slice 03: bridge.mjs emits notifications/tools/list_changed on tools/call and file-change transitions without looping inside tools/list and exits cleanly", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-adr0071-notify-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const mobileRepo = makeGitRepo();
  mkdirSync(join(mobileRepo, "android", "app"), { recursive: true });
  writeFileSync(join(mobileRepo, "android", "app", "build.gradle"), "android {}\n");
  execFileSync("git", ["add", "."], { cwd: mobileRepo });
  execFileSync("git", ["commit", "-m", "chore: android marker"], { cwd: mobileRepo });

  try {
    const reg = ensureProjectRegistered(stateDir, realpathSync(mobileRepo));
    assert.equal(reg.ok, true);
    const correlations = new CorrelationRegistry(stateDir);
    const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: realpathSync(mobileRepo) });
    const supCorr = correlations.issue({ role: "supervisor", projectSlug: reg.slug, projectRoot: realpathSync(mobileRepo) });

    // Scenario A: tools/list updates signature without emitting list_changed (no loop)
    {
      const session = openInteractiveMcpSession({
        args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
        cwd: mobileRepo,
      });
      try {
        const initRes = await session.request(1, "initialize", {});
        assert.equal((initRes.result as { capabilities?: { tools?: { listChanged?: boolean } } }).capabilities?.tools?.listChanged, true);
        const list1 = await session.request(2, "tools/list");
        assert.equal(((list1.result as { tools: Array<{ name: string }> }).tools).some((t) => t.name === "lead_store_release"), false);

        // Flip settings, then immediately call tools/list -> must return updated tools without triggering a tools/list loop
        setProjectStoreReleaseSettings(stateDir, reg.slug, { mode: "on-request" });
        const list2 = await session.request(3, "tools/list");
        assert.equal(((list2.result as { tools: Array<{ name: string }> }).tools).some((t) => t.name === "lead_store_release"), true);
        await new Promise((r) => setTimeout(r, 120));
        const countAfterList2 = session.notifications.filter((n) => n.method === "notifications/tools/list_changed").length;
        assert.ok(countAfterList2 <= 1, `tools/list must not loop list_changed (got ${countAfterList2})`);

        // Follow-up tools/list and tools/call see same signature -> zero additional list_changed
        await session.request(4, "tools/list");
        await session.request(5, "tools/call", { name: "lead_read_ledger", arguments: {} });
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(session.notifications.filter((n) => n.method === "notifications/tools/list_changed").length, countAfterList2);
      } finally {
        const code = await session.close();
        assert.equal(code, 0);
      }
    }

    // Scenario B: transition detected on tools/call emits notifications/tools/list_changed,
    // while on-request <-> auto-staging emits zero notifications
    {
      setProjectStoreReleaseSettings(stateDir, reg.slug, { mode: "off" });
      const session = openInteractiveMcpSession({
        args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
        cwd: mobileRepo,
      });
      try {
        await session.request(1, "initialize", {});
        const listOff = await session.request(2, "tools/list");
        assert.equal(((listOff.result as { tools: Array<{ name: string }> }).tools).some((t) => t.name === "supervisor_record_store_note"), false);

        // Flip to on-request and immediately call supervisor_read_ledger
        setProjectStoreReleaseSettings(stateDir, reg.slug, { mode: "on-request" });
        await session.request(3, "tools/call", { name: "supervisor_read_ledger", arguments: {} });
        await session.waitForNotificationCount(1);
        assert.equal(session.notifications[0].method, "notifications/tools/list_changed");

        const listOn = await session.request(4, "tools/list");
        assert.equal(((listOn.result as { tools: Array<{ name: string }> }).tools).some((t) => t.name === "supervisor_record_store_note"), true);

        // Flip on-request -> auto-staging: capability tier remains "full", so zero new notifications
        setProjectStoreReleaseSettings(stateDir, reg.slug, { mode: "auto-staging" });
        await session.request(5, "tools/call", { name: "supervisor_read_ledger", arguments: {} });
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(session.notifications.length, 1);
      } finally {
        const code = await session.close();
        assert.equal(code, 0);
      }
    }

    // Scenario C: idle bridge detects project-settings.json flip via file watcher outside tools/list and exits cleanly
    {
      setProjectStoreReleaseSettings(stateDir, reg.slug, { mode: "off" });
      const session = openInteractiveMcpSession({
        args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
        cwd: mobileRepo,
      });
      try {
        await session.request(1, "initialize", {});
        await session.request(2, "tools/list");
        assert.equal(session.notifications.length, 0);

        // Flip mode externally with NO further RPC requests
        setProjectStoreReleaseSettings(stateDir, reg.slug, { mode: "on-request" });
        await session.waitForNotificationCount(1, 5_000);
        assert.equal(session.notifications[0].method, "notifications/tools/list_changed");

        const listAfter = await session.request(3, "tools/list");
        assert.equal(((listAfter.result as { tools: Array<{ name: string }> }).tools).some((t) => t.name === "lead_store_release"), true);
      } finally {
        const code = await session.close();
        assert.equal(code, 0);
      }
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(mobileRepo, { recursive: true, force: true });
  }
});

test("ADR 0073 wave 2: supervisor_inspect_factory & supervisor_setup_factory expose flat schemas to Supervisor only, authorize via Spool, and honor notifications/tools/list_changed", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-adr0073-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const userHome = join(homeDir, "user-home");
  mkdirSync(userHome, { recursive: true });
  const mobileRepo = makeGitRepo();
  mkdirSync(join(mobileRepo, "ios"), { recursive: true });
  writeFileSync(join(mobileRepo, "ios", "Podfile"), "platform :ios, '15.0'\n");
  execFileSync("git", ["add", "."], { cwd: mobileRepo });
  execFileSync("git", ["commit", "-m", "chore: ios marker"], { cwd: mobileRepo });

  const reg = ensureProjectRegistered(stateDir, realpathSync(mobileRepo));
  assert.equal(reg.ok, true);
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const correlations = new CorrelationRegistry(stateDir);
  const supCorr = correlations.issue({ role: "supervisor", projectSlug: reg.slug, projectRoot: realpathSync(mobileRepo) });
  const leadCorr = correlations.issue({ role: "lead", projectSlug: reg.slug, projectRoot: realpathSync(mobileRepo) });

  const spool = startSpool(stateDir, factory, {
    registry,
    home: homeDir,
    userHome,
    pollMs: 25,
    listPlugins: async () => ({ ok: true, plugins: [] }),
    vaultRunner: async (call) => {
      if (call.command === "gh" && call.args[0] === "auth") {
        return Buffer.from(JSON.stringify({ hosts: { "github.com": [{ login: "octocat", active: true, state: "success" }] } }));
      }
      return Buffer.from("");
    },
  });

  try {
    // 1. Flat JSON Schema validation (zero oneOf / anyOf anywhere)
    const supSession = openInteractiveMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: mobileRepo,
    });
    try {
      await supSession.request(1, "initialize", {});
      const listRes = await supSession.request(2, "tools/list");
      const tools = (listRes.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools;
      const inspectTool = tools.find((t) => t.name === "supervisor_inspect_factory");
      const setupTool = tools.find((t) => t.name === "supervisor_setup_factory");
      assert.ok(inspectTool, "supervisor_inspect_factory listed for supervisor");
      assert.ok(setupTool, "supervisor_setup_factory listed for supervisor");

      const containsUnionKeyword = (node: unknown): boolean => {
        if (node === null || typeof node !== "object") return false;
        if (Array.isArray(node)) return node.some(containsUnionKeyword);
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (k === "oneOf" || k === "anyOf") return true;
          if (containsUnionKeyword(v)) return true;
        }
        return false;
      };
      assert.equal(containsUnionKeyword(setupTool.inputSchema), false, "supervisor_setup_factory schema must be flat (no oneOf/anyOf)");
      const items = (setupTool.inputSchema.properties as { actions: { items: { type: string; required: string[]; properties: Record<string, unknown> } } }).actions.items;
      assert.equal(items.type, "object");
      assert.deepEqual(items.required, ["kind"]);
      assert.deepEqual(
        Object.keys(items.properties).sort(),
        ["branch", "description", "enabled", "id", "kind", "mode", "name", "owner", "pack", "projectId", "sha256", "target"],
      );
      const kindEnum = (items.properties.kind as { enum?: string[] }).enum ?? [];
      assert.equal(kindEnum.includes("publish_github_private"), true);
      assert.equal(kindEnum.includes("connect_github_origin"), true);

      // 2. End-to-end Tier 0 inspection over bridge.mjs -> Spool
      const inspectRes = await supSession.request(3, "tools/call", {
        name: "supervisor_inspect_factory",
        arguments: { workspace: mobileRepo },
      });
      const inspectResult = inspectRes.result as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(inspectResult.isError, undefined);
      const snapshot = JSON.parse(inspectResult.content[0].text) as { isMobile: boolean; ghAuth: { authenticated: boolean; user: string } };
      assert.equal(snapshot.isMobile, true);
      assert.equal(snapshot.ghAuth.authenticated, true);
      assert.equal(snapshot.ghAuth.user, "octocat");

      // 3. End-to-end Tier 2 proposal over bridge.mjs -> Spool
      const setupRes = await supSession.request(4, "tools/call", {
        name: "supervisor_setup_factory",
        arguments: {
          actions: [{ kind: "set_store_release_mode", mode: "on-request" }],
          reason: "Enable mobile store staging for iOS",
          workspace: mobileRepo,
        },
      });
      const setupResult = setupRes.result as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(setupResult.isError, undefined);
      const parsedSetup = JSON.parse(setupResult.content[0].text) as {
        ok: boolean;
        applied: boolean;
        proposalPending: boolean;
        tier: number;
        proposalId: string;
        actionsHash: string;
      };
      assert.equal(parsedSetup.ok, true);
      assert.equal(parsedSetup.applied, false);
      assert.equal(parsedSetup.proposalPending, true);
      assert.equal(parsedSetup.tier, 2);
      assert.equal(readSetupProposal(stateDir, reg.slug)?.id, parsedSetup.proposalId);

      // 4. Bridge still emits notifications/tools/list_changed when Store release flips to on-request
      setProjectStoreReleaseSettings(stateDir, reg.slug, { mode: "on-request" });
      await supSession.waitForNotificationCount(1, 5_000);
      assert.equal(supSession.notifications[0].method, "notifications/tools/list_changed");
      const listUnlocked = await supSession.request(5, "tools/list");
      assert.equal(
        ((listUnlocked.result as { tools: Array<{ name: string }> }).tools).some((t) => t.name === "supervisor_record_store_note"),
        true,
      );
    } finally {
      const code = await supSession.close();
      assert.equal(code, 0);
    }

    // 5. Lead cannot call supervisor_inspect_factory or supervisor_setup_factory at bridge OR Spool layers
    const leadSession = openInteractiveMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: mobileRepo,
    });
    try {
      await leadSession.request(1, "initialize", {});
      const illegalLeadCall = await leadSession.request(2, "tools/call", {
        name: "supervisor_inspect_factory",
        arguments: { workspace: mobileRepo },
      });
      assert.equal((illegalLeadCall.result as { isError?: boolean }).isError, true);
    } finally {
      const code = await leadSession.close();
      assert.equal(code, 0);
    }

    for (const badSeat of ["lead", "agent", undefined] as const) {
      const inspectDenied = await handleSpoolRequest(
        factory,
        {
          id: `spool-inspect-${badSeat ?? "unbound"}`,
          kind: "factory_inspect",
          workspace: mobileRepo,
          ...(badSeat !== undefined ? { seat: badSeat } : {}),
        },
        { home: homeDir, userHome },
        registry,
      );
      assert.equal(inspectDenied.ok, false);
      assert.equal(inspectDenied.code, "seat-not-authorized");

      const setupDenied = await handleSpoolRequest(
        factory,
        {
          id: `spool-setup-${badSeat ?? "unbound"}`,
          kind: "factory_setup",
          actions: [{ kind: "vault_hydrate" }],
          reason: "Unauthorized setup attempt",
          workspace: mobileRepo,
          ...(badSeat !== undefined ? { seat: badSeat } : {}),
        },
        { home: homeDir, userHome },
        registry,
      );
      assert.equal(setupDenied.ok, false);
      assert.equal(setupDenied.code, "seat-not-authorized");
    }
  } finally {
    spool.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(mobileRepo, { recursive: true, force: true });
  }
});

test("ADR 0073 wave 2: factory_inspect and factory_setup refuse cross-project workspace overrides on a bound projectSlug while allowing same-project and unbound workspaces", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-cross-proj-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const userHome = join(homeDir, "user-home");
  mkdirSync(userHome, { recursive: true });
  const repoA = makeGitRepo();
  const repoB = makeGitRepo();
  const regA = ensureProjectRegistered(stateDir, realpathSync(repoA));
  const regB = ensureProjectRegistered(stateDir, realpathSync(repoB));
  assert.equal(regA.ok, true);
  assert.equal(regB.ok, true);

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const correlations = new CorrelationRegistry(stateDir);
  const supCorrA = correlations.issue({ role: "supervisor", projectSlug: regA.slug, projectRoot: realpathSync(repoA) });

  const spool = startSpool(stateDir, factory, {
    registry,
    home: homeDir,
    userHome,
    pollMs: 25,
    listPlugins: async () => ({ ok: true, plugins: [] }),
  });

  try {
    // 1. Direct Spool: bound projectSlug A + workspace B -> cross-project-refused
    const crossInspect = await handleSpoolRequest(
      factory,
      {
        id: "spool-cross-inspect",
        kind: "factory_inspect",
        projectSlug: regA.slug,
        workspace: repoB,
        seat: "supervisor",
      },
      { home: homeDir, userHome },
      registry,
    );
    assert.equal(crossInspect.ok, false);
    assert.equal(crossInspect.code, "cross-project-refused");

    const crossSetup = await handleSpoolRequest(
      factory,
      {
        id: "spool-cross-setup",
        kind: "factory_setup",
        actions: [{ kind: "set_release_mode", mode: "on-request" }],
        reason: "Cross-project setup attempt should be refused",
        projectSlug: regA.slug,
        workspace: repoB,
        seat: "supervisor",
      },
      { home: homeDir, userHome },
      registry,
    );
    assert.equal(crossSetup.ok, false);
    assert.equal(crossSetup.code, "cross-project-refused");
    assert.equal(readSetupProposal(stateDir, regB.slug), undefined, "Project B must not be mutated on Project A's lane");

    // 2. Bridge MCP session bound to Project A passing workspace B -> cross-project-refused
    const supSessionA = openInteractiveMcpSession({
      args: ["--correlation", supCorrA.correlationId, "--state-dir", stateDir],
      cwd: repoA,
    });
    try {
      await supSessionA.request(1, "initialize", {});
      const bridgeCrossInspect = await supSessionA.request(2, "tools/call", {
        name: "supervisor_inspect_factory",
        arguments: { workspace: repoB },
      });
      const inspectResult = bridgeCrossInspect.result as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(inspectResult.isError, true);
      assert.match(inspectResult.content[0]!.text, /cross-project-refused/);

      const bridgeCrossSetup = await supSessionA.request(3, "tools/call", {
        name: "supervisor_setup_factory",
        arguments: {
          actions: [{ kind: "set_release_mode", mode: "on-request" }],
          reason: "Bridge cross-project setup attempt",
          workspace: repoB,
        },
      });
      const setupResult = bridgeCrossSetup.result as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(setupResult.isError, true);
      assert.match(setupResult.content[0]!.text, /cross-project-refused/);
      assert.equal(readSetupProposal(stateDir, regB.slug), undefined);

      // 3. Same-project workspace on bound Project A still succeeds
      const sameProjInspect = await supSessionA.request(4, "tools/call", {
        name: "supervisor_inspect_factory",
        arguments: { workspace: repoA },
      });
      assert.equal((sameProjInspect.result as { isError?: boolean }).isError, undefined);
    } finally {
      const code = await supSessionA.close();
      assert.equal(code, 0);
    }

    // 4. Unbound Spool call targeting Project B by workspace still succeeds
    const unboundInspectB = await handleSpoolRequest(
      factory,
      {
        id: "spool-unbound-inspect-b",
        kind: "factory_inspect",
        workspace: repoB,
        seat: "supervisor",
      },
      { home: homeDir, userHome },
      registry,
    );
    assert.equal(unboundInspectB.ok, true);
  } finally {
    spool.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoA, { recursive: true, force: true });
    rmSync(repoB, { recursive: true, force: true });
  }
});

test("ADR 0073 wave 3a: setupProposalApprove unlocks Store Release tools live via notifications/tools/list_changed without Supervisor handoff on opencode", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-wave3a-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const userHome = join(homeDir, "user-home");
  mkdirSync(userHome, { recursive: true });
  const mobileRepo = makeGitRepo();
  mkdirSync(join(mobileRepo, "ios"), { recursive: true });
  writeFileSync(join(mobileRepo, "ios", "Podfile"), "platform :ios, '15.0'\n");
  execFileSync("git", ["add", "."], { cwd: mobileRepo });
  execFileSync("git", ["commit", "-m", "chore: ios marker"], { cwd: mobileRepo });

  const reg = ensureProjectRegistered(stateDir, realpathSync(mobileRepo));
  assert.equal(reg.ok, true);
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const registry = createFactoryRegistry({ stateDir, root: factory });
  const correlations = new CorrelationRegistry(stateDir);
  const supCorr = correlations.issue({ role: "supervisor", projectSlug: reg.slug, projectRoot: realpathSync(mobileRepo) });

  const fakeDaemon = {
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              id: "sup-oc-live",
              status: "idle" as const,
              provider: "opencode/claude-sonnet-4",
              cwd: realpathSync(mobileRepo),
              archivedAt: null,
              labels: { seat: "supervisor", project: reg.slug },
              lastUserMessageAt: "2026-11-26T10:00:00.000Z",
            },
          },
        ],
      }),
      ref: () => ({
        send: async () => ({}),
        archive: async () => ({}),
        cancel: async () => ({}),
      }),
      create: async () => ({ agent: { id: "unused" } }),
    },
    providers: { list: async () => [] },
  };
  writeProjectRegistration(stateDir, reg.slug, { root: realpathSync(mobileRepo), supervisor: "sup-oc-live" });

  const spool = startSpool(stateDir, factory, {
    registry,
    home: homeDir,
    userHome,
    pollMs: 25,
    listPlugins: async () => ({ ok: true, plugins: [] }),
  });

  const wakeups: Array<{ slug: string; requestId: string; text: string }> = [];
  const handlers = createSurfaceHandlers({
    factory,
    registry,
    stateDir,
    home: homeDir,
    userHome,
    daemon: fakeDaemon as never,
    notifySupervisorSetup: (slug, requestId, text) => {
      wakeups.push({ slug, requestId, text });
    },
  });

  try {
    const supSession = openInteractiveMcpSession({
      args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
      cwd: mobileRepo,
    });
    try {
      await supSession.request(1, "initialize", {});
      const listBefore = await supSession.request(2, "tools/list");
      assert.equal(
        ((listBefore.result as { tools: Array<{ name: string }> }).tools).some((t) => t.name === "supervisor_record_store_note"),
        false,
      );

      const setupRes = await supSession.request(3, "tools/call", {
        name: "supervisor_setup_factory",
        arguments: {
          actions: [{ kind: "set_store_release_mode", mode: "on-request" }],
          reason: "Unlock mobile Store Release live",
          workspace: mobileRepo,
        },
      });
      const setupParsed = JSON.parse((setupRes.result as { content: Array<{ text: string }> }).content[0]!.text) as {
        ok: boolean;
        proposalId: string;
        actionsHash: string;
      };
      assert.equal(setupParsed.ok, true);

      const approveRes = await handlers.setupProposalApprove({
        projectRoot: mobileRepo,
        proposalId: setupParsed.proposalId,
        actionsHash: setupParsed.actionsHash,
      });
      assert.equal(approveRes.ok, true);
      if (!approveRes.ok) return;
      assert.equal(approveRes.supervisorNeedsHandoff, false, "opencode Supervisor unlocks live without handoff prompt");
      assert.equal(wakeups.length, 1);
      assert.match(wakeups[0]!.text, /Store Release Boundary/i);

      await supSession.waitForNotificationCount(1, 5_000);
      assert.equal(supSession.notifications[0]!.method, "notifications/tools/list_changed");

      const listAfter = await supSession.request(4, "tools/list");
      assert.equal(
        ((listAfter.result as { tools: Array<{ name: string }> }).tools).some((t) => t.name === "supervisor_record_store_note"),
        true,
      );

      const noteCall = await supSession.request(5, "tools/call", {
        name: "supervisor_record_store_note",
        arguments: { target: "lessons", content: "- Wait for TestFlight processing", workspace: mobileRepo },
      });
      assert.equal((noteCall.result as { isError?: boolean }).isError, undefined);
    } finally {
      const code = await supSession.close();
      assert.equal(code, 0);
    }
  } finally {
    spool.stop();
    registry.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(mobileRepo, { recursive: true, force: true });
  }
});

test("R2 bridge.mjs kickoff disposition delivery across all 4 dispositions, R3 hidden legacy tools backward-compatibility & cross-role denial, and R5 Watch soft-block across lead_merge / lead_accept_task / supervisor_accept_task", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-m2-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const repoDir = makeGitRepo();
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  const factory = createFactory({
    stateDir,
    fetchTimeline: async () => ({ ok: true, entries: [{ seq: 1, item: { type: "assistant_message", text: "checked" } }] }),
    watchCopilotProbe: () => true,
    watchCopilotRunner: async () => ({
      code: 0,
      stdout: "destructive-writes: 0\ntest-weakened: 0.8\nstuck-loop: 0\nscope-creep: 0\nsecret-leak: 0",
      stderr: "",
      timedOut: false,
    }),
  });
  const reg = ensureProjectRegistered(stateDir, repoDir);
  assert.equal(reg.ok, true);
  const slug = reg.ok ? reg.slug : "demo";
  const registry = createFactoryRegistry({ stateDir, root: factory });

  const createdPrompts: string[] = [];
  const fakeDaemon = {
    agents: {
      list: async () => ({ entries: [] }),
      create: async (opts: { prompt?: string }) => {
        createdPrompts.push(opts.prompt ?? "");
        return { id: `peer-${createdPrompts.length}` };
      },
      ref: () => ({ send: async () => ({ messageId: "m-1" }), cancel: async () => {}, archive: async () => {} }),
    },
  };
  const spool = startSpool(stateDir, factory, { registry, pollMs: 10, daemon: fakeDaemon as never, home: homeDir });
  t.after(() => spool.stop());

  const correlations = new CorrelationRegistry(stateDir);
  const leadCorr = correlations.issue({ role: "lead", projectSlug: slug, projectRoot: repoDir, agentId: "lead-1" });
  const supCorr = correlations.issue({ role: "supervisor", projectSlug: slug, projectRoot: repoDir, agentId: "sup-1" });
  const agentCorr = correlations.issue({ role: "agent", projectSlug: slug, projectRoot: repoDir, task: "M2-ENG", agentId: "agent-1" });

  // 1. R2 kickoff disposition delivery across all 4 dispositions (direct Spool fallback)
  for (const disposition of ["engineer", "scout", "architect", "reviewer"] as const) {
    const task = `M2-KICK-${disposition.toUpperCase()}`;
    const res = await runMcpSession({
      args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "lead_set_contract",
            arguments: {
              task,
              gate: disposition === "engineer" ? "true" : "",
              disposition,
              reopenConditions: ["premise mismatch"],
              description: brief4(`Task for ${disposition}`),
            },
          },
        },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_dispatch_agent", arguments: { tasks: [task] } } },
      ],
    });
    for (const r of res) {
      const toolRes = r.result as { isError?: boolean; content: Array<{ text: string }> };
      assert.notEqual(toolRes.isError, true, toolRes.content[0].text);
    }
    const prompt = createdPrompts.at(-1)!;
    assert.ok(prompt.includes(`Disposition guidance (${disposition}):`), `${disposition} guidance present`);
    assert.equal(prompt.match(/Disposition guidance \(/g)?.length, 1, `${disposition} guidance not duplicated`);
    assert.ok(prompt.indexOf(`Execute task ${task}:`) < prompt.indexOf(`Disposition guidance (${disposition}):`));
    assert.ok(prompt.indexOf(`Disposition guidance (${disposition}):`) < prompt.indexOf("Reopen if: premise mismatch"));
    assert.doesNotMatch(prompt, /\b(Owner|Supervisor|Driver|GateQueue)\b/, `${disposition} stays topology-blind`);
    if (disposition !== "engineer") {
      assert.ok(prompt.includes("read-only-disposition-fence"), `${disposition} carries read-only fence`);
      assert.doesNotMatch(prompt, /--sha/, `${disposition} omits --sha`);
    }
  }

  // 2. R3 hidden legacy tools: tools/call backward compatibility & cross-role denial
  const projectFactory = registry.factoryForProject(slug);
  const legLeadCreate = await runMcpSession({
    args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "LEG-1", gate: "true", description: brief4("Leg 1") } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_create_worktree", arguments: { task: "LEG-1" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "LEG-RETIRE", gate: "true", description: brief4("Leg retire") } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "lead_retire_task", arguments: { task: "LEG-RETIRE", reason: "retired via legacy alias" } } },
    ],
  });
  for (const r of legLeadCreate) {
    const toolRes = r.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(toolRes.isError, true, toolRes.content[0].text);
  }
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  const legClaim = await projectFactory.claim({
    task: "LEG-1",
    sha: headSha,
    handoff: { outcome: "complete", scope: "README.md", verification: "true", unknowns: "none" },
  });
  assert.equal(legClaim.verdict, "green");
  await projectFactory.accept({ task: "LEG-1", attempt: 1 });
  const legLeadRemove = await runMcpSession({
    args: ["--correlation", leadCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_remove_worktree", arguments: { task: "LEG-1" } } },
    ],
  });
  assert.notEqual((legLeadRemove[0].result as { isError?: boolean }).isError, true, (legLeadRemove[0].result as { content: Array<{ text: string }> }).content[0].text);

  const legSupRes = await runMcpSession({
    args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_set_contract", arguments: { task: "LEG-2", gate: "true", description: brief4("Leg 2") } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_create_worktree", arguments: { task: "LEG-2" } } },
    ],
  });
  // supervisor cannot call lead_set_contract or lead_create_worktree
  assert.equal((legSupRes[0].result as { isError?: boolean }).isError, true);
  assert.equal((legSupRes[1].result as { isError?: boolean }).isError, true);

  projectFactory.setContract({ task: "LEG-SUP-1", workspace: repoDir, gate: "true", seat: "lead", description: brief4("Sup close 1") });
  projectFactory.setContract({ task: "LEG-SUP-2", workspace: repoDir, gate: "true", seat: "lead", description: brief4("Sup close 2") });
  const supLegacyClose = await runMcpSession({
    args: ["--correlation", supCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_close_task", arguments: { task: "LEG-SUP-1", reason: "sup close" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_retire_task", arguments: { task: "LEG-SUP-2", reason: "sup retire" } } },
    ],
  });
  assert.notEqual((supLegacyClose[0].result as { isError?: boolean }).isError, true);
  assert.notEqual((supLegacyClose[1].result as { isError?: boolean }).isError, true);

  const agentDeny = await runMcpSession({
    args: ["--correlation", agentCorr.correlationId, "--state-dir", stateDir],
    cwd: repoDir,
    requests: [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lead_retire_task", arguments: { task: "LEG-SUP-1", reason: "no" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lead_create_worktree", arguments: { task: "LEG-SUP-1" } } },
    ],
  });
  assert.equal((agentDeny[0].result as { isError?: boolean }).isError, true);
  assert.equal((agentDeny[1].result as { isError?: boolean }).isError, true);

  // 3. R5 Watch soft-block across lead_merge and supervisor_accept_task (both test-weakened and secret-leak)
  for (const [task, acceptTool, answers] of [
    ["WSB-MCP-1", "lead_merge", { "destructive-writes": 0, "test-weakened": 0.8, "stuck-loop": 0, "scope-creep": 0, "secret-leak": 0 }],
    ["WSB-MCP-2", "lead_merge", { "destructive-writes": 0, "test-weakened": 0, "stuck-loop": 0, "scope-creep": 0, "secret-leak": 0.65 }],
    ["WSB-MCP-3", "supervisor_accept_task", { "destructive-writes": 0, "test-weakened": 0.8, "stuck-loop": 0, "scope-creep": 0, "secret-leak": 0 }],
  ] as const) {
    projectFactory.setContract({ task, workspace: repoDir, gate: "true", seat: "lead", description: brief4(`Watch ${task}`) });
    writeFileSync(join(repoDir, `${task}.txt`), `${task}\n`);
    execFileSync("git", ["add", `${task}.txt`], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", task], { cwd: repoDir });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
    const outcome = await projectFactory.claim({
      task,
      sha,
      agent: `peer-${task}`,
      handoff: { outcome: "complete", scope: `${task}.txt`, verification: "true", unknowns: "none" },
    });
    assert.equal(outcome.verdict, "green");
    projectFactory.ledger.append({
      event: "watch_written",
      task,
      attempt: 1,
      model: "copilot/gpt-5.4",
      outcome: "written",
      durationMs: 10,
      answers: { ...answers },
    });

    const corr = acceptTool === "supervisor_accept_task" ? supCorr.correlationId : leadCorr.correlationId;
    const res = await runMcpSession({
      args: ["--correlation", corr, "--state-dir", stateDir],
      cwd: repoDir,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: acceptTool, arguments: { task, attempt: 1 } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: acceptTool, arguments: { task, attempt: 1, acknowledgeWatch: "too short" } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: acceptTool, arguments: { task, attempt: 1, acknowledgeWatch: `verified ${task} manually` } } },
      ],
    });
    const r1 = res[0].result as { isError?: boolean; content: Array<{ text: string }> };
    const r2 = res[1].result as { isError?: boolean; content: Array<{ text: string }> };
    const r3 = res[2].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(r1.isError, true);
    assert.match(r1.content[0].text, /^watch-soft-blocked:/);
    assert.equal(r2.isError, true);
    assert.match(r2.content[0].text, /^watch-soft-blocked:/);
    assert.notEqual(r3.isError, true, r3.content[0].text);
    const acc = projectFactory.ledger.eventsFor(task).findLast((e) => e.event === "attempt_accepted");
    assert.equal(acc?.watchAck, `verified ${task} manually`);
  }
});

test("unbound factory_dispatch_supervisor enforces registration locally before spool writes and forwards allowUnregistered", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "factory-bridge-unreg-"));
  const stateDir = join(homeDir, "plugin-state", "paseo-factory");
  const regRepo = makeGitRepo();
  const unregRepo = makeGitRepo();
  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const reg = ensureProjectRegistered(stateDir, regRepo);
  assert.equal(reg.ok, true);

  const dispatched: Array<Record<string, unknown>> = [];
  const spool = startSpool(stateDir, factory, {
    pollMs: 25,
    supervisorDispatch: async (req) => {
      dispatched.push({ ...req });
      return { id: req.id, ok: true, summary: "queued", project: "x", mailId: "m-1" };
    },
  });

  try {
    const responses = await runMcpSession({
      args: ["--state-dir", stateDir],
      env: { PATH: process.env.PATH },
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "factory_dispatch_supervisor", arguments: { workspace: unregRepo, message: "Blocked" } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "factory_dispatch_supervisor", arguments: { workspace: "", message: "Blocked" } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "factory_dispatch_supervisor", arguments: { workspace: homeDir, message: "Blocked" } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "factory_dispatch_supervisor", arguments: { workspace: regRepo, message: "Registered OK" } } },
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "factory_dispatch_supervisor", arguments: { workspace: unregRepo, message: "Legacy OK", allowUnregistered: true } } },
      ],
    });

    const unregRes = responses[1].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(unregRes.isError, true);
    assert.match(unregRes.content[0].text, /unregistered-project/);

    const emptyWsRes = responses[2].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(emptyWsRes.isError, true);
    assert.match(emptyWsRes.content[0].text, /unknown-project/);

    const nonGitRes = responses[3].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(nonGitRes.isError, true);
    assert.match(nonGitRes.content[0].text, /unknown-project/);

    const regRes = responses[4].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(regRes.isError, true, regRes.content[0].text);

    const allowRes = responses[5].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(allowRes.isError, true, allowRes.content[0].text);

    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0]?.message, "Registered OK");
    assert.equal(dispatched[1]?.message, "Legacy OK");
    assert.equal(dispatched[1]?.allowUnregistered, true);
  } finally {
    spool.stop();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(regRepo, { recursive: true, force: true });
    rmSync(unregRepo, { recursive: true, force: true });
  }
});
