import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import { resolveProject } from "../plugin/server/core/project.ts";
import { readProjectRegistration, writeProjectRegistration } from "../plugin/server/projects.ts";
import {
  createLeadMailRuntime,
  LEAD_ROTATE_TOKENS,
  LEDGER_DIGEST_EXCLUDED_EVENTS,
  LEDGER_DIGEST_LINE_MAX_CHARS,
  LEDGER_DIGEST_LINES,
  LEDGER_DIGEST_MAX_BYTES,
  renderLedgerDigest,
} from "../plugin/server/lead-mailbox.ts";
import { handleSpoolRequest } from "../plugin/server/spool.ts";
import type { SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import type { LedgerEvent } from "../src/events.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

function initRepo(dir: string): { repo: string; baseSha: string } {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# init\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  return { repo, baseSha };
}

type FakeAgent = {
  id: string;
  status?: string;
  labels?: Record<string, string>;
  cwd?: string;
  lastUsage?: { contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null;
};

function makeFakeDaemon(agents: FakeAgent[]): SurfaceDaemonApi {
  return {
    agents: {
      list: async (options?: { filter?: { labels?: Record<string, string> } }) => {
        const filter = options?.filter;
        const kept = agents.filter((agent) => {
          if (filter?.labels !== undefined) {
            for (const [key, value] of Object.entries(filter.labels)) {
              if (agent.labels?.[key] !== value) return false;
            }
          }
          return true;
        });
        return {
          entries: kept.map((agent) => ({
            agent: {
              id: agent.id,
              provider: "pi/zai/glm-5.3",
              title: null,
              status: agent.status ?? "idle",
              model: null,
              labels: agent.labels ?? {},
              archivedAt: null,
              requiresAttention: false,
              attentionReason: null,
              updatedAt: "2026-12-24T00:00:00.000Z",
              cwd: agent.cwd ?? "/tmp",
              lastUsage: agent.lastUsage ?? null,
            },
          })),
        };
      },
      create: async () => {
        throw new Error("create not expected");
      },
      ref: () => ({
        send: async () => {},
        archive: async () => {},
        cancel: async () => {},
        timeline: async () => [],
      }),
    },
  } as unknown as SurfaceDaemonApi;
}

test("renderLedgerDigest filters noisy events, adds [task] tags, keeps census, and caps lines/bytes", () => {
  const ts = "2026-12-24T10:00:00.000Z";
  const events: LedgerEvent[] = [
    { seq: 1, ts, event: "ledger_schema", version: 2 } as unknown as LedgerEvent,
    { seq: 2, ts, event: "contract_set", task: "T-01", workspace: "/repo", gate: "npm test", artifact: "README.md" } as LedgerEvent,
    { seq: 3, ts, event: "gate_queued", task: "T-01", attempt: 1 } as LedgerEvent,
    { seq: 4, ts, event: "claim_reported", task: "T-01", attempt: 1, sha: "1234567abcdef" } as LedgerEvent,
    { seq: 5, ts, event: "gate_started", task: "T-01", attempt: 1 } as LedgerEvent,
    { seq: 6, ts, event: "gate_finished", task: "T-01", attempt: 1, verdict: "green", note: "ok" } as LedgerEvent,
    { seq: 7, ts, event: "report_written", task: "T-01", attempt: 1, path: "/tmp/report-T-01-1.md" } as LedgerEvent,
    { seq: 8, ts, event: "meter_written", task: "T-01", provider: "codex", usage: { totalCostUsd: 1.25 } } as unknown as LedgerEvent,
    { seq: 9, ts, event: "permit_allowed", task: "T-01", name: "git" } as unknown as LedgerEvent,
    { seq: 10, ts, event: "attempt_accepted", task: "T-01", attempt: 1, accepted_by: "lead" } as LedgerEvent,
    { seq: 11, ts, event: "task_closed", task: "T-02", reason: "superseded by wave 2", closed_by: "lead" } as LedgerEvent,
    { seq: 12, ts, event: "peer_asked", task: "T-03", kind: "clarify", layer: "API", summary: "Need endpoint shape" } as LedgerEvent,
    { seq: 13, ts, event: "needs_human", task: "T-03", reason: "attempt-ceiling", evidence: { attempt: 3, gate: 6 } } as LedgerEvent,
    { seq: 14, ts, event: "release_published", tag: "v0.62.1", branch: "main", commit: "abcdef1" } as unknown as LedgerEvent,
  ];

  const digest = renderLedgerDigest(events);
  const lines = digest.split("\n");
  assert.ok(lines[0]!.startsWith("14 ledger line(s) under <projectStateDir>/ledger.jsonl:"));
  assert.match(lines[0]!, /meter_written×1/);
  assert.match(lines[0]!, /gate_queued×1/);
  assert.match(lines[0]!, /gate_started×1/);
  assert.match(lines[0]!, /report_written×1/);
  assert.match(lines[0]!, /claim_reported×1/);

  const tail = lines.slice(1);
  assert.ok(tail.some((l) => l === "seq 10 [T-01] — ACCEPTED #1 by lead"), `got tail:\n${tail.join("\n")}`);
  assert.ok(tail.some((l) => l.startsWith("seq 2 [T-01] — contract gate=")));
  assert.ok(tail.some((l) => l.startsWith("seq 6 [T-01] — gate #1 green")));
  assert.ok(tail.some((l) => l.startsWith("seq 11 [T-02] — CLOSED by lead")));
  assert.ok(tail.some((l) => l.startsWith("seq 12 [T-03] — peer asked (clarify/API)")));
  assert.ok(tail.some((l) => l.startsWith("seq 13 [T-03] — needs human")));
  assert.ok(tail.some((l) => l.startsWith("seq 14 — release v0.62.1 (main)")));

  for (const excluded of LEDGER_DIGEST_EXCLUDED_EVENTS) {
    assert.equal(tail.some((l) => l.includes("meter codex") || l.includes("queued") || l.includes("started") || l.includes("report #1") || l.includes("claim #1") || l.includes("choke allowed") || l.includes("ledger schema")), false, `excluded event ${excluded} leaked into tail`);
  }

  // Multiline huge gate + many events stay strictly within line & byte caps
  const longGate = `set -euo pipefail\npython3 - <<'PY'\n${"x = 'abcdefghij'\n".repeat(250)}PY`;
  const bigEvents: LedgerEvent[] = [];
  for (let i = 1; i <= 30; i += 1) {
    bigEvents.push({
      seq: i,
      ts,
      event: "contract_set",
      task: `T-${String(i).padStart(2, "0")}`,
      workspace: "/repo",
      gate: longGate,
      artifact: "README.md",
    } as LedgerEvent);
  }
  const bigDigest = renderLedgerDigest(bigEvents);
  assert.ok(Buffer.byteLength(bigDigest, "utf8") <= LEDGER_DIGEST_MAX_BYTES, `digest bytes=${Buffer.byteLength(bigDigest, "utf8")}`);
  const bigTail = bigDigest.split("\n").slice(1);
  assert.ok(bigTail.length <= LEDGER_DIGEST_LINES);
  for (const line of bigTail) {
    assert.equal(line.includes("\n"), false);
    assert.ok(line.length <= LEDGER_DIGEST_LINE_MAX_CHARS, `line too long: ${line.length}`);
  }
  assert.ok(bigTail.at(-1)!.startsWith("seq 30 [T-30] — contract gate="));

  // Fallback when all events are excluded
  const onlyExcluded: LedgerEvent[] = [
    { seq: 1, ts, event: "ledger_schema", version: 2 } as unknown as LedgerEvent,
    { seq: 2, ts, event: "meter_written", task: "T-01", provider: "codex", usage: {} } as unknown as LedgerEvent,
  ];
  const fallback = renderLedgerDigest(onlyExcluded);
  assert.match(fallback, /seq 2 \[T-01\] — meter codex/);
});

test("checkLeadQuietYieldHint and spool append yield note only for Lead at rotation_pending with no in-flight Peer", async (t) => {
  const dir = makeTempDir("lead-quiet-yield-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const { repo, baseSha } = initRepo(dir);
  const resolved = resolveProject(repo);
  assert.ok(resolved.ok);
  const slug = resolved.slug;
  writeProjectRegistration(stateDir, slug, { root: repo, lead: "lead-1" });

  const factory = createFactory({ stateDir });
  const leadAgent: FakeAgent = {
    id: "lead-1",
    status: "running",
    labels: { seat: "lead", project: slug },
    cwd: repo,
    lastUsage: { contextWindowUsedTokens: LEAD_ROTATE_TOKENS - 5_000 },
  };
  const agents: FakeAgent[] = [leadAgent];
  const daemon = makeFakeDaemon(agents);
  const runtime = createLeadMailRuntime({
    stateDir,
    factory,
    daemon: () => daemon,
    ensureLead: async () => ({ ok: true, agentId: "lead-2", created: true, projectRoot: repo, slug }),
    retireLead: async () => ({ ok: true, agentId: "lead-1" }),
  });
  t.after(() => runtime.stop());

  const spoolDeps = {
    daemon: () => daemon,
    checkLeadQuietYieldHint: (s: string) => runtime.checkLeadQuietYieldHint(s),
  };

  // 1. Below 120k -> no hint, rotation stays normal
  assert.equal(await runtime.checkLeadQuietYieldHint(slug), null);
  assert.equal(readProjectRegistration(stateDir, slug)?.rotationState, undefined);
  const validBrief = [
    "1. Bounded Outcome: Add artifact.",
    "2. Contract Boundary & Regression Invariants: Keep README untouched.",
    "3. Excluded / Deferred: None.",
    "4. Verification: true.",
  ].join("\n");
  const c1 = await handleSpoolRequest(factory, {
    id: "req-c1",
    kind: "contract",
    task: "T-01",
    workspace: repo,
    gate: "true",
    artifact: "README.md",
    description: validBrief,
    base: baseSha,
    seat: "lead",
    submitter: "lead",
  }, spoolDeps);
  assert.equal(c1.ok, true, c1.ok ? "" : `${c1.code}: ${c1.message}`);
  assert.equal(c1.summary.includes("End this turn now without spawning"), false);

  // 2. Cross 120k with no Peer in flight -> persists rotation_pending and appends yield hint on contract/close/accept
  leadAgent.lastUsage = { contextWindowUsedTokens: LEAD_ROTATE_TOKENS + 1_000 };
  const hint = await runtime.checkLeadQuietYieldHint(slug);
  assert.ok(hint !== null);
  assert.match(hint, /120,000-token handoff mark/);
  assert.equal(readProjectRegistration(stateDir, slug)?.rotationState, "rotation_pending");

  const c2 = await handleSpoolRequest(factory, {
    id: "req-c2",
    kind: "contract",
    task: "T-02",
    workspace: repo,
    gate: "true",
    artifact: "README.md",
    description: validBrief,
    base: baseSha,
    seat: "lead",
    submitter: "lead",
  }, spoolDeps);
  assert.equal(c2.ok, true, c2.ok ? "" : `${c2.code}: ${c2.message}`);
  assert.match(c2.summary, /End this turn now without spawning the next Peer/);

  // Non-lead caller never gets the yield hint even while rotation_pending
  const cOwner = await handleSpoolRequest(factory, {
    id: "req-c-owner",
    kind: "contract",
    task: "T-03",
    workspace: repo,
    gate: "true",
    artifact: "README.md",
    base: baseSha,
    submitter: "owner",
  }, spoolDeps);
  assert.equal(cOwner.ok, true, cOwner.ok ? "" : `${cOwner.code}: ${cOwner.message}`);
  assert.equal(cOwner.summary.includes("End this turn now without spawning"), false);

  // Lead close gets the yield hint
  const cl = await handleSpoolRequest(factory, {
    id: "req-close",
    kind: "close",
    task: "T-02",
    reason: "cleanup",
    by: "lead",
    seat: "lead",
    submitter: "lead",
  }, spoolDeps);
  assert.equal(cl.ok, true, cl.ok ? "" : `${cl.code}: ${cl.message}`);
  assert.match(cl.summary, /End this turn now without spawning the next Peer/);

  // Lead accept gets the yield hint
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const wt = factory.worktreeFor("T-01") ?? repo;
  writeFileSync(join(wt, "artifact.txt"), "done\n");
  execFileSync("git", ["add", "artifact.txt"], { cwd: wt });
  execFileSync("git", ["commit", "-m", "done"], { cwd: wt });
  const claimSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt, encoding: "utf8" }).trim();
  assert.notEqual(claimSha, sha);
  await factory.claim({
    task: "T-01",
    sha: claimSha,
    handoff: {
      outcome: "complete",
      scope: "artifact.txt",
      verification: "true",
      unknowns: "none",
    },
  });
  const ac = await handleSpoolRequest(factory, {
    id: "req-accept",
    kind: "accept",
    task: "T-01",
    attempt: 1,
    by: "lead",
    seat: "lead",
    submitter: "lead",
  }, spoolDeps);
  assert.equal(ac.ok, true, ac.ok ? "" : `${ac.code}: ${ac.message}`);
  assert.match(ac.summary, /End this turn now without spawning the next Peer/);

  // 3. While a Peer IS in flight -> checkLeadQuietYieldHint returns null (keeps rotation_pending)
  factory.ledger.append({ event: "spawn_dispatched", task: "T-03", provider: "pi/zai/glm-5.3", arity: 1 });
  agents.push({
    id: "peer-1",
    status: "running",
    labels: { seat: "agent", project: slug, task: "T-03" },
    cwd: factory.worktreeFor("T-03") ?? repo,
    lastUsage: null,
  });
  assert.equal(await runtime.checkLeadQuietYieldHint(slug), null);
  assert.equal(readProjectRegistration(stateDir, slug)?.rotationState, "rotation_pending");
});
