import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir, disposeDir, factoryErrorCode, gitCommitAll } from "./helpers.ts";
import { buildSeatKickoffPacket, summarizeActiveStoreRelease, writeProjectNotebook, syncLegacyScratchNotebook, PROJECT_NOTEBOOK_MAX_GUARD_ROWS } from "../src/preflight.ts";
import { projectNotebookPath } from "../src/project.ts";
import { setProjectReleaseSettings, setProjectStoreReleaseSettings } from "../src/project-settings.ts";
import { storeMemoryDir } from "../src/vault-materialization.ts";
import { execFileSync } from "node:child_process";
import { FactoryError } from "../src/errors.ts";
import { LEAD_STORE_RELEASE_LAW, LEAD_WAVE_LAWS, SUPERVISOR_OUTCOME_BOUNDARY, SUPERVISOR_STORE_RELEASE_BOUNDARY, SUPERVISOR_STORE_RELEASE_OFF_HINT } from "../src/roles-contract.ts";
import type { LedgerEvent } from "../src/events.ts";

test("kickoff packets report present and absent project memory", t => {
  const root = makeTempDir(); disposeDir(t, root);
  const input = { role: "lead" as const, projectSlug: "empty", projectRoot: root, ledgerEvents: [] };
  assert.match(buildSeatKickoffPacket(input), /Project memory: none present on disk/);
  writeFileSync(join(root, "AGENTS.md"), "rules");
  const packet = buildSeatKickoffPacket(input);
  assert.match(packet, /read before acting: AGENTS.md/);
  assert.match(packet, /CLAUDE.md \(absent — do not call read_file\)/);
  assert.match(packet, /CONTEXT.md \(absent — do not call read_file\)/);
});

test("Lead kickoff describes Peer helpers and warns before dispatch with missing credentials", async (t) => {
  const { buildRoleKickoffPrompt } = await import("../src/roles-contract.ts");
  const dir = makeTempDir(); disposeDir(t, dir);
  const helperMcps = [{ name: "supabase", transport: "http" as const, status: "auth_expired" as const, enabled: true }];
  const packet = buildSeatKickoffPacket({ role: "lead", projectSlug: "repo", projectRoot: dir, ledgerEvents: [], helperMcps });
  assert.match(packet, /Available Peer Helper MCPs/);
  assert.match(packet, /supabase \[http · auth_expired · Code Mode\]/);
  assert.match(packet, /WARNING/);
  assert.match(packet, /paseo_helper_codemode/);
  assert.match(packet, /paseo-factory_helper_codemode/);
  for (const role of ["lead", "agent"] as const) assert.match(buildRoleKickoffPrompt(role, { helperMcps }), /supabase \[http · auth_expired · Code Mode\]/);
});

test('linked Owner designs are authoritative in seat kickoff', async t => {
  const root = makeTempDir(); disposeDir(t, root); mkdirSync(join(root, 'design'));
  writeFileSync(join(root, 'design/open-design-link.json'), JSON.stringify({ projectId: 'owner', projectName: 'Checkout flow', sourceUpdatedAt: 1, syncedAt: '2026-11-02', screenCount: 4, files: [], digest: 'abc' }));
  for (const role of ['lead', 'supervisor'] as const) {
    const packet = buildSeatKickoffPacket({ role, projectSlug: 'repo', projectRoot: root, ledgerEvents: [] });
    assert.match(packet, /Open Design Linked Specification/); assert.match(packet, /Checkout flow/);
    assert.match(packet, /design\/screens.html/); assert.match(packet, /4 screens/); assert.match(packet, /authoritative/);
    // v0.0.84: the clause splits the bundle — catalog is the only design/ read.
    assert.match(packet, /Design catalog \(the ONLY design\/ files a Lead reads\)/);
    assert.match(packet, /design\/design-manifest\.json/); assert.match(packet, /design\/screens-data\.js/); assert.match(packet, /design\/app-data\.js/);
    assert.match(packet, /Design source \(a Lead NEVER reads/);
    assert.match(packet, /decomposition input, not a build spec/);
  }
});

test('kickoff packet drops only the system-prompt duplicates when omitSystemPromptDuplicates is set (ADR 0047)', t => {
  const root = makeTempDir(); disposeDir(t, root);
  mkdirSync(join(root, 'design'));
  writeFileSync(join(root, 'design/open-design-link.json'), JSON.stringify({ projectId: 'owner', projectName: 'Checkout flow', sourceUpdatedAt: 1, syncedAt: '2026-11-02', screenCount: 4, files: [], digest: 'abc' }));
  const helperMcps = [{ name: "supabase", transport: "http" as const, status: "auth_expired" as const, enabled: true }];
  const lawLineCount = (packet: string): number => packet.split('\n').filter(line => line.startsWith('- Law: ')).length;

  for (const role of ['lead', 'supervisor'] as const) {
    const base = { role, projectSlug: 'repo', projectRoot: root, ledgerEvents: [], helperMcps };
    // Default stays complete and self-contained (User Story 4) — omitting the
    // flag and passing false are byte-for-byte identical.
    const full = buildSeatKickoffPacket(base);
    assert.equal(buildSeatKickoffPacket({ ...base, omitSystemPromptDuplicates: false }), full);
    assert.match(full, /Open Design Linked Specification/);
    if (role === 'lead') {
      assert.match(full, /Available Peer Helper MCPs/);
      for (const law of LEAD_WAVE_LAWS) assert.ok(full.includes(`- Law: ${law}`), `missing wave law: ${law.slice(0, 40)}`);
      assert.equal(lawLineCount(full), LEAD_WAVE_LAWS.length + 1);
    } else {
      assert.ok(full.includes(`- Law: ${SUPERVISOR_OUTCOME_BOUNDARY}`));
      assert.equal(lawLineCount(full), 2);
    }

    // The deduplicated packet drops exactly the three static blocks already
    // carried by config.systemPrompt…
    const lean = buildSeatKickoffPacket({ ...base, omitSystemPromptDuplicates: true });
    assert.doesNotMatch(lean, /Open Design Linked Specification/);
    assert.doesNotMatch(lean, /Available Peer Helper MCPs/);
    for (const law of LEAD_WAVE_LAWS) assert.ok(!lean.includes(law), `wave law leaked into the omit packet: ${law.slice(0, 40)}`);
    assert.ok(!lean.includes(SUPERVISOR_OUTCOME_BOUNDARY));
    assert.equal(lawLineCount(lean), 1);
    // …while every dynamic preflight line and the Fire-and-End-Turn law stay.
    assert.match(lean, new RegExp(`^- Workspace: ${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    assert.match(lean, /- Git: branch=`.*`, head=`.*`, status=clean/);
    if (role === 'lead') {
      assert.match(lean, /- Top-level files: design/);
      assert.match(lean, /- Memory\/docs present: /);
      assert.match(lean, /- Build\/Test commands: /);
    }
    assert.match(lean, /Project memory: none present on disk/);
    assert.match(lean, /- Active lanes: default/);
    assert.match(lean, /- Ledger tasks: none \(clean slate\)/);
    assert.match(lean, /- Role MCP tools \(paseo_factory\): /);
    assert.match(lean, /- Law: Fire-and-End-Turn: /);
    assert.match(lean, /--- \[paseo-factory seat kickoff packet · role=/);
    assert.match(lean, /--- \[end seat kickoff packet\] ---/);
    // Nothing new appears in the omit packet: every line of the lean packet
    // is a line of the full packet, so only the static blocks were removed.
    const fullLines = new Set(full.split('\n'));
    for (const line of lean.split('\n')) {
      assert.ok(fullLines.has(line), `line only in the omit packet: ${JSON.stringify(line)}`);
    }
  }
});

/** A tiny non-git Project: deterministic git line, one memory doc, two scripts. */
function slimPacketFixture(t: TestContext): string {
  const root = makeTempDir(); disposeDir(t, root);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"node --test","typecheck":"tsc --noEmit"}}');
  writeFileSync(join(root, 'AGENTS.md'), 'rules');
  return root;
}

test('the Lead kickoff packet uses the 5-section front-loaded order and preserves repository/lane/task state (ADR 0075)', t => {
  const root = slimPacketFixture(t);
  const lean = buildSeatKickoffPacket({ role: 'lead', projectSlug: 'repo', projectRoot: root, ledgerEvents: [], lanes: { agent: 'claude' }, omitSystemPromptDuplicates: true });
  const expected = [
    '--- [paseo-factory seat kickoff packet · role=lead · project=repo] ---',
    '## 1. Role & Core Goal',
    '- Seat: lead (project repo)',
    '- Role MCP tools (paseo_factory): `lead_set_contract`, `lead_dispatch_agent`, `lead_read_ledger`, `lead_verify`, `lead_merge`, `lead_release`, `lead_report_to_supervisor`',
    '## 2. Front-Loaded Rules & Negative Constraints',
    '- Law: Fire-and-End-Turn: orient within <= 3 small boundary reads (dispatch a read-only `scout` or `architect` Peer first whenever deeper repo/design discovery is needed), outline the serial-wave roadmap, call `lead_set_contract` then `lead_dispatch_agent` (or `factory contract` + `factory run`) for the current wave only, and IMMEDIATELY end your turn — never poll, never sleep, never grep raw `ledger.jsonl` or `~/.paseo/plugins/**`, and never edit product source code on `<project-root>`.',
    '## 3. Repository & Task State',
    `- Workspace: ${root}`,
    '- Git: branch=`(detached/unborn)`, head=`(no commits)`, status=clean',
    '- Top-level files: AGENTS.md, package.json, src',
    '- Memory/docs present: AGENTS.md',
    '- Project memory: read before acting: AGENTS.md; CLAUDE.md (absent — do not call read_file); CONTEXT.md (absent — do not call read_file)',
    '- Build/Test commands: package.json scripts (test: `node --test`, typecheck: `tsc --noEmit`)',
    '- Active lanes: agent=claude',
    '- Ledger tasks: none (clean slate)',
    '## 4. Verification, Notebook & Helper Context',
    '- Verification gate: run Contract `gate` via `lead_verify` / `agent_claim`.',
    '## 5. Output & Turn Protocol',
    '- Turn protocol: contract and dispatch one bounded wave via `lead_set_contract` + `lead_dispatch_agent` (or report completion via `lead_report_to_supervisor`), then end turn.',
    '--- [end seat kickoff packet] ---',
    '',
  ].join('\n');
  assert.equal(lean, expected);

  // The complete packet keeps the 5-section order with wave laws in Section 2.
  const full = buildSeatKickoffPacket({ role: 'lead', projectSlug: 'repo', projectRoot: root, ledgerEvents: [], lanes: { agent: 'claude' } }).split('\n');
  const order = ['## 1. ', '- Role MCP tools (paseo_factory): ', '## 2. ', '- Law: Fire-and-End-Turn: ', '## 3. ', '- Workspace: ', '- Git: ', '- Top-level files: ', '- Memory/docs present: ', '- Project memory: ', '- Build/Test commands: ', '- Active lanes: ', '- Ledger tasks: ', '## 4. ', '## 5. '];
  const at = order.map(prefix => full.findIndex(line => line.startsWith(prefix)));
  assert.ok(at.every(i => i > 0), 'every lead section and line is present');
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'lead sections and lines keep front-loaded order');
});

test('the Supervisor kickoff packet leads with the 5-section front-loaded tool table and law, and drops the Lead-only repository inventory', t => {
  const root = slimPacketFixture(t);
  for (const omit of [false, true]) {
    const packet = buildSeatKickoffPacket({ role: 'supervisor', projectSlug: 'repo', projectRoot: root, ledgerEvents: [], lanes: { agent: 'claude' }, omitSystemPromptDuplicates: omit });
    const lines = packet.split('\n');
    assert.match(lines[0]!, /^--- \[paseo-factory seat kickoff packet · role=supervisor · project=repo\] ---$/);
    assert.equal(lines[1], '## 1. Role & Core Goal');
    assert.equal(lines[2], '- Seat: supervisor (project repo)');
    assert.match(lines[3]!, /^- Role MCP tools \(paseo_factory\): `supervisor_dispatch_lead`/, 'the tool table sits in Section 1');
    assert.equal(lines[4], '## 2. Front-Loaded Rules & Negative Constraints');
    assert.match(lines[5]!, /^- Law: Fire-and-End-Turn: call `supervisor_dispatch_lead`/, 'the Fire-and-End-Turn law opens Section 2');
    const sec3Idx = lines.indexOf('## 3. Repository & Task State');
    assert.ok(sec3Idx > 5);
    assert.equal(lines[sec3Idx + 1], `- Workspace: ${root}`);
    for (const dropped of ['- Top-level files: ', '- Memory/docs present: ', '- Build/Test commands: ']) {
      assert.ok(!lines.some(line => line.startsWith(dropped)), `the Supervisor packet drops ${dropped}`);
    }
    assert.equal(lines.filter(line => line.startsWith('- Role MCP tools')).length, 1, 'the tool table is not repeated at the tail');
    assert.equal(lines.filter(line => line.startsWith('- Law: Fire-and-End-Turn')).length, 1, 'the law is not repeated at the tail');
    // Everything else stays.
    for (const kept of ['- Git: ', '- Project memory: read before acting: AGENTS.md', '- Active lanes: agent=claude', '- Ledger tasks: none (clean slate)', '## 4. ', '## 5. ']) {
      assert.ok(lines.some(line => line.startsWith(kept)), `the Supervisor packet keeps ${kept}`);
    }
    assert.equal(lines.includes(`- Law: ${SUPERVISOR_OUTCOME_BOUNDARY}`), !omit, 'the outcome boundary rides only the self-contained packet');
    assert.equal(lines.at(-2), '--- [end seat kickoff packet] ---');
  }
});

test('kickoff packet injects the Project notebook path and content for Lead and Supervisor seats, with the clean empty-state placeholder when the notebook is absent (v0.1.0, ADR 0048 §3)', t => {
  const root = makeTempDir(); disposeDir(t, root);
  const stateDir = makeTempDir(); disposeDir(t, stateDir);
  const notebookDir = join(stateDir, "projects", "repo");
  mkdirSync(notebookDir, { recursive: true });
  const notebookPath = projectNotebookPath(stateDir, "repo");
  const packetLines = (packet: string): Set<string> => new Set(packet.split("\n"));

  // stateDir omitted (standalone callers): no notebook lines at all — the
  // packet stays byte-for-byte backward-compatible.
  for (const role of ["supervisor", "lead"] as const) {
    const bare = buildSeatKickoffPacket({ role, projectSlug: "repo", projectRoot: root, ledgerEvents: [] });
    assert.ok(!bare.includes("Project notebook"), `${role} packet must carry no notebook lines without stateDir`);
  }

  // stateDir provided, notebook absent: the exact path plus the clean
  // empty-state placeholder telling the seat when to initialize it.
  for (const role of ["supervisor", "lead"] as const) {
    const empty = buildSeatKickoffPacket({ role, projectSlug: "repo", projectRoot: root, ledgerEvents: [], stateDir });
    const lines = packetLines(empty);
    assert.ok(lines.has(`- Project notebook path: ${notebookPath}`), `${role} packet carries the slug-dependent notebook path`);
    assert.ok(
      lines.has(`- Project notebook (${notebookPath}): (none yet — initialize on first verified Gate or observed failure mechanism)`),
      `${role} packet carries the empty-state placeholder`,
    );
  }

  // stateDir provided, notebook present: the bounded content rides the packet,
  // and the block survives omitSystemPromptDuplicates (dynamic state, not a
  // static law) so Turn-1 seats see it even when the packet is deduplicated.
  const content = [
    "## 1. Verification & Run Recipe",
    "- Gate: npm test (cold cache first)",
    "",
    "## 2. Recurrence Guard",
    "- [observed 1x] flaky gate on cold cache — Task (seq 3)",
  ].join("\n");
  writeFileSync(join(notebookDir, "notebook.md"), content);
  for (const role of ["supervisor", "lead"] as const) {
    const packet = buildSeatKickoffPacket({ role, projectSlug: "repo", projectRoot: root, ledgerEvents: [], stateDir });
    const lines = packetLines(packet);
    assert.ok(lines.has(`- Project notebook path: ${notebookPath}`));
    assert.ok(lines.has(`- Project notebook (${notebookPath}):`), `${role} packet carries the notebook header`);
    for (const line of content.split("\n")) {
      assert.ok(lines.has(line), `${role} packet missing notebook line: ${JSON.stringify(line)}`);
    }
    const lean = buildSeatKickoffPacket({ role, projectSlug: "repo", projectRoot: root, ledgerEvents: [], stateDir, omitSystemPromptDuplicates: true });
    const leanLines = packetLines(lean);
    assert.ok(leanLines.has(`- Project notebook path: ${notebookPath}`), "notebook path survives omitSystemPromptDuplicates");
    assert.ok(leanLines.has("## 1. Verification & Run Recipe"), "notebook content survives omitSystemPromptDuplicates");
  }
});

test('Ledger tasks line compacts more than three accepted tasks into a count + latest tail (ADR 0047)', t => {
  const root = makeTempDir(); disposeDir(t, root);
  const ledgerRows = (tasks: Array<{ task: string; stage: 'contracted' | 'green' | 'accepted' | 'closed' }>): LedgerEvent[] => {
    const events: LedgerEvent[] = [];
    let seq = 1;
    for (const { task, stage } of tasks) {
      events.push({ seq: seq++, ts: '2026-11-05T00:00:00Z', event: 'contract_set', task, workspace: root, gate: 'npm test', artifact: `report-${task}.md` });
      if (stage !== 'contracted') {
        events.push({ seq: seq++, ts: '2026-11-05T00:00:00Z', event: 'gate_finished', task, attempt: 1, exit: 0, verdict: 'green', note: 'gate passed' });
      }
      if (stage === 'accepted') {
        events.push({ seq: seq++, ts: '2026-11-05T00:00:00Z', event: 'attempt_accepted', task, attempt: 1 });
      }
      if (stage === 'closed') {
        events.push({ seq: seq++, ts: '2026-11-05T00:00:00Z', event: 'task_closed', task, reason: 'superseded by the split', closed_by: 'lead' });
      }
    }
    return events;
  };
  const ledgerLine = (events: LedgerEvent[]): string =>
    buildSeatKickoffPacket({ role: 'lead', projectSlug: 'repo', projectRoot: root, ledgerEvents: events }).split('\n')
      .find(line => line.startsWith('- Ledger tasks: ')) ?? '(ledger line missing)';

  // > 3 accepted: closed history (accepted or retired, ADR 0054 §5) collapses
  // into one count + latest-3 prefix; unaccepted tasks keep their full
  // [status, attempts, verdict] entry.
  const crowded = ledgerRows([
    { task: 'T-00', stage: 'closed' },
    { task: 'T-01', stage: 'accepted' },
    { task: 'T-02', stage: 'accepted' },
    { task: 'T-03', stage: 'accepted' },
    { task: 'T-04', stage: 'accepted' },
    { task: 'T-05', stage: 'accepted' },
    { task: 'T-06', stage: 'green' },
    { task: 'T-07', stage: 'contracted' },
  ]);
  assert.equal(
    ledgerLine(crowded),
    '- Ledger tasks: 6 accepted/closed (latest: T-03, T-04, T-05); T-06 [green, attempts=1, verdict=green]; T-07 [contracted, attempts=0, verdict=none]',
  );

  // <= 3 accepted: today's per-task rendering is preserved for every row —
  // a lone retired Task names its own row the same way.
  const small = ledgerRows([{ task: 'T-01', stage: 'accepted' }, { task: 'T-02', stage: 'accepted' }, { task: 'T-03', stage: 'green' }]);
  assert.equal(
    ledgerLine(small),
    '- Ledger tasks: T-01 [accepted (by owner), attempts=1, verdict=green]; T-02 [accepted (by owner), attempts=1, verdict=green]; T-03 [green, attempts=1, verdict=green]',
  );
  const retired = ledgerRows([{ task: 'T-09', stage: 'closed' }]);
  assert.equal(
    ledgerLine(retired),
    '- Ledger tasks: T-09 [closed (by lead), attempts=1, verdict=green]',
  );
});

test('the kickoff packet renders the SLP MCP tool table and the Project notebook for both roles, with no Scrum vocabulary (ADR 0056)', t => {
  const root = makeTempDir(); disposeDir(t, root);
  const stateDir = makeTempDir(); disposeDir(t, stateDir);
  mkdirSync(join(stateDir, "projects", "repo"), { recursive: true });
  writeFileSync(join(stateDir, "projects", "repo", "notebook.md"), "## 1. Verification & Run Recipe\n- Gate: npm test");

  for (const role of ["supervisor", "lead"] as const) {
    const packet = buildSeatKickoffPacket({ role, projectSlug: "repo", projectRoot: root, ledgerEvents: [], stateDir });
    const lines = new Set(packet.split("\n"));
    const tools = role === "supervisor"
      ? "`supervisor_dispatch_lead`, `supervisor_inspect_factory`, `supervisor_setup_factory`, `supervisor_read_ledger`, `supervisor_end_cycle`"
      : "`lead_set_contract`, `lead_dispatch_agent`, `lead_read_ledger`, `lead_verify`, `lead_merge`, `lead_release`, `lead_report_to_supervisor`";
    assert.ok(lines.has(`- Role MCP tools (paseo_factory): ${tools}`), `${role} renders the SLP MCP tool table`);
    assert.doesNotMatch(packet, /scrum/i, `${role} packet carries no Scrum vocabulary`);
    // Every deterministic repo preflight line and the Project notebook ride the packet.
    assert.match(packet, /- Git: branch=`.*`, head=`.*`, status=clean/);
    if (role === "lead") assert.match(packet, /- Top-level files: /);
    else assert.doesNotMatch(packet, /- Top-level files: /, "the Supervisor packet carries no repository inventory");
    assert.match(packet, /- Ledger tasks: none \(clean slate\)/);
    assert.ok(lines.has(`- Project notebook path: ${projectNotebookPath(stateDir, "repo")}`));
    assert.ok(lines.has("## 1. Verification & Run Recipe"));
  }
});

// ---- the plugin-owned notebook writer + legacy promotion (v0.5.0, ADR 0052 §1) --------------

/** A canonical-shape notebook: both required headings plus a headered Recurrence Guard table. */
function validNotebook(guardRows = 3): string {
  const rows = Array.from({ length: guardRows }, (_, i) => `| V-${String(i + 1).padStart(2, "0")} | cause ${i + 1} → effect ${i + 1} | observed (1x) |`);
  return [
    "# Project notebook",
    "",
    "## 1. Verification & Run Recipe",
    "npm run check",
    "",
    "## 2. Recurrence Guard",
    "| ID | Cause → Effect | State |",
    "| --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

test("writeProjectNotebook persists a valid notebook at exactly <projectStateDir>/notebook.md (spec User Story 22)", (t) => {
  const stateDir = makeTempDir("notebook-writer-");
  disposeDir(t, stateDir);
  const content = validNotebook(3);
  const path = writeProjectNotebook(stateDir, content, "demo-abc123");
  assert.equal(path, projectNotebookPath(stateDir, "demo-abc123"));
  assert.equal(readFileSync(projectNotebookPath(stateDir, "demo-abc123"), "utf8"), content, "the write is verbatim — never truncated");
});

test("writeProjectNotebook refuses a notebook missing a required heading with notebook-schema-invalid naming it", (t) => {
  const stateDir = makeTempDir("notebook-schema-");
  disposeDir(t, stateDir);
  const noGuard = validNotebook(2).replace("## 2. Recurrence Guard", "## 2. Notes");
  assert.throws(() => writeProjectNotebook(stateDir, noGuard, "demo-abc123"), factoryErrorCode("notebook-schema-invalid"));
  try {
    writeProjectNotebook(stateDir, noGuard, "demo-abc123");
    assert.fail("the malformed write must refuse");
  } catch (err) {
    assert.match((err as Error).message, /## 2\. Recurrence Guard/, "the refusal names the missing heading");
  }
  assert.equal(existsSync(projectNotebookPath(stateDir, "demo-abc123")), false, "a refused write persists nothing");
});

test("writeProjectNotebook refuses over-limit notebooks with notebook-limit-exceeded naming the exact counts — never truncating", (t) => {
  const stateDir = makeTempDir("notebook-limits-");
  disposeDir(t, stateDir);
  // 81 lines: a valid heading skeleton padded past the 80-line cap.
  const pad = Array.from({ length: 74 }, (_, i) => `recipe line ${i + 1}`);
  const overLines = ["## 1. Verification & Run Recipe", ...pad, "", "## 2. Recurrence Guard", "| ID | Cause | State |", "| --- | --- | --- |", "| V-01 | c → e | verified |", ""].join("\n");
  assert.equal(overLines.split("\n").length, 81);
  assert.throws(() => writeProjectNotebook(stateDir, overLines, "demo-abc123"), factoryErrorCode("notebook-limit-exceeded"));
  try {
    writeProjectNotebook(stateDir, overLines, "demo-abc123");
    assert.fail("the over-line write must refuse");
  } catch (err) {
    assert.match((err as Error).message, /81 lines/, "the refusal names the exact line count");
    assert.match((err as Error).message, /max 80/);
  }
  assert.equal(existsSync(projectNotebookPath(stateDir, "demo-abc123")), false, "an over-limit write persists nothing");

  // > 4,096 UTF-8 bytes while under the line and row caps ("đ" is 2 bytes per char).
  const longRecipe = Array.from({ length: 60 }, () => `đ`.repeat(90)).join("\n");
  const overBytes = `## 1. Verification & Run Recipe\n${longRecipe}\n\n## 2. Recurrence Guard\n| ID | Cause | State |\n| --- | --- | --- |\n| V-01 | c → e | verified |\n`;
  assert.ok(overBytes.split("\n").length <= 80 && Buffer.byteLength(overBytes, "utf8") > 4096, "fixture exceeds only the byte cap");
  try {
    writeProjectNotebook(stateDir, overBytes, "demo-abc123");
    assert.fail("the over-byte write must refuse");
  } catch (err) {
    assert.equal((err as FactoryError).code, "notebook-limit-exceeded");
    assert.match((err as Error).message, /UTF-8 bytes \(max 4096\)/, "the refusal names the byte cap");
  }
  assert.equal(existsSync(projectNotebookPath(stateDir, "demo-abc123")), false, "an over-byte write persists nothing");

  // 13 active Recurrence Guard rows.
  const overRows = validNotebook(13);
  try {
    writeProjectNotebook(stateDir, overRows, "demo-abc123");
    assert.fail("the over-row write must refuse");
  } catch (err) {
    assert.equal((err as FactoryError).code, "notebook-limit-exceeded");
    assert.match((err as Error).message, /13 Recurrence Guard rows/, "the refusal names the exact row count");
    assert.match((err as Error).message, /max 12/);
    assert.match((err as Error).message, /fold|graduate|retire/i, "the refusal instructs the Lead to graduate rows");
  }
  assert.equal(existsSync(projectNotebookPath(stateDir, "demo-abc123")), false, "an over-row write persists nothing");
});

test("writeProjectNotebook accepts the caps' exact edge: 80 lines and 12 active Recurrence Guard rows", (t) => {
  const stateDir = makeTempDir("notebook-edge-");
  disposeDir(t, stateDir);
  assert.equal(PROJECT_NOTEBOOK_MAX_GUARD_ROWS, 12);
  const rows = Array.from({ length: 12 }, (_, i) => `| V-${String(i + 1).padStart(2, "0")} | cause ${i + 1} → effect ${i + 1} | verified |`);
  const filler = Array.from({ length: 80 - 19 }, (_, i) => `recipe line ${i + 1}`);
  const edge = ["## 1. Verification & Run Recipe", "npm run check", "", "## 2. Recurrence Guard", "| ID | Cause → Effect | State |", "| --- | --- | --- |", ...rows, ...filler, ""].join("\n");
  assert.equal(edge.split("\n").length, 80, "fixture sits exactly at the line cap");
  const path = writeProjectNotebook(stateDir, edge, "demo-abc123");
  assert.equal(readFileSync(path, "utf8"), edge);
});

test("writeProjectNotebook unlinks a legacy <project-root>/.scratch/notebook.md after the successful canonical write", (t) => {
  const stateDir = makeTempDir("notebook-legacy-");
  disposeDir(t, stateDir);
  const projectRoot = makeTempDir("notebook-legacy-root-");
  disposeDir(t, projectRoot);
  mkdirSync(join(projectRoot, ".scratch"), { recursive: true });
  writeFileSync(join(projectRoot, ".scratch", "notebook.md"), validNotebook(1));
  const fresh = validNotebook(2);
  writeProjectNotebook(stateDir, fresh, "demo-abc123", projectRoot);
  assert.equal(readFileSync(projectNotebookPath(stateDir, "demo-abc123"), "utf8"), fresh, "the canonical write wins, not the stale legacy copy");
  assert.equal(existsSync(join(projectRoot, ".scratch", "notebook.md")), false, "the working-tree copy self-cleans");
});

test("syncLegacyScratchNotebook promotes an untracked legacy scratch notebook when the canonical is absent or older, then unlinks it (ADR 0052 §1)", (t) => {
  const stateDir = makeTempDir("notebook-sync-");
  disposeDir(t, stateDir);
  const projectRoot = makeTempDir("notebook-sync-root-");
  disposeDir(t, projectRoot);
  // An already-clean project is a no-op.
  assert.deepEqual(syncLegacyScratchNotebook(stateDir, "demo-abc123", projectRoot), { promoted: false, unlinked: false });
  assert.equal(existsSync(projectNotebookPath(stateDir, "demo-abc123")), false);

  // Canonical absent: promote the legacy bytes verbatim, then unlink the working-tree copy.
  const legacy = validNotebook(4);
  mkdirSync(join(projectRoot, ".scratch"), { recursive: true });
  writeFileSync(join(projectRoot, ".scratch", "notebook.md"), legacy);
  assert.deepEqual(syncLegacyScratchNotebook(stateDir, "demo-abc123", projectRoot), { promoted: true, unlinked: true });
  assert.equal(readFileSync(projectNotebookPath(stateDir, "demo-abc123"), "utf8"), legacy);
  assert.equal(existsSync(join(projectRoot, ".scratch", "notebook.md")), false, "the untracked copy never reaches a clean-tree check");

  // Canonical older than the fresh legacy copy: promote again.
  writeFileSync(join(projectRoot, ".scratch", "notebook.md"), validNotebook(5));
  const stale = new Date(Date.now() - 120_000);
  utimesSync(projectNotebookPath(stateDir, "demo-abc123"), stale, stale);
  assert.deepEqual(syncLegacyScratchNotebook(stateDir, "demo-abc123", projectRoot), { promoted: true, unlinked: true });
  assert.equal(readFileSync(projectNotebookPath(stateDir, "demo-abc123"), "utf8"), validNotebook(5));

  // Canonical newer (a lead_update_notebook write just landed): no promotion, but the stale legacy copy still unlinks.
  writeFileSync(join(projectRoot, ".scratch", "notebook.md"), validNotebook(1));
  utimesSync(join(projectRoot, ".scratch", "notebook.md"), stale, stale);
  assert.deepEqual(syncLegacyScratchNotebook(stateDir, "demo-abc123", projectRoot), { promoted: false, unlinked: true });
  assert.equal(readFileSync(projectNotebookPath(stateDir, "demo-abc123"), "utf8"), validNotebook(5), "the newer canonical notebook survives untouched");
});

test("the seat kickoff packet promotes a legacy scratch notebook when it carries the Project root (ADR 0052 §1)", (t) => {
  const stateDir = makeTempDir("notebook-kickoff-");
  disposeDir(t, stateDir);
  const projectRoot = makeTempDir("notebook-kickoff-root-");
  disposeDir(t, projectRoot);
  const legacy = validNotebook(2);
  mkdirSync(join(projectRoot, ".scratch"), { recursive: true });
  writeFileSync(join(projectRoot, ".scratch", "notebook.md"), legacy);
  const packet = buildSeatKickoffPacket({ role: "lead", projectSlug: "demo-abc123", projectRoot, ledgerEvents: [], stateDir });
  assert.match(packet, /Project notebook/, "the packet carries the notebook block");
  assert.equal(readFileSync(projectNotebookPath(stateDir, "demo-abc123"), "utf8"), legacy, "the read promoted the legacy copy");
  assert.equal(existsSync(join(projectRoot, ".scratch", "notebook.md")), false, "the untracked copy is gone before any clean-tree check");
});

test("seat kickoff packet announces Release mode and resolved Release branch across deduplication", (t) => {
  const stateDir = makeTempDir("release-kickoff-");
  disposeDir(t, stateDir);
  const projectRoot = makeTempDir("release-kickoff-root-");
  disposeDir(t, projectRoot);
  writeFileSync(join(projectRoot, "README.md"), "hi\n");
  gitCommitAll(projectRoot);
  execFileSync("git", ["branch", "-M", "trunk"], { cwd: projectRoot, stdio: "pipe" });

  // Default without origin: mode=off, branch=trunk (current checked-out branch)
  const offPacket = buildSeatKickoffPacket({ role: "lead", projectSlug: "demo-rel", projectRoot, ledgerEvents: [], stateDir });
  assert.match(offPacket, /^- Release: mode=off, branch=trunk$/m);

  // Configured mode + explicit branch, plus omitSystemPromptDuplicates keeps dynamic line
  setProjectReleaseSettings(stateDir, "demo-rel", { mode: "on-request", branch: "release" });
  const leanLead = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: "demo-rel",
    projectRoot,
    ledgerEvents: [],
    stateDir,
    omitSystemPromptDuplicates: true,
  });
  assert.match(leanLead, /^- Release: mode=on-request, branch=release$/m);

  const supAuto = buildSeatKickoffPacket({
    role: "supervisor",
    projectSlug: "demo-rel",
    projectRoot,
    ledgerEvents: [],
    stateDir,
  });
  assert.match(supAuto, /^- Release: mode=on-request, branch=release$/m);
});

test("seat kickoff packet includes Store release mode, Vault readiness booleans, detected platforms, and read-only Store notebook path only on mobile/manifest Projects", (t) => {
  const home = makeTempDir("store-kickoff-home-");
  disposeDir(t, home);
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const plainRoot = makeTempDir("store-kickoff-plain-");
  disposeDir(t, plainRoot);
  writeFileSync(join(plainRoot, "README.md"), "plain\n");

  // 1. Non-mobile Project stays clean across both Lead and Supervisor (no Store release tools/lines/prose)
  for (const role of ["lead", "supervisor"] as const) {
    const plainPacket = buildSeatKickoffPacket({
      role,
      projectSlug: "plain-proj",
      projectRoot: plainRoot,
      ledgerEvents: [],
      stateDir,
      paseoHome: home,
      omitSystemPromptDuplicates: true,
    });
    assert.doesNotMatch(plainPacket, /^- Store release:/m);
    assert.doesNotMatch(plainPacket, /^- Store notebook/m);
    assert.doesNotMatch(plainPacket, /lead_store_release|lead_record_store_note|supervisor_record_store_note|Store Release Hint/);
  }

  // 2. Mobile Project (android + ios markers) with Vault env secrets present and mode=auto-staging
  const mobileRoot = makeTempDir("store-kickoff-mobile-");
  disposeDir(t, mobileRoot);
  mkdirSync(join(mobileRoot, "android", "app"), { recursive: true });
  writeFileSync(join(mobileRoot, "android", "app", "build.gradle"), "android {}\n");
  mkdirSync(join(mobileRoot, "ios", "Demo.xcodeproj"), { recursive: true });
  setProjectStoreReleaseSettings(stateDir, "mobile-proj", { mode: "auto-staging" });

  mkdirSync(join(home, "vault-runtime"), { recursive: true });
  const secretSentinel = "SYNTH_SECRET_TEAM_999";
  writeFileSync(
    join(home, "vault-runtime", "env.json"),
    JSON.stringify({
      ASC_KEY_PATH: "/tmp/synth-asc.p8",
      APPLE_TEAM_ID: secretSentinel,
    }),
  );

  for (const role of ["lead", "supervisor"] as const) {
    const packet = buildSeatKickoffPacket({
      role,
      projectSlug: "mobile-proj",
      projectRoot: mobileRoot,
      ledgerEvents: [],
      stateDir,
      paseoHome: home,
      omitSystemPromptDuplicates: true,
    });
    assert.match(
      packet,
      /^- Store release: mode=auto-staging, platforms=\[android, ios\], vault=\{ascKey=true, appleTeamId=true, gplayJson=false\}$/m,
    );
    assert.ok(
      packet.includes(`- Store notebook (read-only): ${storeMemoryDir(home)}`),
      `${role} packet includes read-only Store notebook path`,
    );
    if (role === "lead") {
      assert.match(packet, /lead_store_release/);
      assert.match(packet, /lead_record_store_note/);
    } else {
      assert.match(packet, /supervisor_record_store_note/);
    }
    assert.equal(packet.includes(secretSentinel), false, "never leak secret values");
    assert.equal(packet.includes("/tmp/synth-asc.p8"), false, "never leak secret paths");
  }

  // 3. Project with .store-release/manifest.json and mode=off:
  //    Lead omits Store release tools/lines/notebook completely; Supervisor shows strictly the 1-sentence off-hint.
  const manifestOnlyRoot = makeTempDir("store-kickoff-manifest-");
  disposeDir(t, manifestOnlyRoot);
  mkdirSync(join(manifestOnlyRoot, ".store-release"), { recursive: true });
  writeFileSync(join(manifestOnlyRoot, ".store-release", "manifest.json"), JSON.stringify({ appKey: "demo-app" }));
  const manifestLeadOff = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: "manifest-proj",
    projectRoot: manifestOnlyRoot,
    ledgerEvents: [],
    stateDir,
    paseoHome: home,
  });
  assert.doesNotMatch(manifestLeadOff, /Store release|Store Release|Store notebook|lead_store_release|lead_record_store_note/);

  const manifestSupOff = buildSeatKickoffPacket({
    role: "supervisor",
    projectSlug: "manifest-proj",
    projectRoot: manifestOnlyRoot,
    ledgerEvents: [],
    stateDir,
    paseoHome: home,
  });
  assert.ok(manifestSupOff.includes(SUPERVISOR_STORE_RELEASE_OFF_HINT), "mobile off Supervisor emits the 1-sentence off-hint");
  assert.doesNotMatch(manifestSupOff, /Store notebook|supervisor_record_store_note|\bHole\b|Console handoff guide/);
});

test("buildSeatKickoffPacket includeDynamicStoreReleaseContract injects capability-gated Store Release laws across omitSystemPromptDuplicates for Pi seats (ADR 0071)", (t) => {
  const home = makeTempDir("store-kickoff-dynamic-home-");
  disposeDir(t, home);
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const plainRoot = makeTempDir("store-kickoff-dynamic-plain-");
  disposeDir(t, plainRoot);
  writeFileSync(join(plainRoot, "README.md"), "plain\n");

  const mobileRoot = makeTempDir("store-kickoff-dynamic-mobile-");
  disposeDir(t, mobileRoot);
  mkdirSync(join(mobileRoot, "ios", "Demo.xcodeproj"), { recursive: true });

  // Non-mobile Project with includeDynamicStoreReleaseContract: zero Store Release laws/tools, zero base laws
  for (const role of ["lead", "supervisor"] as const) {
    const packet = buildSeatKickoffPacket({
      role,
      projectSlug: "plain-dyn",
      projectRoot: plainRoot,
      ledgerEvents: [],
      stateDir,
      paseoHome: home,
      omitSystemPromptDuplicates: true,
      includeDynamicStoreReleaseContract: true,
    });
    assert.doesNotMatch(packet, /Store Release|Store release|Store notebook|lead_store_release|lead_record_store_note|supervisor_record_store_note/);
    assert.ok(!packet.includes(LEAD_WAVE_LAWS[0]!));
    assert.ok(!packet.includes(SUPERVISOR_OUTCOME_BOUNDARY));
  }

  // Mobile Project with mode=off: Lead stays clean; Supervisor gets only the 1-sentence off-hint once
  const offLead = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: "mob-dyn",
    projectRoot: mobileRoot,
    ledgerEvents: [],
    stateDir,
    paseoHome: home,
    omitSystemPromptDuplicates: true,
    includeDynamicStoreReleaseContract: true,
  });
  assert.doesNotMatch(offLead, /Store Release|Store release|Store notebook|lead_store_release|lead_record_store_note/);

  const offSup = buildSeatKickoffPacket({
    role: "supervisor",
    projectSlug: "mob-dyn",
    projectRoot: mobileRoot,
    ledgerEvents: [],
    stateDir,
    paseoHome: home,
    omitSystemPromptDuplicates: true,
    includeDynamicStoreReleaseContract: true,
  });
  assert.equal(offSup.split(SUPERVISOR_STORE_RELEASE_OFF_HINT).length - 1, 1, "off-hint appears exactly once");
  assert.doesNotMatch(offSup, /Store notebook|supervisor_record_store_note|Console handoff guide/);

  // Mobile Project with mode=on-request: dynamic Store Release law/boundary emitted without duplicating base laws
  setProjectStoreReleaseSettings(stateDir, "mob-dyn", { mode: "on-request" });
  const activeLead = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: "mob-dyn",
    projectRoot: mobileRoot,
    ledgerEvents: [],
    stateDir,
    paseoHome: home,
    omitSystemPromptDuplicates: true,
    includeDynamicStoreReleaseContract: true,
  });
  assert.ok(activeLead.includes(`- Law: ${LEAD_STORE_RELEASE_LAW}`), "Lead receives dynamic LEAD_STORE_RELEASE_LAW");
  assert.ok(!activeLead.includes(LEAD_WAVE_LAWS[0]!), "Lead still omits static LEAD_WAVE_LAWS");

  const activeSup = buildSeatKickoffPacket({
    role: "supervisor",
    projectSlug: "mob-dyn",
    projectRoot: mobileRoot,
    ledgerEvents: [],
    stateDir,
    paseoHome: home,
    omitSystemPromptDuplicates: true,
    includeDynamicStoreReleaseContract: true,
  });
  assert.ok(activeSup.includes(`- Law: ${SUPERVISOR_STORE_RELEASE_BOUNDARY}`), "Supervisor receives dynamic SUPERVISOR_STORE_RELEASE_BOUNDARY");
  assert.ok(!activeSup.includes(SUPERVISOR_OUTCOME_BOUNDARY), "Supervisor still omits static SUPERVISOR_OUTCOME_BOUNDARY");

  // Non-Pi omitSystemPromptDuplicates without includeDynamicStoreReleaseContract keeps Store Release law omitted
  const nonPiLead = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: "mob-dyn",
    projectRoot: mobileRoot,
    ledgerEvents: [],
    stateDir,
    paseoHome: home,
    omitSystemPromptDuplicates: true,
  });
  assert.ok(!nonPiLead.includes(LEAD_STORE_RELEASE_LAW));

  const nonPiSup = buildSeatKickoffPacket({
    role: "supervisor",
    projectSlug: "mob-dyn",
    projectRoot: mobileRoot,
    ledgerEvents: [],
    stateDir,
    paseoHome: home,
    omitSystemPromptDuplicates: true,
  });
  assert.ok(!nonPiSup.includes(SUPERVISOR_STORE_RELEASE_BOUNDARY));
});

test("summarizeActiveStoreRelease tracks running, paused Holes, completion/failure suppression, and latest unresolved run", () => {
  const ts = "2026-11-24T06:00:00.000Z";
  assert.equal(summarizeActiveStoreRelease([]), undefined);

  const running: LedgerEvent[] = [
    { seq: 1, ts, event: "store_release_started", runId: "run-1", action: "stage", platforms: ["android", "ios"], mode: "on-request" },
  ];
  assert.equal(
    summarizeActiveStoreRelease(running),
    "- Active store release: runId=run-1, action=stage, platforms=[android, ios], status=running",
  );

  // Paused without guidePath carries action & platforms from started
  const pausedNoGuide: LedgerEvent[] = [
    ...running,
    { seq: 2, ts, event: "store_release_paused", runId: "run-1", holeKind: "day0-store-init", phase: "preflight" },
  ];
  assert.equal(
    summarizeActiveStoreRelease(pausedNoGuide),
    "- Active store release: runId=run-1, action=stage, platforms=[android, ios], status=paused, phase=preflight, holeKind=day0-store-init",
  );

  // Paused with guidePath appends guide=...
  const pausedWithGuide: LedgerEvent[] = [
    ...running,
    { seq: 2, ts, event: "store_release_paused", runId: "run-1", holeKind: "final-release-approval", phase: "submit", hasConsoleGuide: true, guidePath: "/state/guide/CONSOLE_GUIDE.md" },
  ];
  assert.equal(
    summarizeActiveStoreRelease(pausedWithGuide),
    "- Active store release: runId=run-1, action=stage, platforms=[android, ios], status=paused, phase=submit, holeKind=final-release-approval, guide=/state/guide/CONSOLE_GUIDE.md",
  );

  // Resumed run updates back to running, then completed/failed suppresses it
  const completed: LedgerEvent[] = [
    ...pausedWithGuide,
    { seq: 3, ts, event: "store_release_started", runId: "run-1", action: "resume", platforms: ["android", "ios"], mode: "on-request" },
    { seq: 4, ts, event: "store_release_completed", runId: "run-1", action: "resume", platforms: ["android", "ios"], summary: "done" },
  ];
  assert.equal(summarizeActiveStoreRelease(completed), undefined);

  const failed: LedgerEvent[] = [
    ...running,
    { seq: 2, ts, event: "store_release_failed", runId: "run-1", action: "stage", failureClass: "app-repo", code: "build-failed", detail: "err" },
  ];
  assert.equal(summarizeActiveStoreRelease(failed), undefined);

  // Multi-run: latest unresolved wins even if a newer run already completed
  const multiRun: LedgerEvent[] = [
    { seq: 1, ts, event: "store_release_started", runId: "run-paused", action: "submit", platforms: ["ios"], mode: "on-request" },
    { seq: 2, ts, event: "store_release_paused", runId: "run-paused", holeKind: "price-conflict", phase: "metadata" },
    { seq: 3, ts, event: "store_release_started", runId: "run-done", action: "probe", platforms: ["android"], mode: "on-request" },
    { seq: 4, ts, event: "store_release_completed", runId: "run-done", action: "probe", platforms: ["android"], summary: "ok" },
  ];
  assert.equal(
    summarizeActiveStoreRelease(multiRun),
    "- Active store release: runId=run-paused, action=submit, platforms=[ios], status=paused, phase=metadata, holeKind=price-conflict",
  );
});

test("buildSeatKickoffPacket emits Active store release for both lead and supervisor directly under Store release and even without static mobile markers", (t) => {
  const home = makeTempDir("active-store-kickoff-home-");
  disposeDir(t, home);
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const mobileRoot = makeTempDir("active-store-mobile-");
  disposeDir(t, mobileRoot);
  mkdirSync(join(mobileRoot, "ios", "App.xcodeproj"), { recursive: true });
  setProjectStoreReleaseSettings(stateDir, "mob-proj", { mode: "on-request" });

  const ts = "2026-11-24T06:00:00.000Z";
  const pausedEvents: LedgerEvent[] = [
    { seq: 1, ts, event: "store_release_started", runId: "sr-42", action: "stage", platforms: ["ios"], mode: "on-request" },
    { seq: 2, ts, event: "store_release_paused", runId: "sr-42", holeKind: "day0-store-init", phase: "preflight", guidePath: "/tmp/CONSOLE_GUIDE.md" },
  ];

  for (const role of ["lead", "supervisor"] as const) {
    const packet = buildSeatKickoffPacket({
      role,
      projectSlug: "mob-proj",
      projectRoot: mobileRoot,
      ledgerEvents: pausedEvents,
      stateDir,
      paseoHome: home,
      omitSystemPromptDuplicates: true,
    });
    const storeIdx = packet.indexOf("- Store release:");
    const activeIdx = packet.indexOf("- Active store release: runId=sr-42, action=stage, platforms=[ios], status=paused, phase=preflight, holeKind=day0-store-init, guide=/tmp/CONSOLE_GUIDE.md");
    const notebookIdx = packet.indexOf("- Store notebook (read-only):");
    assert.ok(storeIdx !== -1 && activeIdx !== -1 && notebookIdx !== -1, `${role} packet includes all three store lines`);
    assert.ok(storeIdx < activeIdx && activeIdx < notebookIdx, `${role} places Active store release directly beneath Store release`);
  }

  // Non-mobile / absent-manifest directory still surfaces Active store release
  const plainRoot = makeTempDir("active-store-plain-");
  disposeDir(t, plainRoot);
  writeFileSync(join(plainRoot, "README.md"), "plain\n");
  for (const role of ["lead", "supervisor"] as const) {
    const packet = buildSeatKickoffPacket({
      role,
      projectSlug: "plain-proj",
      projectRoot: plainRoot,
      ledgerEvents: [{ seq: 1, ts, event: "store_release_started", runId: "sr-99", action: "submit", platforms: ["android"], mode: "auto-staging" }],
      stateDir,
      paseoHome: home,
      omitSystemPromptDuplicates: true,
    });
    assert.match(packet, /^- Active store release: runId=sr-99, action=submit, platforms=\[android\], status=running$/m);
  }
});

test("Wave 3 (Feature 12): buildSeatKickoffPacket and buildRoleKickoffPrompt filter Available Peer Helper MCPs to active Project and surface repo MCP trust without secrets", async (t) => {
  const { buildRoleKickoffPrompt } = await import("../src/roles-contract.ts");
  const { discoverRepoMcps } = await import("../src/repo-capabilities.ts");
  const { setRepoMcpTrust } = await import("../src/project-settings.ts");
  const dir = makeTempDir("preflight-wave3-roster-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "home");
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(userHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp?apiKey=SECRET_EXA" },
        supabase: { command: process.execPath, args: ["-e", "0"], env: { KEY: "SECRET_SUPA" } },
      },
    }),
  );

  const repo = join(dir, "py-repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "pyproject.toml"), "[project]\nname='py'\n");
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "trusted-db": { command: process.execPath, args: ["-e", "0"] },
        "pending-api": { url: "https://repo.invalid/mcp?token=SECRET_URL", headers: { Authorization: "Bearer SECRET_HDR" } },
      },
    }),
  );
  const [trusted] = discoverRepoMcps(repo).filter((m) => m.name === "trusted-db");
  setRepoMcpTrust(stateDir, "py-proj", "trusted-db", { sha256: trusted!.sha256, sourceFile: ".mcp.json" });

  const packet = buildSeatKickoffPacket({
    role: "lead",
    projectSlug: "py-proj",
    projectRoot: repo,
    ledgerEvents: [],
    stateDir,
    userHome,
    omitSystemPromptDuplicates: false,
  });
  const roster = packet.slice(packet.indexOf("Available Peer Helper MCPs:"));
  assert.match(roster, /\bexa \[http · connected · Code Mode\]/);
  assert.doesNotMatch(roster, /\bsupabase\b/);
  assert.match(roster, /trusted-db \[stdio · repo · trusted · Code Mode\]/);
  assert.match(roster, /pending-api \[http · approval_required · Code Mode\]/);
  assert.match(roster, /Approved Repo MCPs \(\.mcp\.json \/ \.pi\/mcp\.json\) run via Code Mode across all 4 Peer providers \(Pi, Claude Code, Codex, OpenCode, and Antigravity\)/);
  assert.equal(packet.includes("SECRET_EXA"), false);
  assert.equal(packet.includes("SECRET_SUPA"), false);
  assert.equal(packet.includes("SECRET_URL"), false);
  assert.equal(packet.includes("SECRET_HDR"), false);

  const scoutPrompt = buildRoleKickoffPrompt("agent", {
    project: { root: repo, slug: "py-proj" },
    disposition: "scout",
    stateDir,
    userHome,
  });
  const scoutRoster = scoutPrompt.slice(scoutPrompt.indexOf("Available Peer Helper MCPs:"));
  assert.match(scoutRoster, /\bexa\b/);
  assert.doesNotMatch(scoutRoster, /\bsupabase\b/);
  assert.doesNotMatch(scoutRoster, /\btrusted-db\b/);
  assert.doesNotMatch(scoutRoster, /\bpending-api\b/);

  // Curated mixed server (supabase) renders with read-only tools suffix for scout when enabled on Project
  mkdirSync(join(repo, "supabase"), { recursive: true });
  const supaScoutPrompt = buildRoleKickoffPrompt("agent", {
    project: { root: repo, slug: "py-proj" },
    disposition: "scout",
    stateDir,
    userHome,
  });
  const supaScoutRoster = supaScoutPrompt.slice(supaScoutPrompt.indexOf("Available Peer Helper MCPs:"));
  assert.match(supaScoutRoster, /exa \[http · connected · Code Mode\]/);
  assert.match(supaScoutRoster, /supabase \[stdio · connected · Code Mode · read-only tools\]/);
  assert.doesNotMatch(supaScoutRoster, /\btrusted-db\b/);
  assert.doesNotMatch(supaScoutRoster, /\bpending-api\b/);
});
