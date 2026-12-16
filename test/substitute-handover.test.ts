import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACTIVE_DIRECTIVE_MAX_BYTES,
  aggregateActiveDirective,
  elideDirectiveMiddle,
  enqueueLeadMail,
  readMailboxEvents,
  type LeadMailboxEvent,
} from "../src/mailbox.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { projectStateDir, resolveProject, writeProjectRegistration } from "../plugin/server/core/project.ts";
import { productHandoffPath, productMailboxPath, writeProductRegistration } from "../plugin/server/core/products.ts";
import { hasPluginArchiveMarker } from "../plugin/server/core/revivable-seats.ts";
import { prepareTaskWorktree } from "../plugin/server/core/workspace.ts";
import { renderHandoffFile } from "../plugin/server/handoff-text.ts";
import { createPeerHandoffRuntime } from "../plugin/server/peer-handoff.ts";
import { snapshotSupervisorSubstituteHandover, SUPERVISOR_HANDOFF_MAX_BYTES } from "../plugin/server/supervisor-handoff.ts";
import {
  buildSubstituteHandover,
  DEFAULT_TIMELINE_ENTRIES,
  extractCleanTimelineText,
  extractPriorHandoverBody,
  MIN_TIMELINE_ENTRIES,
  readPriorHandoverExcerpt,
} from "../plugin/server/substitute-handover.ts";
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

function mailEvt(
  seq: number,
  ts: string,
  rest: Partial<Extract<LeadMailboxEvent, { type: "mail_queued" }>> & { text: string; from: "supervisor" | "lead" | "owner" | "peer" | "system"; kind: "directive" | "verdict" | "needs_human" | "peer_challenge" | "report" },
): LeadMailboxEvent {
  return {
    seq,
    ts,
    type: "mail_queued",
    mailId: `m-${seq}`,
    ...rest,
  };
}

test("aggregateActiveDirective aggregates Supervisor->Lead directives after latest report across standalone and Product mailboxes", (t) => {
  const dir = makeTempDir("active-directive-");
  disposeDir(t, dir);

  // 1. Standalone: directives before latest lead_report_to_supervisor are excluded;
  // both `to: undefined` and `to: "lead"` directives after the report are aggregated in order with Contract Handoff Digest.
  const standaloneEvents: LeadMailboxEvent[] = [
    mailEvt(1, "2026-12-16T01:00:00.000Z", {
      from: "supervisor",
      kind: "directive",
      text: "Old wave 1 directive — already reported",
    }),
    mailEvt(2, "2026-12-16T01:10:00.000Z", {
      to: "supervisor",
      from: "lead",
      kind: "report",
      text: "Wave 1 complete",
    }),
    mailEvt(3, "2026-12-16T01:15:00.000Z", {
      from: "supervisor",
      kind: "directive",
      text: "## Contract Handoff Digest (backend@abc1234)\n- Contract: ship auth\n\n## Goal\nImplement Wave 2 endpoints.",
    }),
    mailEvt(4, "2026-12-16T01:16:00.000Z", {
      to: "lead",
      from: "owner",
      kind: "directive",
      text: "Owner note ignored by Supervisor->Lead aggregation",
    }),
    mailEvt(5, "2026-12-16T01:17:00.000Z", {
      to: "lead",
      from: "peer",
      kind: "verdict",
      text: "Peer verdict ignored",
    }),
    mailEvt(6, "2026-12-16T01:20:00.000Z", {
      to: "lead",
      from: "supervisor",
      kind: "directive",
      text: "Addendum: verify E2E smoke before reporting.",
    }),
  ];

  const active = aggregateActiveDirective(standaloneEvents);
  assert.equal(
    active,
    [
      "## Contract Handoff Digest (backend@abc1234)\n- Contract: ship auth\n\n## Goal\nImplement Wave 2 endpoints.",
      "Addendum: verify E2E smoke before reporting.",
    ].join("\n\n---\n\n"),
  );

  // 2. Returns null once a newer lead_report_to_supervisor lands, or on empty mailbox (Rotate seats / Project reset)
  const afterReport: LeadMailboxEvent[] = [
    ...standaloneEvents,
    mailEvt(7, "2026-12-16T01:25:00.000Z", {
      to: "supervisor",
      from: "lead",
      kind: "report",
      text: "Wave 2 complete",
    }),
  ];
  assert.equal(aggregateActiveDirective(afterReport), null);
  assert.equal(aggregateActiveDirective([]), null);

  // 3. Product member: <productDir>/supervisor-mailbox.jsonl holds lead_report_to_supervisor with independent seqs
  const projectMailbox = join(projectStateDir(dir, "repo-b"), "mailbox.jsonl");
  const prodMailbox = productMailboxPath(dir, "prod-suite");
  enqueueLeadMail(projectMailbox, { from: "supervisor", kind: "directive", text: "Directive 1 for repo-b" });
  const projectEvents = readMailboxEvents(projectMailbox);
  // Simulate Product report written later in supervisor-mailbox.jsonl (seq=1 in its own file!)
  // and another project's report that must NOT clear repo-b's directives.
  const newerReportTs = new Date(Date.parse(projectEvents[0]!.ts) + 10_000).toISOString();
  const olderReportTs = new Date(Date.parse(projectEvents[0]!.ts) - 10_000).toISOString();
  const productEventsFromOtherOnly: LeadMailboxEvent[] = [
    mailEvt(1, newerReportTs, {
      to: "supervisor",
      from: "lead",
      kind: "report",
      fromProject: "repo-a",
      text: "repo-a reported",
    }),
    mailEvt(2, olderReportTs, {
      to: "supervisor",
      from: "lead",
      kind: "report",
      fromProject: "repo-b",
      text: "repo-b older report",
    }),
  ];
  assert.equal(
    aggregateActiveDirective(projectEvents, { productMailboxEvents: productEventsFromOtherOnly, projectSlug: "repo-b" }),
    "Directive 1 for repo-b",
  );

  // Once repo-b itself writes a newer report to <productDir>/supervisor-mailbox.jsonl, active directive becomes null
  enqueueLeadMail(prodMailbox, {
    to: "supervisor",
    from: "lead",
    kind: "report",
    fromProject: "repo-b",
    text: "repo-b completed directive 1",
  });
  // Ensure timestamp on prodMailbox event is strictly newer than projectEvents[0].ts
  const prodEvents = readMailboxEvents(prodMailbox).map((evt) => ({ ...evt, ts: newerReportTs }));
  assert.equal(
    aggregateActiveDirective(projectEvents, { productMailboxEvents: prodEvents, projectSlug: "repo-b" }),
    null,
  );
});

test("elideDirectiveMiddle keeps <= 2,560 UTF-8 bytes, preserves Goal head & Verification/E2E/Checkpoint tail, and handles multi-byte UTF-8 safely", () => {
  assert.equal(ACTIVE_DIRECTIVE_MAX_BYTES, 2560);
  const short = "## Goal\nSmall directive.\n## Verification\nRun tests.";
  assert.equal(elideDirectiveMiddle(short), short);

  const head = "## Goal & Scope\nImplement revivable seat store and lineage tracking.\nConstraints: preserve backward compatibility.\n";
  const middle = Array.from({ length: 120 }, (_, i) => `Detail line ${i}: 🧪 日本語 đ → payload padding for middle section`).join("\n");
  const tail = "\n## Verification & E2E Checkpoint\nStop condition: run npm run check and verify E2E green.";
  const huge = `${head}${middle}${tail}`;
  assert.ok(Buffer.byteLength(huge, "utf8") > ACTIVE_DIRECTIVE_MAX_BYTES);

  const elided = elideDirectiveMiddle(huge);
  assert.ok(Buffer.byteLength(elided, "utf8") <= ACTIVE_DIRECTIVE_MAX_BYTES);
  assert.ok(elided.includes("\n… [middle elided] …\n"), "exact separator preserved");
  assert.ok(elided.startsWith("## Goal & Scope\nImplement revivable seat store"), "opening Goal/Scope preserved");
  assert.ok(elided.endsWith("Stop condition: run npm run check and verify E2E green."), "closing Verification/Checkpoint preserved");
  assert.equal(elided.includes("\uFFFD"), false, "no UTF-8 replacement character");
  assert.equal(Buffer.from(elided, "utf8").toString("utf8"), elided, "no broken surrogate pairs");

  // Pure multi-byte emoji stream (4-byte surrogate pairs)
  const emojiStream = "🚀GoalStart ".repeat(10) + "🧪".repeat(800) + " CheckpointEnd🏁".repeat(10);
  const elidedEmoji = elideDirectiveMiddle(emojiStream, 2560);
  assert.ok(Buffer.byteLength(elidedEmoji, "utf8") <= 2560);
  assert.ok(elidedEmoji.includes("\n… [middle elided] …\n"));
  assert.ok(elidedEmoji.startsWith("🚀GoalStart"));
  assert.ok(elidedEmoji.endsWith("CheckpointEnd🏁"));
  assert.equal(elidedEmoji.includes("\uFFFD"), false);
  assert.equal(Buffer.from(elidedEmoji, "utf8").toString("utf8"), elidedEmoji);
});

test("extractCleanTimelineText defaults to 20 entries (16–20) and strips tool blobs & extraction prompt echoes", () => {
  assert.equal(MIN_TIMELINE_ENTRIES, 16);
  assert.equal(DEFAULT_TIMELINE_ENTRIES, 20);

  const entries: unknown[] = [];
  for (let i = 1; i <= 25; i += 1) {
    entries.push({ type: "tool_call", text: `ignored tool blob ${i}` });
    entries.push({
      item: {
        type: i % 2 === 1 ? "user_message" : "assistant_message",
        text: `Clean message #${i}`,
      },
    });
  }
  entries.push({
    type: "assistant_message",
    text: "# Lead handoff extraction — Project demo\nPut the entire Markdown handoff directly in your final assistant message",
  });

  const clean = extractCleanTimelineText(entries);
  const blocks = clean.split("\n\n");
  assert.equal(blocks.length, 20);
  assert.equal(blocks[0], "Assistant: Clean message #6");
  assert.equal(blocks[19], "User: Clean message #25");
  assert.equal(clean.includes("ignored tool blob"), false);
  assert.equal(clean.includes("Lead handoff extraction"), false);
});

test("buildSubstituteHandover enforces priority ordering (Active Directive -> Prior Handover -> evidence -> Recent timeline trimmed oldest-first) within 8KB / 4KB / 12KB", () => {
  const activeDirective = "## Goal\nPreserve this active directive.\n\n## Verification\nRun full gate.";
  const priorHandover = "1. Current Wave\n[verified] Prior extracted findings must survive.\n\n5. Key Technical Findings\nKeep schema stable.";
  const verboseTimeline = Array.from(
    { length: 20 },
    (_, i) => `${i % 2 === 0 ? "User" : "Assistant"}: Turn ${i + 1} ${"timeline noise ".repeat(35)}`,
  ).join("\n\n");

  const leadDoc = buildSubstituteHandover({
    digest: "seq 1 contract_set T-01",
    notebook: "Project notes",
    git: "Branch: main\nHEAD: abc1234\nDirty files:\nM src/a.ts",
    tasks: "T-01: open; Attempts: 1",
    timeline: verboseTimeline,
    activeDirective,
    priorHandover,
    maxBytes: 8 * 1024,
    omitKickoffDuplicates: true,
  });
  assert.ok(Buffer.byteLength(leadDoc, "utf8") <= 8 * 1024);
  const idxDirective = leadDoc.indexOf("## Active Directive");
  const idxPrior = leadDoc.indexOf("## Prior Handover");
  const idxDirty = leadDoc.indexOf("## Dirty worktree delta");
  const idxTasks = leadDoc.indexOf("## Open Tasks");
  const idxTimeline = leadDoc.indexOf("## Recent timeline");
  assert.ok(idxDirective > 0 && idxPrior > idxDirective && idxDirty > idxPrior && idxTasks > idxDirty && idxTimeline > idxTasks);
  assert.ok(leadDoc.includes("Preserve this active directive."));
  assert.ok(leadDoc.includes("Prior extracted findings must survive."));
  // Oldest timeline entries trimmed first while newest Turn 20 survives
  assert.equal(leadDoc.includes("Turn 1 "), false);
  assert.ok(leadDoc.includes("Turn 20 "));

  // Supervisor 4 KB ceiling (no Active Directive)
  const supDoc = buildSubstituteHandover({
    digest: "seq 1",
    notebook: "Notebook",
    git: "Branch: main\nDirty files:\n(clean)",
    tasks: "T-01: open",
    timeline: verboseTimeline,
    priorHandover: "1. Owner Goals\n[verified] Keep 4 KB ceiling.",
    maxBytes: 4 * 1024,
    omitKickoffDuplicates: true,
  });
  assert.ok(Buffer.byteLength(supDoc, "utf8") <= 4 * 1024);
  assert.equal(supDoc.includes("## Active Directive"), false);
  assert.ok(supDoc.includes("## Prior Handover"));
  assert.ok(supDoc.includes("Keep 4 KB ceiling."));
  assert.ok(supDoc.includes("Turn 20 "));

  // Peer 12 KB ceiling (omitKickoffDuplicates false, notebook omitted when undefined)
  const peerDoc = buildSubstituteHandover({
    digest: "seq 1 claim_reported",
    git: "Branch: factory/T-01\nHEAD: def5678\nDirty files:\nM src/x.ts",
    tasks: "T-01: open",
    timeline: verboseTimeline,
    priorHandover: "1. Remaining Requirements\n[verified] Finish T-01.",
    maxBytes: 12 * 1024,
  });
  assert.ok(Buffer.byteLength(peerDoc, "utf8") <= 12 * 1024);
  assert.equal(peerDoc.includes("## Project notebook"), false);
  assert.ok(peerDoc.includes("## Prior Handover"));
  assert.ok(peerDoc.includes("Finish T-01."));
});

test("extractPriorHandoverBody & readPriorHandoverExcerpt unwrap repeated archives without recursive scaffolding duplication", (t) => {
  const dir = makeTempDir("prior-handover-");
  disposeDir(t, dir);

  const originalExtracted = [
    "1. Current Wave",
    "[verified] Implemented revivable store.",
    "",
    "4. Read-First Files",
    "src/revivable-seats.ts:1",
  ].join("\n");

  const firstSubstitute = buildSubstituteHandover({
    digest: "seq 1",
    git: "Branch: main\nDirty files:\nM a.ts",
    tasks: "T-01: open",
    timeline: "Assistant: Old turn",
    activeDirective: "Wave 1 directive",
    priorHandover: originalExtracted,
    maxBytes: 8 * 1024,
    omitKickoffDuplicates: true,
  });
  const withHeader = renderHandoffFile(firstSubstitute, {
    leadId: "lead-1",
    writtenAt: "2026-12-16T08:00:00.000Z",
  });

  // Unwrapping extracts only the substantive prior handover prose, dropping outer scaffolding
  const unwrapped1 = extractPriorHandoverBody(withHeader);
  assert.equal(unwrapped1, originalExtracted);

  // Feed through a second archive cycle via readPriorHandoverExcerpt
  const mdPath = join(dir, "lead-handoff.md");
  const jsonPath = join(dir, "lead-handoff-extraction.json");
  writeFileSync(mdPath, withHeader);
  assert.equal(readPriorHandoverExcerpt([mdPath, jsonPath]), originalExtracted);

  const secondSubstitute = buildSubstituteHandover({
    digest: "seq 2",
    git: "Branch: main\nDirty files:\nM b.ts",
    tasks: "T-01: open",
    timeline: "Assistant: Newer turn",
    activeDirective: "Wave 2 directive",
    priorHandover: readPriorHandoverExcerpt([mdPath, jsonPath]),
    maxBytes: 8 * 1024,
    omitKickoffDuplicates: true,
  });
  // Exactly one outer "# Plugin-built handover" and one "## Active Directive"
  assert.equal(secondSubstitute.match(/^# Plugin-built handover$/gm)?.length, 1);
  assert.equal(secondSubstitute.match(/^## Prior Handover$/gm)?.length, 1);
  assert.ok(secondSubstitute.includes("Implemented revivable store."));
  assert.equal(secondSubstitute.includes("Wave 1 directive"), false, "stale scaffolding directive is unwrapped");

  // Falls back to -extraction.json .prior when .md is absent or holds only a refusal
  writeFileSync(mdPath, "I cannot write the handoff right now.\nPermission denied.");
  writeFileSync(jsonPath, JSON.stringify({ prior: originalExtracted }));
  assert.equal(readPriorHandoverExcerpt([mdPath, jsonPath]), originalExtracted);

  // snapshotSupervisorSubstituteHandover preserves prior handover for standalone & product
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "hi\n");
  gitCommitAll(root);
  const supMd = join(projectStateDir(dir, "proj-sup"), "supervisor-handoff.md");
  mkdirSync(join(supMd, ".."), { recursive: true });
  writeFileSync(supMd, "1. Owner Goals & Active Constraints\n[verified] Ship ADR 0090 cleanly.\n5. Next Action / Resume Cue\nReview T1.");
  const snap = snapshotSupervisorSubstituteHandover({
    stateDir: dir,
    projectSlug: "proj-sup",
    root,
    digest: "seq 1",
    tasks: "T-01: open",
    timelineEntries: [{ type: "assistant_message", text: "Waiting on Lead." }],
  });
  assert.ok(Buffer.byteLength(snap.text, "utf8") <= SUPERVISOR_HANDOFF_MAX_BYTES);
  assert.ok(snap.text.includes("Ship ADR 0090 cleanly."));

  // Product supervisor snapshot writes to productHandoffPath
  writeProjectRegistration(dir, "proj-sup", { root });
  writeProductRegistration(dir, {
    schemaVersion: 1,
    slug: "prod-1",
    name: "Prod 1",
    primaryProject: "proj-sup",
    topologyRevision: 1,
    members: [{ slug: "proj-sup", dependsOn: [], contractPaths: [], contractPolicy: "read-only" }],
    createdAt: "2026-12-16T08:00:00.000Z",
    updatedAt: "2026-12-16T08:00:00.000Z",
  });
  writeFileSync(productHandoffPath(dir, "prod-1"), snap.text);
  const prodSnap = snapshotSupervisorSubstituteHandover({
    stateDir: dir,
    projectSlug: "proj-sup",
    productSlug: "prod-1",
    root,
    digest: "seq 2",
    tasks: "T-01: open",
    timelineEntries: [{ type: "assistant_message", text: "Product turn." }],
  });
  assert.equal(prodSnap.handoffPath, productHandoffPath(dir, "prod-1"));
  assert.ok(Buffer.byteLength(prodSnap.text, "utf8") <= SUPERVISOR_HANDOFF_MAX_BYTES);
  assert.ok(prodSnap.text.includes("Ship ADR 0090 cleanly."));
  assert.equal(prodSnap.text.match(/^# Plugin-built handover$/gm)?.length, 1);
});

test("peer-handoff.ts marks/clears plugin archive markers around outgoing Peer .archive() and omits Project notebook on substitute handover", async (t) => {
  const dir = makeTempDir("peer-handoff-sub-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "init\n");
  gitCommitAll(root);
  const resolved = resolveProject(root);
  assert.ok(resolved.ok);
  const slug = resolved.slug;

  const factory = createFactory({ stateDir });
  writeProjectRegistration(stateDir, slug, { root, lead: "lead-1", supervisor: "sup-1" });
  factory.setContract({ task: "T-01", workspace: root, gate: "true", description: "Peer handover test" });
  const wt = prepareTaskWorktree({ stateDir, workspace: root, task: "T-01" });
  assert.ok(wt.ok);
  factory.requestSpawn({ task: "T-01", provider: "pi/zai/glm-5.3", arity: 1, worktree: wt.path });

  // Seed a prior peer-handoff-T-01.md dated slightly before now so readPriorHandoverExcerpt picks it up
  const peerHandoffMd = join(projectStateDir(stateDir, slug), "peer-handoff-T-01.md");
  mkdirSync(join(peerHandoffMd, ".."), { recursive: true });
  writeFileSync(
    peerHandoffMd,
    "1. Remaining Requirements & Failing Checks\n[verified] Prior peer note must survive.\n\n4. Completed & Verified Slice\nDone part 1.",
  );
  const past = new Date(Date.now() - 5_000);
  utimesSync(peerHandoffMd, past, past);

  const peerAgent: SurfaceAgentSnapshot = {
    id: "peer-out-1",
    provider: "pi/zai/glm-5.3",
    title: "Peer · T-01",
    status: "idle",
    model: "glm-5.3",
    labels: { seat: "agent", project: slug, task: "T-01" },
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    updatedAt: "",
    cwd: wt.path,
    lastUsage: null,
  };
  const agents: SurfaceAgentSnapshot[] = [peerAgent];
  let failArchive = true;
  const markedCalls: string[] = [];
  const clearedCalls: string[] = [];
  let sawMarkerDuringArchive = false;

  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async (opts) => ({
        entries: agents
          .filter((a) => opts?.filter?.includeArchived || a.archivedAt === null)
          .map((agent) => ({ agent })),
      }),
      create: async (opts) => {
        const id = "peer-succ-1";
        agents.push({
          ...peerAgent,
          id,
          provider: opts.config.provider,
          labels: opts.labels,
          status: "running",
          archivedAt: null,
        });
        return { id };
      },
      ref: (id) => ({
        send: async () => {},
        archive: async () => {
          sawMarkerDuringArchive = hasPluginArchiveMarker(stateDir, id) && markedCalls.includes(id);
          if (failArchive) throw new Error("archive boom");
          const a = agents.find((x) => x.id === id);
          if (a) a.archivedAt = "2026-12-16T08:10:00.000Z";
          return { archivedAt: "2026-12-16T08:10:00.000Z" };
        },
        timeline: {
          refetch: async () => ({
            entries: [{ type: "assistant_message", text: "Worked on T-01 step 2." }],
          }),
        },
      }),
    },
    providers: { listAvailable: async () => ({ providers: [] }), listModels: async () => ({ models: [] }) },
  };

  const runtime = createPeerHandoffRuntime({
    factory,
    stateDir,
    daemon: () => daemon,
    stopAgent: async () => ({ ok: true }),
    timeoutMs: 10_000,
    readTokens: () => ({ usedTokens: 1_000, maxTokens: 200_000 }),
    markPluginArchive: (id) => markedCalls.push(id),
    clearPluginArchive: (id) => clearedCalls.push(id),
    queueBlocked: () => {},
    wake: async () => {},
    log: () => {},
  });
  t.after(() => runtime.stop());

  // 1. First replaceNow: archive throws -> clearPluginArchive and disk marker cleared
  await runtime.handoff({ slug, seat: "peer:T-01", action: "replaceNow" });
  assert.equal(sawMarkerDuringArchive, true, "marker set BEFORE .archive() is invoked");
  assert.deepEqual(markedCalls, ["peer-out-1"]);
  assert.deepEqual(clearedCalls, ["peer-out-1"]);
  assert.equal(hasPluginArchiveMarker(stateDir, "peer-out-1"), false, "disk marker cleared on archive error");

  // Check written substitute peer-handoff-T-01.md: <= 12 KB, prior preserved, Project notebook omitted
  const substituteText = readFileSync(peerHandoffMd, "utf8");
  assert.ok(Buffer.byteLength(substituteText, "utf8") <= 12 * 1024);
  assert.equal(substituteText.includes("## Project notebook"), false, "Project notebook must be omitted on Peer");
  assert.ok(substituteText.includes("## Prior Handover"));
  assert.ok(substituteText.includes("Prior peer note must survive."));
  assert.ok(substituteText.includes("Worked on T-01 step 2."));

  // 2. Retry retiring phase via observeProject when archive succeeds -> marker stays set for agent.archive.after to consume
  failArchive = false;
  await runtime.observeProject(slug, root);
  assert.equal(hasPluginArchiveMarker(stateDir, "peer-out-1"), true, "disk marker remains set after successful .archive()");
});
