import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Ledger } from "../src/ledger.ts";
import type { PendingEvent } from "../src/events.ts";
import { planLegacyIdentity } from "../src/history-identity.ts";
import { planHistoryImport } from "../src/history-import.ts";
import { upgradeFactory } from "../src/history-upgrade.ts";
import { migrateLegacyRootState } from "../src/ledger-migration.ts";
import { createFactory } from "../src/factory.ts";
import { parseLedgerJsonl } from "../src/ledger-validation.ts";
import { foldTasks, renderLedgerLine } from "../plugin/server/view.ts";
import { readDriverLedger } from "../plugin/bin/driver.mjs";
import { disposeDir, factoryErrorCode, makeTempDir, repoRoot } from "./helpers.ts";

const ts = "2026-10-23T00:00:00.000Z";
const contract = { seq: 1, ts, event: "contract_set", task: "T1" };

function mcpStatus(stateDir: string, bridge = join(repoRoot, "plugin/bin/bridge.mjs")): Record<string, any> {
  const result = spawnSync(process.execPath, [bridge, "--state-dir", stateDir, "--role", "supervisor", "--workspace", stateDir], {
    encoding: "utf8", timeout: 10_000,
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "supervisor_read_ledger", arguments: {} } })}\n`,
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}

test("CLI status refuses duplicate Ledger sequences without mutating the live file", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "plugin-state/paseo-factory");
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, "ledger.jsonl");
  const bytes = `${JSON.stringify(contract)}\n${JSON.stringify({ ...contract, task: "T2" })}\n`;
  writeFileSync(path, bytes);

  const result = spawnSync(process.execPath, [join(repoRoot, "plugin/bin/factory.mjs"), "status", "--home", dir], { encoding: "utf8" });

  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stderr, /line 2.*valid ledger event/);
  assert.equal(readFileSync(path, "utf8"), bytes);
});

test("CLI, copied-alone MCP bridge, driver and startup agree on the Ledger integrity corpus", async (t) => {
  const good = `${JSON.stringify(contract)}\n`;
  const event = (extra: Record<string, unknown>) => `${JSON.stringify({ ...contract, ...extra })}\n`;
  const cases: Array<{ name: string; raw: string; corrupt?: RegExp; tail?: string }> = [
    { name: "valid legacy record", raw: good },
    { name: "explicit supported version", raw: event({ schema_version: 1 }) },
    { name: "Scrum-era contract_set execution binding is ignored (ADR 0056)", raw: event({ execution: { mode: "scrum", runId: "run-1", role: "dev", policyRevision: "0038-r1", configRevision: 1, artifactRefs: [] } }) },
    { name: "Scrum-era execution binding of a shape no code validates any more is still ignored", raw: event({ execution: { mode: "scrum", runId: "../escape", role: "wizard", artifactRefs: "x" } }) },
    { name: "sequence gaps remain valid", raw: good + event({ seq: 8, task: "T2" }) },
    { name: "blank complete line", raw: good + "\n", corrupt: /blank line at line 2/ },
    { name: "whitespace complete line", raw: good + "  \n", corrupt: /line 2 is not valid JSON/ },
    { name: "malformed complete JSON", raw: good + "broken\n", corrupt: /line 2 is not valid JSON/ },
    { name: "non-record JSON", raw: "null\n", corrupt: /line 1 is not a valid ledger event/ },
    { name: "duplicate sequence", raw: good + event({ task: "T2" }), corrupt: /line 2 is not a valid ledger event/ },
    { name: "decreasing sequence", raw: event({ seq: 3 }) + event({ seq: 2 }), corrupt: /line 2 is not a valid ledger event/ },
    { name: "missing sequence", raw: event({ seq: undefined }), corrupt: /line 1 is not a valid ledger event/ },
    { name: "zero sequence", raw: event({ seq: 0 }), corrupt: /line 1 is not a valid ledger event/ },
    { name: "fractional sequence", raw: event({ seq: 1.5 }), corrupt: /line 1 is not a valid ledger event/ },
    { name: "unsafe sequence", raw: event({ seq: Number.MAX_SAFE_INTEGER + 1 }), corrupt: /line 1 is not a valid ledger event/ },
    { name: "unsupported version", raw: event({ schema_version: 999 }), corrupt: /line 1 is not a valid ledger event/ },
    { name: "unknown event", raw: event({ event: "teleported" }), corrupt: /line 1 is not a valid ledger event/ },
    { name: "missing timestamp", raw: event({ ts: undefined }), corrupt: /line 1 is not a valid ledger event/ },
    { name: "invalid legacy shape", raw: event({ event: "spawn_dispatched", arity: 0 }), corrupt: /line 1 is not a valid ledger event/ },
    { name: "unterminated broken tail", raw: good + '{"seq":2', tail: '{"seq":2' },
    { name: "unterminated green record", raw: good + JSON.stringify({ seq: 2, ts, event: "gate_finished", task: "T1", attempt: 1, verdict: "green" }), tail: JSON.stringify({ seq: 2, ts, event: "gate_finished", task: "T1", attempt: 1, verdict: "green" }) },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, (t) => {
      const dir = makeTempDir();
      disposeDir(t, dir);
      const stateDir = join(dir, "plugin-state/paseo-factory");
      mkdirSync(stateDir, { recursive: true });
      const path = join(stateDir, "ledger.jsonl");
      writeFileSync(path, fixture.raw);
      const bridge = join(dir, "bridge.mjs");
      copyFileSync(join(repoRoot, "plugin/bin/bridge.mjs"), bridge);
      const cli = spawnSync(process.execPath, [join(repoRoot, "plugin/bin/factory.mjs"), "status", "--home", dir], { encoding: "utf8" });
      const mcp = mcpStatus(stateDir, bridge);

      if (fixture.corrupt) {
        assert.equal(cli.status, 2, cli.stdout);
        assert.match(cli.stderr, fixture.corrupt);
        assert.match(mcp.error?.message ?? "", fixture.corrupt);
        assert.throws(() => readDriverLedger(stateDir), fixture.corrupt);
      } else {
        assert.equal(cli.status, 0, cli.stderr);
        assert.equal(mcp.error, undefined);
        assert.match(mcp.result.content[0].text, /T1 attempts=0 verdict=-/);
        assert.doesNotThrow(() => readDriverLedger(stateDir));
      }
      assert.equal(readFileSync(path, "utf8"), fixture.raw, "read-only entrances preserve live bytes");
      assert.equal(existsSync(`${path}.quarantine`), false, "read-only entrances never quarantine a tail");
      if (fixture.corrupt) assert.throws(() => Ledger.open(path), factoryErrorCode("corrupted-ledger"));
      else {
        const opened = Ledger.open(path);
        assert.equal(opened.events.length, fixture.name === "sequence gaps remain valid" ? 2 : 1);
        if (fixture.tail !== undefined) {
          assert.equal(readFileSync(path, "utf8"), good);
          assert.equal(readFileSync(`${path}.quarantine`, "utf8"), `${fixture.tail}\n`);
        }
      }
    });
  }
});

test("all read entrances surface a non-ENOENT filesystem failure", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "plugin-state/paseo-factory");
  mkdirSync(join(stateDir, "ledger.jsonl"), { recursive: true });
  const cli = spawnSync(process.execPath, [join(repoRoot, "plugin/bin/factory.mjs"), "status", "--home", dir], { encoding: "utf8" });
  assert.equal(cli.status, 2, cli.stdout);
  assert.match(cli.stderr, /cannot read|EISDIR/);
  assert.match(mcpStatus(stateDir).error?.message ?? "", /cannot read|EISDIR/);
  assert.throws(() => readDriverLedger(stateDir), /EISDIR/);
  assert.throws(() => Ledger.open(join(stateDir, "ledger.jsonl")), /EISDIR/);
});

test("missing and empty Ledgers remain successful empty reads across entrances", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "plugin-state/paseo-factory");
  mkdirSync(stateDir, { recursive: true });
  for (const empty of [false, true]) {
    const path = join(stateDir, "ledger.jsonl");
    if (empty) writeFileSync(path, "");
    const cli = spawnSync(process.execPath, [join(repoRoot, "plugin/bin/factory.mjs"), "status", "--home", dir], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /no tasks yet/);
    const mcp = mcpStatus(stateDir);
    assert.equal(mcp.error, undefined);
    assert.match(mcp.result.content[0].text, /no tasks yet/);
    assert.deepEqual(readDriverLedger(stateDir), []);
    assert.equal(existsSync(path), empty);
  }
});

test("Vault plans legacy refusal without filesystem writes and retains the original source", () => {
  const moduleUrl = pathToFileURL(join(repoRoot, "src/vault.ts")).href;
  const raw = `${JSON.stringify({ ...contract, workspace: "/fixture/project", gate: "true", artifact: "out" })}\n`;
  const script = `import { reconcileVaultLedgers } from ${JSON.stringify(moduleUrl)}; try { reconcileVaultLedgers("", [{ nodeId: "remote", lines: ${JSON.stringify(raw)} }]); throw new Error("legacy history unexpectedly activated"); } catch(error) { if (!error.plan) throw error; console.log(JSON.stringify({code:error.code,status:error.plan.status,lines:error.plan.lines,source:error.plan.sources[0].lines,reasons:error.plan.conflicts.map(conflict=>conflict.reason)})); }`;
  const result = spawnSync(process.execPath, ["--permission", `--allow-fs-read=${repoRoot}`, "--input-type=module", "-e", script], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  const refusal = JSON.parse(result.stdout);
  assert.equal(refusal.code, "history-import-conflict");
  assert.equal(refusal.status, "conflicted");
  assert.equal(refusal.lines, "");
  assert.equal(refusal.source, raw);
  assert.match(refusal.reasons.join("\n"), /explicit legacy migration/);
});

test("pure record validation recognizes legacy and supported versions without filesystem writes", () => {
  const moduleUrl = pathToFileURL(join(repoRoot, "src/ledger-validation.ts")).href;
  const values = [contract, { ...contract, schema_version: 1 }, { ...contract, schema_version: 999 }, { ...contract, seq: 0 }];
  const script = `import { isValidLedgerEvent } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(${JSON.stringify(values)}.map(value => isValidLedgerEvent(value))));`;
  const result = spawnSync(process.execPath, ["--permission", `--allow-fs-read=${repoRoot}`, "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [true, true, false, false]);
});

test("MCP status excludes a complete-looking unterminated green event and leaves it untouched", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const path = join(dir, "ledger.jsonl");
  const bytes = `${JSON.stringify(contract)}\n${JSON.stringify({ seq: 2, ts, event: "gate_finished", task: "T1", attempt: 1, verdict: "green", exit: 0, note: "" })}`;
  writeFileSync(path, bytes);

  const response = mcpStatus(dir);

  assert.equal(response.error, undefined);
  assert.match(response.result.content[0].text, /verdict=-/);
  assert.doesNotMatch(response.result.content[0].text, /verdict=green/);
  assert.equal(readFileSync(path, "utf8"), bytes);
});


test("v2 green Gate missing its exit is corrupt at CLI, copied MCP, driver and Ledger entrances", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "plugin-state/paseo-factory");
  mkdirSync(stateDir, { recursive: true });
  const rows = [
    { seq: 1, ts, event: "contract_set", task: "T", workspace: dir, gate: "true", artifact: "out" },
    { seq: 2, ts, event: "claim_reported", task: "T", attempt: 1, sha: "abc" },
    { seq: 3, ts, event: "gate_started", task: "T", attempt: 1, cmd: "true" },
    { seq: 4, ts, event: "gate_finished", task: "T", attempt: 1, exit: 0, verdict: "green", note: "passed", sha: "abc", outputPath: "gate.log" },
  ];
  const plan = planLegacyIdentity(rows.map(row => JSON.stringify(row) + "\n").join(""), { writerId: "local" });
  assert.equal(plan.ok, true);
  const gate = plan.events.find(event => event.event === "gate_finished")! as unknown as Record<string, unknown>;
  delete gate.exit;
  const raw = plan.events.map(row => JSON.stringify(row) + "\n").join("");
  const path = join(stateDir, "ledger.jsonl");
  writeFileSync(path, raw);
  const bridge = join(dir, "bridge.mjs");
  copyFileSync(join(repoRoot, "plugin/bin/bridge.mjs"), bridge);
  copyFileSync(join(repoRoot, "plugin/bin/ledger-project.mjs"), join(dir, "ledger-project.mjs"));
  copyFileSync(join(repoRoot, "plugin/bin/project.mjs"), join(dir, "project.mjs"));
  copyFileSync(join(repoRoot, "plugin/bin/worktree-policy.mjs"), join(dir, "worktree-policy.mjs"));
  const cli = spawnSync(process.execPath, [join(repoRoot, "plugin/bin/factory.mjs"), "status", "--home", dir], { encoding: "utf8" });
  assert.equal(cli.status, 2, cli.stdout);
  assert.match(cli.stderr, /line 4.*valid ledger event/);
  assert.match(mcpStatus(stateDir, bridge).error?.message ?? "", /line 4.*valid ledger event/);
  assert.throws(() => readDriverLedger(stateDir), /line 4.*valid ledger event/);
  assert.throws(() => Ledger.open(path), factoryErrorCode("corrupted-ledger"));
  assert.equal(readFileSync(path, "utf8"), raw);
});

test("identified readers enforce each event's typed payload while legacy records retain their historical read contract", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const path = join(dir, "ledger.jsonl");
  const base = { seq: 1, ts, event: "contract_set", task: "T", workspace: dir, gate: "true", artifact: "out" };
  const cases: Array<{ row: Record<string, unknown>; required: string[]; invalid?: Record<string, unknown>[] }> = [
    { row: { ...base, scope: ["src"], freshEyes: true, watch: true, skills: ["tdd"], timeoutSeconds: 900 }, required: ["workspace", "gate", "artifact"], invalid: [{ scope: "src" }, { freshEyes: "true" }, { watch: 1 }, { skills: [5] }, { base: 5 }, { description: null }, { by: [] }, { attempt: 1 }, { timeoutSeconds: 59 }, { timeoutSeconds: 3601 }, { timeoutSeconds: 60.5 }, { timeoutSeconds: "900" }, { timeoutSeconds: null }, { timeoutSeconds: 0 }, { timeoutSeconds: -60 }, { timeoutSeconds: true }] },
    { row: { event: "gate_queued", attempt: 1, sha: "abc", id: "gq-1" }, required: ["sha"], invalid: [{ id: "" }, { id: 5 }, { agent: 5 }, { sha: 5 }, { attempt: 0 }, { attempt: Number.MAX_SAFE_INTEGER + 1 }, { mechanical: "reset" }, { mechanical: "lead_verify", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }] },
    { row: { event: "claim_reported", attempt: 1, sha: "abc" }, required: ["sha"], invalid: [{ agent: 5 }, { attempt: Number.MAX_SAFE_INTEGER + 1 }] },
    { row: { event: "claim_reported", attempt: 1, sha: "abc", mechanical: "lead_verify" }, required: ["sha"], invalid: [{ mechanical: "reset" }, { mechanical: "lead_verify", handoff: { outcome: "complete", scope: "s", verification: "v", unknowns: "n" } }] },
    { row: { event: "gate_started", attempt: 1, cmd: "true" }, required: ["cmd"] },
    { row: { event: "gate_finished", attempt: 1, exit: 0, verdict: "green", note: "passed", sha: "abc" }, required: ["exit", "verdict", "note"], invalid: [{ exit: "0" }, { exit: 0.5 }, { verdict: "yellow" }, { sha: 4 }, { outputPath: null }] },
    { row: { event: "fresh_eyes_written", attempt: 1, model: "eye", outcome: "clear", finding: "clear", durationMs: 1 }, required: ["model", "outcome", "finding", "durationMs"], invalid: [{ outcome: "green" }, { outcome: ["clear"] }, { durationMs: -1 }] },
    { row: { event: "watch_written", attempt: 1, model: "watch", outcome: "written", durationMs: 1, answers: { safe: 0.5 }, usage: { input_tokens: 1, cost: 0 } }, required: ["model", "outcome", "durationMs"], invalid: [{ answers: [] }, { answers: { safe: 2 } }, { usage: { input_tokens: "1", cost: 0 } }, { error: 5 }, { outcome: "clear" }] },
    { row: { event: "report_written", attempt: 1, path: "report.md" }, required: ["path"] },
    { row: { event: "attempt_accepted", attempt: 1, accepted_by: "owner", landing: "landed", watchAck: "verified test diff manually" }, required: [], invalid: [{ accepted_by: 5 }, { landing: "maybe" }, { landingNote: 1 }, { watchAck: "" }, { watchAck: "short" }, { watchAck: "   123456789   " }, { watchAck: 123 }] },
    { row: { event: "permit_allowed", agent: "peer", name: "Write", kind: "tool" }, required: ["name", "kind"], invalid: [{ command: 2 }] },
    { row: { event: "permit_denied", agent: "peer", name: "Write", kind: "tool", rule: "scope", reason: "outside scope" }, required: ["name", "kind", "reason"] },
    { row: { event: "git_blocked", agent: "peer", command: "git push", rule: "push", reason: "forbidden", cwd: dir, blockId: "block" }, required: ["reason"] },
    { row: { event: "spawn_dispatched", provider: "model", arity: 1, worktree: dir }, required: [], invalid: [{ worktree: 2 }] },
    { row: { event: "retro_written", model: "retro", outcome: "written", durationMs: 1, proposalsPath: "retro.md", proposalCount: 0 }, required: ["proposalsPath", "proposalCount"], invalid: [{ proposalCount: -1 }, { error: 5 }] },
    { row: { event: "release_published", version: "0.14.0", tag: "v0.14.0", commit: "abc1234", branch: "main", url: "https://github.com/org/repo/releases/tag/v0.14.0", mode: "on-request", skipped: ["tag"] }, required: ["version", "tag", "commit", "branch", "mode", "skipped"], invalid: [{ version: "" }, { mode: "manual" }, { skipped: "tag" }, { url: 5 }, { task: "T" }, { attempt: 1 }] },
    { row: { event: "release_failed", version: "0.14.0", step: "github-release", code: "gh-unauthenticated", detail: "not logged in" }, required: ["version", "step", "code", "detail"], invalid: [{ version: "" }, { step: "" }, { code: "" }, { detail: 5 }, { task: "T" }, { attempt: 1 }] },
    { row: { event: "store_release_started", runId: "run-001", action: "stage", platforms: ["android", "ios"], mode: "auto-staging" }, required: ["runId", "action", "platforms", "mode"], invalid: [{ runId: "" }, { action: "deploy" }, { platforms: "android" }, { platforms: [""] }, { mode: "manual" }, { syncedBranch: "" }, { syncedBranch: "   " }, { syncedBranch: 5 }, { syncedBranch: null }, { syncedCommit: "" }, { syncedCommit: "   " }, { syncedCommit: 5 }, { syncedCommit: null }, { task: "T" }, { attempt: 1 }] },
    { row: { event: "store_release_started", runId: "run-002", action: "stage", platforms: ["ios"], mode: "on-request", syncedBranch: "master", syncedCommit: "abc1234" }, required: ["runId", "action", "platforms", "mode"], invalid: [{ syncedBranch: "" }, { syncedCommit: "   " }, { syncedCommit: 5 }, { task: "T" }, { attempt: 1 }] },
    { row: { event: "store_release_paused", runId: "run-001", holeKind: "final-release-approval", phase: "submit-production" }, required: ["runId", "holeKind", "phase"], invalid: [{ runId: "" }, { holeKind: "" }, { phase: "" }, { holeKind: 5 }, { hasConsoleGuide: "yes" }, { guidePath: "" }, { guidePath: "   " }, { guidePath: 5 }, { guidePath: null }, { task: "T" }, { attempt: 1 }] },
    { row: { event: "store_release_paused", runId: "run-002", holeKind: "day0-store-init", phase: "phase-2-day0-and-signing", hasConsoleGuide: true, guidePath: ".store-release/day0-kit/CONSOLE_GUIDE.md" }, required: ["runId", "holeKind", "phase"], invalid: [{ hasConsoleGuide: "true" }, { hasConsoleGuide: null }, { guidePath: "" }, { guidePath: "   " }, { guidePath: 5 }, { guidePath: null }, { task: "T" }, { attempt: 1 }] },
    { row: { event: "store_release_completed", runId: "run-001", action: "stage", platforms: ["android", "ios"], summary: "uploaded to internal and TestFlight" }, required: ["runId", "action", "platforms", "summary"], invalid: [{ runId: "" }, { action: "deploy" }, { platforms: "ios" }, { platforms: [""] }, { summary: 5 }, { task: "T" }, { attempt: 1 }] },
    { row: { event: "store_release_failed", runId: "run-001", action: "stage", failureClass: "app-repo", code: "gradle-build-failed", detail: "signing config missing" }, required: ["runId", "action", "failureClass", "code", "detail"], invalid: [{ runId: "" }, { action: "deploy" }, { failureClass: "infra" }, { code: "" }, { detail: 5 }, { upstreamIssuePath: 5 }, { upstreamIssuePath: null }, { task: "T" }, { attempt: 1 }] },
    { row: { event: "store_release_failed", runId: "run-002", action: "submit", failureClass: "tool-bug", code: "asc-schema-changed", detail: "unexpected 422 response", upstreamIssuePath: "release-lab/upstream-issues/01-asc-schema.md" }, required: ["runId", "action", "failureClass", "code", "detail"], invalid: [{ upstreamIssuePath: 5 }, { upstreamIssuePath: null }, { task: "T" }, { attempt: 1 }] },
  ];
  for (const fixture of cases) {
    const taskless = fixture.row.event === "retro_written" || fixture.row.event === "release_published" || fixture.row.event === "release_failed" || fixture.row.event === "store_release_started" || fixture.row.event === "store_release_paused" || fixture.row.event === "store_release_completed" || fixture.row.event === "store_release_failed";
    const source = fixture.row.event === "contract_set" ? [{ ...fixture.row, seq: 1, ts }] : [base, { ...fixture.row, seq: 2, ts, ...(taskless ? {} : { task: "T" }) }];
    const plan = planLegacyIdentity(source.map(row => JSON.stringify(row) + "\n").join(""), { writerId: "local" });
    assert.equal(plan.ok, true, String(fixture.row.event));
    const valid = plan.events.map(row => JSON.stringify(row) + "\n").join("");
    writeFileSync(path, valid);
    assert.doesNotThrow(() => Ledger.open(path));
    for (const change of [...fixture.required.map(key => ({ [key]: undefined })), ...(fixture.invalid ?? [])]) {
      const mutated = structuredClone(plan.events);
      Object.assign(mutated.find(event => event.event === fixture.row.event)!, change);
      writeFileSync(path, mutated.map(row => JSON.stringify(row) + "\n").join(""));
      assert.throws(() => Ledger.open(path), factoryErrorCode("corrupted-ledger"), `${fixture.row.event}: ${Object.keys(change)}`);
    }
  }
  // A historical Claim's payload was not checked by the original reader.
  writeFileSync(path, JSON.stringify(base) + "\n" + JSON.stringify({ seq: 2, ts, event: "claim_reported", task: "T", attempt: 1 }) + "\n");
  assert.equal(Ledger.open(path).events.length, 2);
});

test("CLI and copied-alone MCP status share current-epoch review and acceptance eligibility without global Task rows", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "plugin-state/paseo-factory");
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, "ledger.jsonl");
  const bridge = join(dir, "bridge.mjs");
  copyFileSync(join(repoRoot, "plugin/bin/bridge.mjs"), bridge);
  const contract = { event: "contract_set", task: "T", workspace: dir, gate: "true", artifact: "out", freshEyes: true };
  const attempt = [
    { event: "claim_reported", task: "T", attempt: 1, sha: "abc" },
    { event: "gate_started", task: "T", attempt: 1, cmd: "true" },
    { event: "gate_finished", task: "T", attempt: 1, exit: 0, verdict: "green", note: "passed", sha: "abc" },
  ];
  for (const outcome of [undefined, "failed", "concern", "clear"] as const) {
    const old = [contract, ...attempt, { event: "fresh_eyes_written", task: "T", attempt: 1, model: "eye", outcome: "clear", finding: "clear", durationMs: 1 }];
    const rows = [...old, contract, ...attempt, ...(outcome === undefined ? [] : [
      { event: "fresh_eyes_written", task: "T", attempt: 1, model: "eye", outcome, finding: "review", durationMs: 1 },
      { event: "report_written", task: "T", attempt: 1, path: "report.md" },
    ]), { event: "git_blocked", command: "git push", rule: "push", reason: "no", cwd: dir, blockId: "global-block" }];
    const plan = planLegacyIdentity(rows.map((row, index) => JSON.stringify({ ...row, seq: index + 1, ts }) + "\n").join(""), { writerId: "local" });
    assert.equal(plan.ok, true);
    writeFileSync(path, plan.events.map(row => JSON.stringify(row) + "\n").join(""));
    const cli = spawnSync(process.execPath, [join(repoRoot, "plugin/bin/factory.mjs"), "status", "--home", dir], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr);
    const text = mcpStatus(stateDir, bridge).result.content[0].text;
    const [taskSection, healthSection] = text.split("\n\nLoop Health:\n");
    assert.equal(cli.stdout.trim(), taskSection);
    assert.ok(healthSection !== undefined, "supervisor_read_ledger appends the Loop Health block");
    assert.equal(taskSection.split("\n").length, 1, "schema and unbound global facts cannot create Task rows");
    assert.match(taskSection, new RegExp(`review=${outcome ?? "pending"}(?: |$)`));
    assert.match(taskSection, /owner-eligible=1(?: |$)/);
    assert.match(taskSection, /lead-eligible=1(?: |$)/);
  }
});

test("v2 status refuses contradictory green Gates while valid red and historical reads remain available", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "plugin-state/paseo-factory");
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, "ledger.jsonl");
  const bridge = join(dir, "bridge.mjs");
  copyFileSync(join(repoRoot, "plugin/bin/bridge.mjs"), bridge);
  const rows = [
    { seq: 1, ts, event: "contract_set", task: "T", workspace: dir, gate: "true", artifact: "out" },
    { seq: 2, ts, event: "claim_reported", task: "T", attempt: 1, sha: "abc" },
    { seq: 3, ts, event: "gate_started", task: "T", attempt: 1, cmd: "true" },
    { seq: 4, ts, event: "gate_finished", task: "T", attempt: 1, exit: 0, verdict: "green", note: "passed", sha: "abc", outputPath: "gate.log" },
  ];
  const identified = planLegacyIdentity(rows.map(row => JSON.stringify(row) + "\n").join(""), { writerId: "local" });
  assert.equal(identified.ok, true);
  for (const change of [{ exit: 7 }, { exit: null }, { sha: undefined }, { sha: "" }, { sha: "  " }]) {
    await t.test(JSON.stringify(change), () => {
      const events = structuredClone(identified.events);
      Object.assign(events.find(event => event.event === "gate_finished")!, change);
      const raw = events.map(event => JSON.stringify(event) + "\n").join("");
      writeFileSync(path, raw);
      const cli = spawnSync(process.execPath, [join(repoRoot, "plugin/bin/factory.mjs"), "status", "--home", dir], { encoding: "utf8" });
      assert.equal(cli.status, 2, cli.stdout);
      assert.equal(cli.stdout, "");
      assert.match(mcpStatus(stateDir, bridge).error?.message ?? "", /line 4.*valid ledger event/);
      assert.throws(() => readDriverLedger(stateDir), /line 4.*valid ledger event/);
      assert.throws(() => Ledger.open(path), factoryErrorCode("corrupted-ledger"));
      assert.equal(readFileSync(path, "utf8"), raw);
    });
  }
  for (const exit of [null, 1]) {
    const events = structuredClone(identified.events);
    Object.assign(events.find(event => event.event === "gate_finished")!, { verdict: "red", exit, sha: undefined });
    writeFileSync(path, events.map(event => JSON.stringify(event) + "\n").join(""));
    const cli = spawnSync(process.execPath, [join(repoRoot, "plugin/bin/factory.mjs"), "status", "--home", dir], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /verdict=red.*owner-eligible=- lead-eligible=-/);
    assert.match(mcpStatus(stateDir, bridge).result.content[0].text, /verdict=red/);
    assert.equal(Ledger.open(path).events.length, 5);
  }
  // Read-only legacy compatibility does not invent a repaired v2 fact.
  rows[3]!.exit = 7;
  writeFileSync(path, rows.map(event => JSON.stringify(event) + "\n").join(""));
  assert.equal(Ledger.open(path).events.length, 4);
});

test("store_release_* task-less events work across Ledger append, identity, migration, history import/upgrade, and projection", async (t) => {
  const storeRows: PendingEvent[] = [
    { event: "store_release_started", runId: "run-100", action: "stage", platforms: ["android", "ios"], mode: "auto-staging" },
    { event: "store_release_paused", runId: "run-100", holeKind: "final-release-approval", phase: "submit-production" },
    { event: "store_release_completed", runId: "run-100", action: "submit", platforms: ["android", "ios"], summary: "submitted android + ios" },
    { event: "store_release_failed", runId: "run-101", action: "stage", failureClass: "tool-bug", code: "asc-unexpected", detail: "500 from upstream", upstreamIssuePath: "release-lab/upstream-issues/01-asc.md" },
  ];

  // 1. Direct Ledger.append + projection (foldTasks + renderLedgerLine)
  const dir = makeTempDir();
  disposeDir(t, dir);
  const v2Path = join(dir, "v2.jsonl");
  const preparedInit = planLegacyIdentity("", { writerId: "local" });
  assert.equal(preparedInit.ok, true);
  writeFileSync(v2Path, preparedInit.events.map((e) => JSON.stringify(e) + "\n").join(""));
  const v2Ledger = Ledger.open(v2Path, { writerId: "local" });
  for (const row of storeRows) {
    v2Ledger.append(row);
  }
  const appended = v2Ledger.events.filter((e) => e.event.startsWith("store_release_"));
  assert.equal(appended.length, 4);
  assert.equal(foldTasks(v2Ledger.events).length, 0, "task-less store_release_* events create no Task rows");
  assert.deepEqual(appended.map(renderLedgerLine), [
    "store release stage started [android,ios] (auto-staging)",
    "store release paused [submit-production: final-release-approval]",
    "store release submit completed [android,ios] — submitted android + ios",
    "store release stage failed [tool-bug: asc-unexpected]",
  ]);

  // 2. Identity planning (v1 -> v2)
  const legacyRaw = storeRows.map((row, i) => JSON.stringify({ seq: i + 1, ts, ...row }) + "\n").join("");
  const planned = planLegacyIdentity(legacyRaw, { writerId: "local" });
  assert.equal(planned.ok, true, planned.conflicts.join("; "));
  assert.equal(planned.events.filter((e) => e.event.startsWith("store_release_")).length, 4);

  // 3. History import (v2 additions into an existing local v2 ledger)
  const localPath = join(dir, "local.jsonl");
  writeFileSync(localPath, preparedInit.events.map((e) => JSON.stringify(e) + "\n").join(""));
  const importPlan = planHistoryImport({
    existingLines: readFileSync(localPath, "utf8"),
    sources: [{ nodeId: "remote", lines: readFileSync(v2Path, "utf8") }],
  });
  assert.equal(importPlan.status, "ready", JSON.stringify(importPlan.conflicts));
  assert.equal(importPlan.additions.length, 4);
  assert.equal(parseLedgerJsonl(importPlan.lines).corrupt, undefined);

  // 4. Legacy root migration (single-Project fallback)
  const migState = join(dir, "mig-state");
  mkdirSync(migState, { recursive: true });
  writeFileSync(join(migState, "ledger.jsonl"), legacyRaw);
  const mig = migrateLegacyRootState(migState, { projects: [{ slug: "mobile-app", gitRoot: join(dir, "mobile-app") }] });
  assert.equal(mig.migrated, true);
  assert.deepEqual(mig.projects, ["mobile-app"]);
  const migratedParsed = parseLedgerJsonl(readFileSync(join(migState, "projects/mobile-app/ledger.jsonl"), "utf8"));
  assert.equal(migratedParsed.corrupt, undefined);
  assert.equal(migratedParsed.events.filter((e) => e.event.startsWith("store_release_")).length, 4);

  // 5. History upgrade (v1 -> v2 on disk)
  const upgState = join(dir, "upg-state");
  mkdirSync(upgState, { recursive: true });
  writeFileSync(join(upgState, "ledger.jsonl"), legacyRaw);
  const factory = createFactory({ stateDir: upgState });
  t.after(() => factory.history.stop());
  const upgraded = await upgradeFactory(factory, { action: "apply" });
  assert.ok("id" in upgraded && upgraded.status === "applied");
  assert.equal(factory.ledger.events.filter((e) => e.event.startsWith("store_release_")).length, 4);
});

test("contract_set timeoutSeconds (60..3600 integer) validates across Ledger, CLI, driver, and MCP while historical lines without it remain valid", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "plugin-state/paseo-factory");
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, "ledger.jsonl");

  // Historical v1 without timeoutSeconds + boundary valid timeoutSeconds (60, 3600)
  const validRows = [
    { seq: 1, ts, event: "contract_set", task: "HIST", workspace: dir, gate: "true", artifact: "out" },
    { seq: 2, ts, event: "contract_set", task: "MIN", workspace: dir, gate: "true", artifact: "out", timeoutSeconds: 60 },
    { seq: 3, ts, event: "contract_set", task: "MAX", workspace: dir, gate: "true", artifact: "out", timeoutSeconds: 3600 },
  ];
  writeFileSync(path, validRows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  assert.equal(Ledger.open(path).events.length, 3);
  assert.equal(readDriverLedger(stateDir).length, 3);

  // Invalid timeoutSeconds even on v1 lines is rejected everywhere.
  for (const badTimeout of [59, 3601, 120.5, "900", null]) {
    writeFileSync(path, `${JSON.stringify({ seq: 1, ts, event: "contract_set", task: "BAD", workspace: dir, gate: "true", artifact: "out", timeoutSeconds: badTimeout })}\n`);
    assert.throws(() => Ledger.open(path), factoryErrorCode("corrupted-ledger"), `bad timeoutSeconds=${JSON.stringify(badTimeout)}`);
    assert.throws(() => readDriverLedger(stateDir), /line 1.*valid ledger event/);
    assert.match(mcpStatus(stateDir).error?.message ?? "", /line 1.*valid ledger event/);
    const cli = spawnSync(process.execPath, [join(repoRoot, "plugin/bin/factory.mjs"), "status", "--home", dir], { encoding: "utf8" });
    assert.equal(cli.status, 2);
  }
});
