import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  capHandoffText,
  EXTRACTION_PROMPT_ECHO_RE,
  isExtractionPromptEcho,
  normalizeHandoffPaths,
  validHandoffText,
} from "../plugin/server/handoff-text.ts";
import { renderPeerHandoffExtractionPrompt } from "../plugin/server/peer-handoff.ts";
import { renderHandoffExtractionPrompt } from "../plugin/server/lead-mailbox.ts";
import { renderSupervisorHandoffExtractionPrompt } from "../plugin/server/supervisor-handoff.ts";
import { extractCleanTimelineText } from "../plugin/server/substitute-handover.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

test("normalizeHandoffPaths strips nested worktree and projectRoot prefixes longest-first and preserves external URLs and symbols", () => {
  const projectRoot = "/Users/dev/repos/app";
  const worktree = "/Users/dev/repos/app/.paseo/worktrees/T-04";
  const input = [
    `- [handler.ts](file://${worktree}/src/handler.ts:42)`,
    `- [${worktree}/src/other.ts](file://${worktree}/src/other.ts)`,
    `- [file://${projectRoot}/docs/spec.md](file://${projectRoot}/docs/spec.md)`,
    `- bare file url: file://${worktree}/test/handler.test.ts#L10`,
    `- bare worktree path: \`${worktree}/src/util.ts:12\``,
    `- bare root path: ${projectRoot}/package.json`,
    `- external link: [RFC](https://example.com${projectRoot}/src/ignored.ts)`,
    `- unrelated file url: file:///other/workspace/src/stay.ts`,
    `- relative path: src/already-relative.ts:7`,
    "- symbols: `lead_merge`, `agent_claim`, `supervisor_dispatch_lead`, `lead_update_notebook`",
  ].join("\n");

  const normalized = normalizeHandoffPaths(input, [projectRoot, `${worktree}/`, ""]);

  assert.ok(normalized.includes("- [handler.ts](src/handler.ts:42)"));
  assert.ok(normalized.includes("- [src/other.ts](src/other.ts)"));
  assert.ok(normalized.includes("- [docs/spec.md](docs/spec.md)"));
  assert.ok(normalized.includes("- bare file url: test/handler.test.ts#L10"));
  assert.ok(normalized.includes("- bare worktree path: `src/util.ts:12`"));
  assert.ok(normalized.includes("- bare root path: package.json"));
  assert.ok(normalized.includes(`- external link: [RFC](https://example.com${projectRoot}/src/ignored.ts)`));
  assert.ok(normalized.includes("- unrelated file url: file:///other/workspace/src/stay.ts"));
  assert.ok(normalized.includes("- relative path: src/already-relative.ts:7"));
  assert.ok(normalized.includes("`lead_merge`, `agent_claim`, `supervisor_dispatch_lead`, `lead_update_notebook`"));
  assert.equal(normalized.includes(worktree), false);
  assert.equal(normalized.includes(`file://${projectRoot}`), false);
  assert.equal(normalizeHandoffPaths(normalized, [projectRoot, worktree]), normalized, "idempotent");
});

test("normalizeHandoffPaths handles backslash separators, trailing slashes, and realpath aliases", (t) => {
  const dir = makeTempDir("handoff-norm-");
  disposeDir(t, dir);
  const wt = join(dir, "wt");
  mkdirSync(wt, { recursive: true });

  const winRoot = "C:\\Users\\dev\\repo\\";
  const winInput = [
    `[C:\\Users\\dev\\repo\\src\\main.ts](file:///C:/Users/dev/repo/src/main.ts)`,
    `file://C:\\Users\\dev\\repo\\lib\\helper.ts`,
    `C:\\Users\\dev\\repo\\test\\unit.test.ts`,
  ].join("\n");
  const winOut = normalizeHandoffPaths(winInput, [winRoot]);
  assert.equal(
    winOut,
    [
      "[src/main.ts](src/main.ts)",
      "lib/helper.ts",
      "test/unit.test.ts",
    ].join("\n"),
  );

  const realInput = `Inspect ${wt}/src/a.ts and file://${wt}/src/b.ts`;
  assert.equal(normalizeHandoffPaths(realInput, [wt]), "Inspect src/a.ts and src/b.ts");
  assert.equal(normalizeHandoffPaths("untouched text", ["/", ""]), "untouched text");
});

test("capHandoffText returns within-cap text unchanged and trims multi-section Markdown bottom-up with reserved floors", () => {
  const small = "# 1. Remaining\nSmall body\n\n# 2. Read-First Files\nsrc/a.ts:1";
  assert.equal(capHandoffText(small, 4096), small);

  // Oversized Section 4 should be trimmed before Sections 1-3, while preserving its reserved floor.
  const sec1 = "# 1. Remaining Requirements & Failing Checks\n" + Array.from({ length: 10 }, (_, i) => `- Check ${i}: failing on edge case`).join("\n");
  const sec2 = "# 2. Dead Ends & Do-Not-Retry\n- Tried patching X directly; failed typecheck.";
  const sec3 = "# 3. Read-First Files for Successor\n- src/core.ts:42\n- test/core.test.ts:12";
  const sec4 = "# 4. Completed & Verified Slice\n" + Array.from({ length: 200 }, (_, i) => `- Completed item ${i}: verified unit behavior cleanly`).join("\n");
  const doc = [sec1, sec2, sec3, sec4].join("\n\n");

  const capped = capHandoffText(doc, 2048);
  assert.ok(Buffer.byteLength(capped, "utf8") <= 2048);
  assert.ok(capped.includes(sec1), "Section 1 is preserved completely");
  assert.ok(capped.includes(sec2), "Section 2 is preserved completely");
  assert.ok(capped.includes(sec3), "Section 3 is preserved completely");
  assert.ok(capped.includes("# 4. Completed & Verified Slice"), "Section 4 heading survives");
  assert.match(capped, /\.\.\.\[truncated\]/);

  // Oversized Section 1 must still leave reserved floors on trailing Sections 2-4.
  const hugeSec1 = "# 1. Remaining Requirements & Failing Checks\n" + Array.from({ length: 180 }, (_, i) => `- Pending item ${i}: detailed failure trace`).join("\n");
  const smallSec2 = "# 2. Dead Ends & Do-Not-Retry\n- Do not retry approach A: ENOENT.";
  const smallSec3 = "# 3. Read-First Files for Successor\n- src/app.ts:10";
  const medSec4 = "# 4. Completed & Verified Slice\n" + Array.from({ length: 40 }, (_, i) => `- Verified slice ${i}: ok`).join("\n");
  const bigTopDoc = [hugeSec1, smallSec2, smallSec3, medSec4].join("\n\n");

  const cappedTop = capHandoffText(bigTopDoc, 2048);
  assert.ok(Buffer.byteLength(cappedTop, "utf8") <= 2048);
  assert.ok(cappedTop.includes("# 1. Remaining Requirements & Failing Checks"));
  assert.ok(cappedTop.includes(smallSec2), "Section 2 <= floor is never wiped");
  assert.ok(cappedTop.includes(smallSec3), "Section 3 <= floor is never wiped");
  assert.ok(cappedTop.includes("# 4. Completed & Verified Slice"), "Section 4 keeps its reserved floor");
});

test("capHandoffText handles preamble, plain-prose fallback, tiny maxBytes, and multi-byte UTF-8 safely", () => {
  const withPreamble = [
    "Intro note line 1\nIntro note line 2",
    "## Ledger digest\n" + Array.from({ length: 20 }, (_, i) => `seq ${i} event`).join("\n"),
    "## Recent timeline\n" + Array.from({ length: 80 }, (_, i) => `Assistant: turn ${i} output`).join("\n"),
  ].join("\n\n");
  const cappedPreamble = capHandoffText(withPreamble, 1024);
  assert.ok(Buffer.byteLength(cappedPreamble, "utf8") <= 1024);
  assert.ok(cappedPreamble.includes("Intro note line 1"));
  assert.ok(cappedPreamble.includes("## Ledger digest"));
  assert.ok(cappedPreamble.includes("## Recent timeline"));

  const plainProse = Array.from({ length: 60 }, (_, i) => `Plain line ${i} 🧪 đ →`).join("\n");
  const cappedPlain = capHandoffText(plainProse, 300);
  assert.ok(Buffer.byteLength(cappedPlain, "utf8") <= 300);
  assert.equal(cappedPlain.includes("\uFFFD"), false);
  assert.match(cappedPlain, /\n\.\.\.\[truncated\]$/);

  const oneSectionUnicode = "# Peer reply\n" + "Verified 🧪 đ\n".repeat(400);
  const cappedOne = capHandoffText(oneSectionUnicode, 1024);
  assert.ok(Buffer.byteLength(cappedOne, "utf8") <= 1024);
  assert.equal(cappedOne.includes("\uFFFD"), false);
  assert.match(cappedOne, /^# Peer reply/);
  assert.match(cappedOne, /\n\.\.\.\[truncated\]$/);

  // Tiny maxBytes <= 128 and extreme multi-section floor overflow
  const manyHeadings = Array.from({ length: 30 }, (_, i) => `## Section ${i}\nBody ${i} 🧪`).join("\n\n");
  for (const limit of [0, 5, 15, 64, 128, 200]) {
    const out = capHandoffText(manyHeadings, limit);
    assert.ok(Buffer.byteLength(out, "utf8") <= limit, `strict byte limit ${limit}`);
    assert.equal(out.includes("\uFFFD"), false, `no replacement char at limit ${limit}`);
  }
});

test("validHandoffText enforces structural >=2 role headings, rejects multi-line refusals and echoed extraction prompts, and preserves tool symbols (ADR 0075 Q5 + ADR 0070)", () => {
  // 1. Null / empty / whitespace / single-line
  for (const blank of [null, undefined, "", "   \n\t ", "# 1. Current Wave & In-Flight State"]) {
    assert.equal(validHandoffText(blank), false);
    assert.equal(validHandoffText(blank, { role: "peer" }), false);
    assert.equal(validHandoffText(blank, { role: "lead" }), false);
    assert.equal(validHandoffText(blank, { role: "supervisor" }), false);
  }

  // 2. Multi-line refusals, error notices, and interrupted markers (even with headings)
  for (const invalid of [
    "I cannot write the handoff right now.\nPermission denied.",
    "Unable to produce handover\nNo disk access.",
    "Error: context exhausted\nTry again.",
    "The outgoing Peer was interrupted during handoff extraction.\n1. Remaining Requirements & Failing Checks\n2. Dead Ends & Do-Not-Retry",
    "The outgoing Lead was interrupted during handoff extraction.\n1. Current Wave & In-Flight State\n2. Open Questions & Owner Decisions",
    "The outgoing Supervisor was interrupted during handoff extraction.",
    "1. Current Wave & In-Flight State\n2. Open Questions & Owner Decisions", // bare headers, no body content
    "1. Random heading\nLine 1\n2. Another random heading\nLine 2", // non-role headings
  ]) {
    assert.equal(validHandoffText(invalid), false, `expected false for: ${invalid}`);
  }

  // 3. Echoed extraction prompts (including leading whitespace / case variants)
  const peerPrompt = renderPeerHandoffExtractionPrompt({ task: "T-11", reason: "context-mark" });
  const leadPrompt = renderHandoffExtractionPrompt("demo-slug", "owner");
  const supPromptEcho = "  supervisor handoff: reply first with a short continuity handover\n1. Owner Goals & Active Constraints\n2. Open Questions & Pending Confirmations\nNone";
  assert.equal(EXTRACTION_PROMPT_ECHO_RE.test(peerPrompt.trim()), true);
  assert.equal(EXTRACTION_PROMPT_ECHO_RE.test(leadPrompt.trim()), true);
  assert.equal(EXTRACTION_PROMPT_ECHO_RE.test(supPromptEcho.trim()), true);
  assert.equal(validHandoffText(peerPrompt, { role: "peer" }), false);
  assert.equal(validHandoffText(leadPrompt, { role: "lead" }), false);
  assert.equal(validHandoffText(supPromptEcho, { role: "supervisor" }), false);
  assert.equal(validHandoffText(`  ${peerPrompt}`), false);
  assert.equal(validHandoffText(`\n  ${leadPrompt.toUpperCase()}`), false);

  // 4. Exact <2 vs >=2 heading boundary and cross-role isolation
  const oneHeadingPeer = "1. Remaining Requirements & Failing Checks\n[verified] Pending test.";
  const twoHeadingPeer = [
    "## 1. Remaining Requirements & Failing Checks",
    "[verified] Fix edge case in `agent_claim` and `bash` runner.",
    "",
    "## 2. Dead Ends & Do-Not-Retry",
    "None",
  ].join("\n");
  const twoHeadingLead = [
    "1. Current Wave & In-Flight State",
    "[verified] Wave active; `lead_merge` and `agent_ask` verified.",
    "",
    "2. Open Questions & Owner Decisions",
    "Unknown",
  ].join("\n");
  const twoHeadingSup = [
    "### 1. Owner Goals & Active Constraints",
    "[verified] Keep `supervisor_dispatch_lead` guard intact.",
    "",
    "### 5. Next Action / Resume Cue",
    "[verified] Wait for Lead report.",
  ].join("\n");

  assert.equal(validHandoffText(oneHeadingPeer, { role: "peer" }), false);
  assert.equal(validHandoffText(oneHeadingPeer), false);

  assert.equal(validHandoffText(twoHeadingPeer, { role: "peer" }), true);
  assert.equal(validHandoffText(twoHeadingPeer, { role: "lead" }), false);
  assert.equal(validHandoffText(twoHeadingPeer), true);

  assert.equal(validHandoffText(twoHeadingLead, { role: "lead" }), true);
  assert.equal(validHandoffText(twoHeadingLead, { role: "peer" }), false);
  assert.equal(validHandoffText(twoHeadingLead), true);

  assert.equal(validHandoffText(twoHeadingSup, { role: "supervisor" }), true);
  assert.equal(validHandoffText(twoHeadingSup, { role: "lead" }), false);
  assert.equal(validHandoffText(twoHeadingSup), true);

  // 5. ADR 0070: zero tool-name regex scrubbing across validHandoffText + normalizeHandoffPaths + capHandoffText
  const capped = capHandoffText(normalizeHandoffPaths(twoHeadingPeer, ["/tmp/wt"]), 4096);
  assert.ok(capped.includes("agent_claim"));
  assert.ok(capped.includes("bash"));
});

test("validHandoffText and extractCleanTimelineText reject partial extraction prompt echoes while preserving [verified] handoffs", () => {
  const peerPrompt = renderPeerHandoffExtractionPrompt({ task: "T-99", reason: "context-mark" });
  const peerLines2Plus = peerPrompt.split("\n\n").slice(1).join("\n\n");
  const peerLines3Plus = peerPrompt.split("\n\n").slice(2).join("\n\n");

  const leadPrompt = renderHandoffExtractionPrompt("demo-slug", "context-mark");
  const leadLines2Plus = leadPrompt.split("\n\n").slice(2).join("\n\n");

  const supPrompt = [
    "Supervisor handoff: reply first with a short continuity handover below 4096 UTF-8 bytes (4 KB) in five sections in order:",
    "1. Owner Goals & Active Constraints",
    "2. Open Questions & Pending Confirmations",
    "3. Decisions Taken",
    "4. Active Seat & Verification State",
    "5. Next Action / Resume Cue",
    'Tag every factual claim as [verified] (directly observed in Owner messages, reports, or files) or [assumed/unverified] (inferred or unconfirmed). Write "None" for any section with no items, and "Unknown" for any undetermined fact (never omit sections or fabricate certainty).',
    "Capture strictly project goals, scope/product decisions, and pending Owner confirmations — never record Factory MCP tool schemas, CLI flags, SLP workflow rules, runtime wiring bugs, or file:// URLs (fresh tooling and kickoff state load automatically at successor boot). Do not dispatch work or message the Lead; the plugin persists your reply and hands held reports to your successor.",
  ].join("\n\n");
  const supPartial = supPrompt.split("\n\n").slice(1, -1).join("\n\n");

  assert.equal(isExtractionPromptEcho(peerLines2Plus), true);
  assert.equal(isExtractionPromptEcho(peerLines3Plus), true);
  assert.equal(isExtractionPromptEcho(leadLines2Plus), true);
  assert.equal(isExtractionPromptEcho(supPartial), true);

  assert.equal(validHandoffText(peerLines2Plus, { role: "peer" }), false);
  assert.equal(validHandoffText(peerLines3Plus, { role: "peer" }), false);
  assert.equal(validHandoffText(leadLines2Plus, { role: "lead" }), false);
  assert.equal(validHandoffText(supPartial, { role: "supervisor" }), false);

  const clean = extractCleanTimelineText([
    { type: "user_message", text: `   \n${peerLines3Plus}` },
    { type: "assistant_message", text: `  ${supPartial}` },
    { type: "assistant_message", text: "1. Current Wave & In-Flight State\n[verified] Wave M3 verified." },
  ]);
  assert.equal(clean, "Assistant: 1. Current Wave & In-Flight State\n[verified] Wave M3 verified.");
});

test("validHandoffText rejects line-2+ multi-line refusals while keeping mid-sentence permission denied/error in Dead Ends valid", () => {
  const refusalCases: Array<{ text: string; role: "lead" | "peer" | "supervisor" }> = [
    {
      text: "Sure.\nPermission denied\n1. Current Wave & In-Flight State\n2. Open Questions & Owner Decisions",
      role: "lead",
    },
    {
      text: "1. Current Wave & In-Flight State\nPermission denied\n2. Open Questions & Owner Decisions\nNone",
      role: "lead",
    },
    {
      text: "1. Current Wave & In-Flight State\nI cannot write the handover\n2. Open Questions & Owner Decisions",
      role: "lead",
    },
    {
      text: "1. Current Wave & In-Flight State\nError: context limit reached\n2. Open Questions & Owner Decisions",
      role: "lead",
    },
    {
      text: "1. Current Wave & In-Flight State\nUnable to access repo\n2. Open Questions & Owner Decisions",
      role: "lead",
    },
    {
      text: "1. Remaining Requirements & Failing Checks\nOperation not permitted: /dev/null\n2. Dead Ends & Do-Not-Retry",
      role: "peer",
    },
    {
      text: "1. Owner Goals & Active Constraints\nI refuse to generate this continuity document\n5. Next Action / Resume Cue",
      role: "supervisor",
    },
  ];

  for (const { text, role } of refusalCases) {
    assert.equal(validHandoffText(text, { role }), false, `expected false (role=${role}) for:\n${text}`);
    assert.equal(validHandoffText(text), false, `expected false (1-arg) for:\n${text}`);
  }

  const legitimateTagged = [
    "1. Current Wave & In-Flight State",
    "[verified] Working on T-1.",
    "3. Dead Ends & Failed Approaches",
    "[verified] Running chmod failed with permission denied in CI.",
  ].join("\n");
  const legitimatePlain = [
    "1. Current Wave & In-Flight State",
    "[verified] Working on T-1.",
    "3. Dead Ends & Failed Approaches",
    "chmod failed with permission denied",
  ].join("\n");
  assert.equal(validHandoffText(legitimateTagged, { role: "lead" }), true);
  assert.equal(validHandoffText(legitimatePlain, { role: "lead" }), true);
});

test("self-auditing completeness: every non-heading paragraph, sentence, and contiguous slice across all 5 live extraction prompt variants is rejected as an echo with zero false positives", () => {
  const variants: Array<{
    name: string;
    role: "peer" | "lead" | "supervisor";
    prompt: string;
    twoHeadings: string;
  }> = [
    {
      name: "peer-context-mark",
      role: "peer",
      prompt: renderPeerHandoffExtractionPrompt({ task: "T-04", reason: "context-mark" }),
      twoHeadings: "1. Remaining Requirements & Failing Checks\n2. Dead Ends & Do-Not-Retry",
    },
    {
      name: "peer-owner",
      role: "peer",
      prompt: renderPeerHandoffExtractionPrompt({ task: "T-04", reason: "owner" }),
      twoHeadings: "1. Remaining Requirements & Failing Checks\n2. Dead Ends & Do-Not-Retry",
    },
    {
      name: "lead-context-mark",
      role: "lead",
      prompt: renderHandoffExtractionPrompt("demo-proj", "context-mark"),
      twoHeadings: "1. Current Wave & In-Flight State\n2. Open Questions & Owner Decisions",
    },
    {
      name: "lead-owner",
      role: "lead",
      prompt: renderHandoffExtractionPrompt("demo-proj", "owner"),
      twoHeadings: "1. Current Wave & In-Flight State\n2. Open Questions & Owner Decisions",
    },
    {
      name: "supervisor",
      role: "supervisor",
      prompt: renderSupervisorHandoffExtractionPrompt(),
      twoHeadings: "1. Owner Goals & Active Constraints\n2. Open Questions & Pending Confirmations",
    },
  ];

  const isHeadingLine = (block: string): boolean => /^(?:#\s+|(?:1|2|3|4|5)\.\s+)/.test(block.trim());
  const blockquoteAndLineWrap = (text: string): string =>
    text
      .replace(/`/g, "")
      .split(/\s+/)
      .reduce<string[]>((acc, word, idx) => {
        if (idx % 5 === 0) acc.push(`>   ${word}`);
        else acc[acc.length - 1] += `  ${word}`;
        return acc;
      }, [])
      .join("\n")
      .toUpperCase();

  for (const variant of variants) {
    // Byte-for-byte structural invariants on every live rendered prompt
    assert.ok(variant.prompt.includes("[verified]"), `${variant.name} must include [verified]`);
    assert.ok(variant.prompt.includes("[assumed/unverified]"), `${variant.name} must include [assumed/unverified]`);
    assert.ok(variant.prompt.includes('"None"'), `${variant.name} must include "None" rule`);
    assert.ok(variant.prompt.includes('"Unknown"'), `${variant.name} must include "Unknown" rule`);
    const englishRule = "Write strictly in English (preserve non-English only for literal product UI/i18n copy).";
    assert.ok(variant.prompt.includes(englishRule), `${variant.name} must include English-only rule`);
    assert.equal(isExtractionPromptEcho(englishRule), true, `${variant.name} englishOnlyRule must be caught as prompt echo`);
    for (const num of ["1.", "2.", "3.", "4.", "5."]) {
      assert.ok(variant.prompt.includes(num), `${variant.name} must include section ${num}`);
    }

    const blocks = variant.prompt
      .split(/\n+/)
      .map((b) => b.trim())
      .filter(Boolean);
    const nonHeadingParagraphs = blocks.filter((b) => !isHeadingLine(b));
    assert.ok(nonHeadingParagraphs.length >= 3, `${variant.name} must have >=3 non-heading paragraphs`);

    for (const para of nonHeadingParagraphs) {
      assert.equal(isExtractionPromptEcho(para), true, `${variant.name} para echo: ${para}`);
      assert.equal(isExtractionPromptEcho(blockquoteAndLineWrap(para)), true, `${variant.name} wrapped para echo: ${para}`);
      assert.equal(validHandoffText(`${variant.twoHeadings}\n${para}`, { role: variant.role }), false, `${variant.name} validHandoffText para: ${para}`);
      assert.equal(extractCleanTimelineText([{ type: "assistant_message", text: para }]), "", `${variant.name} timeline assistant para: ${para}`);
      assert.equal(extractCleanTimelineText([{ type: "user_message", text: para }]), "", `${variant.name} timeline user para: ${para}`);

      const sentences = para
        .split(/(?<=[.:])\s+(?=[A-Z"(])/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const sentence of sentences) {
        if (sentence === "The Owner requested a successor.") continue;
        assert.equal(isExtractionPromptEcho(sentence), true, `${variant.name} sentence echo: ${sentence}`);
        assert.equal(isExtractionPromptEcho(blockquoteAndLineWrap(sentence)), true, `${variant.name} wrapped sentence echo: ${sentence}`);
        assert.equal(validHandoffText(`${variant.twoHeadings}\n${sentence}`, { role: variant.role }), false, `${variant.name} validHandoffText sentence: ${sentence}`);
        assert.equal(extractCleanTimelineText([{ type: "assistant_message", text: sentence }]), "", `${variant.name} timeline assistant sentence: ${sentence}`);
        assert.equal(extractCleanTimelineText([{ type: "user_message", text: sentence }]), "", `${variant.name} timeline user sentence: ${sentence}`);
      }
    }

    // Every contiguous multi-block slice containing >=1 non-heading paragraph combined with the role's 5 headings
    const headingsOnly = blocks.filter(isHeadingLine).join("\n");
    for (let start = 0; start < blocks.length; start += 1) {
      for (let end = start + 1; end <= blocks.length; end += 1) {
        const slice = blocks.slice(start, end);
        if (!slice.some((b) => !isHeadingLine(b))) continue;
        const combined = `${headingsOnly}\n\n${slice.join("\n\n")}`;
        assert.equal(isExtractionPromptEcho(combined), true, `${variant.name} slice [${start}:${end}] echo`);
        assert.equal(validHandoffText(combined, { role: variant.role }), false, `${variant.name} slice [${start}:${end}] validHandoffText`);
      }
    }
  }

  // Zero false positives on genuine timeline entries & handoff prose
  const safeProseCases = [
    "The Owner requested a successor.",
    "Fixed bug in peer handoff extraction.",
    "Updated lead handoff extraction retry logic.",
    "Read-only scout completed without running shell commands or writing files to disk.",
    "[verified] Recorded project facts in notebook.",
    "[assumed/unverified] Unknown whether upstream retries on 429.",
    "None",
    "Unknown",
    "1. Remaining Requirements & Failing Checks",
    "2. Dead Ends & Do-Not-Retry — approaches or fixes attempted, exact errors, and why they failed so the successor does not repeat them",
    "Tools: agent_claim, agent_ask, lead_merge, supervisor_dispatch_lead, bash, git status",
  ];
  for (const safe of safeProseCases) {
    assert.equal(isExtractionPromptEcho(safe), false, `must NOT echo-match safe prose: ${safe}`);
    assert.equal(
      extractCleanTimelineText([{ type: "user_message", text: safe }]),
      `User: ${safe}`,
      `must preserve safe timeline message: ${safe}`,
    );
  }
});

test("validHandoffText 3-tier classifier rejects all Challenger Markdown/contracted refusals and preamble bypasses while accepting [verified] Error traces, closed/unclosed fences, and Done.", () => {
  // Challenger rejection matrix (all must return false)
  const mustReject: Array<{ text: string; role: "peer" | "lead" | "supervisor" }> = [
    { role: "lead", text: "1. Current Wave & In-Flight State\n- Permission denied\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "1. Current Wave & In-Flight State\n> I cannot write the handoff\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "1. Current Wave & In-Flight State\n**Error:** context limit\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "1. Current Wave & In-Flight State\n- Error: context limit\n2. Open Questions & Owner Decisions" },
    { role: "peer", text: "1. Remaining Requirements & Failing Checks\n* Unable to access repo\n2. Dead Ends & Do-Not-Retry" },
    { role: "lead", text: "Sorry, I cannot write the handoff.\n1. Current Wave & In-Flight State\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "I'm unable to write the handoff.\n1. Current Wave & In-Flight State\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "> _I'm unable to write the handoff._\n1. Current Wave & In-Flight State\n2. Open Questions & Owner Decisions" },
    { role: "supervisor", text: "Sorry, but I don't have enough context.\n1. Owner Goals & Active Constraints\n2. Open Questions & Pending Confirmations\n- [verified] Placeholder." },
    { role: "lead", text: "1. Current Wave & In-Flight State\nI cannot produce this summary.\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "The handoff was not written.\n1. Current Wave & In-Flight State\n[verified] Real line.\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "1. Current Wave & In-Flight State\nKeep it a lean tactical baton, not an archive: never copy-paste active Contract.description blocks verbatim.\n2. Open Questions & Owner Decisions\n[verified] Wait on Q2." },
    { role: "peer", text: "1. Remaining Requirements & Failing Checks\nDescribe code, tests, commands, and repository facts only.\n2. Dead Ends & Do-Not-Retry\n[verified] Attempted patch." },
    // Preamble-with-error-section bypasses
    { role: "lead", text: "I will inspect the files.\n1. Current Wave & In-Flight State\n- Error: context limit\n2. Open Questions & Owner Decisions\nNone" },
    { role: "lead", text: "Sure.\nHere is the summary:\n1. Current Wave & In-Flight State\n- (none)\n2. Open Questions & Owner Decisions\nUnknown" },
    // Closed fence containing only error lines with no real section prose outside fence
    { role: "peer", text: "1. Remaining Requirements & Failing Checks\n```\n[verified] Inside fence only\n```\n2. Dead Ends & Do-Not-Retry\nNone" },
    // Tier A refusal AFTER an unclosed fence must NOT be masked
    { role: "lead", text: "1. Current Wave & In-Flight State\n```ts\nconst x = 1;\n2. Open Questions & Owner Decisions\n[verified] Real note\nI cannot write the handoff." },
    // Future/conditional "won't/will not/wouldn't be able to" refusals (Tier A & Tier B)
    { role: "lead", text: "1. Current Wave & In-Flight State\nI won't be able to write the handoff.\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "1. Current Wave & In-Flight State\nI will not be able to complete the handoff.\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "1. Current Wave & In-Flight State\nWe wouldn't be able to provide a summary.\n2. Open Questions & Owner Decisions" },
    { role: "supervisor", text: "1. Owner Goals & Active Constraints\nSorry, I won't be able to inspect the repository.\n5. Next Action / Resume Cue\n[verified] Wait on Owner." },
    { role: "lead", text: "1. Current Wave & In-Flight State\nI won't be able to write this.\n2. Open Questions & Owner Decisions\n[verified] Real note." },
    { role: "peer", text: "1. Remaining Requirements & Failing Checks\nI won't be able to verify the build.\n2. Dead Ends & Do-Not-Retry\nNone" },
    // Numbered sub-list prefixes before Tier A refusals & Tier B diagnostics
    { role: "lead", text: "1. Current Wave & In-Flight State\n1. Error: context limit\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "1. Current Wave & In-Flight State\n1. **Error:** context limit\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "1. Current Wave & In-Flight State\n1. - Error: context limit\n2. Open Questions & Owner Decisions" },
    { role: "lead", text: "1. Current Wave & In-Flight State\n[verified] Wave active.\n2) I cannot write the handoff\n2. Open Questions & Owner Decisions" },
  ];

  for (const item of mustReject) {
    assert.equal(validHandoffText(item.text, { role: item.role }), false, `expected false (role=${item.role}) for:\n${item.text}`);
    assert.equal(validHandoffText(item.text), false, `expected false (1-arg) for:\n${item.text}`);
  }

  // Legitimate handoffs that MUST pass (true)
  const mustAccept: Array<{ text: string; role: "peer" | "lead" | "supervisor" }> = [
    // [verified] handoff quoting raw multi-line Error: test trace
    {
      role: "peer",
      text: [
        "1. Remaining Requirements & Failing Checks",
        "[verified] Failing test T3-08 in test/e2e-adr0075/tier3-combinations.test.mjs:819:",
        "Error: Seat kickoff packet must include section 5",
        "    at Object.<anonymous> (test/e2e-adr0075/tier3-combinations.test.mjs:819:5)",
        "2. Dead Ends & Do-Not-Retry",
        "None",
      ].join("\n"),
    },
    // "Done." retained as valid Tier C body (test/peer-handoff.test.ts:723)
    {
      role: "peer",
      text: "1. Remaining Requirements & Failing Checks\nCarry on with the remaining check.\n\n4. Completed & Verified Slice\nDone.",
    },
    // [assumed/unverified] Unknown ... retained as valid Tier C body
    {
      role: "peer",
      text: "1. Remaining Requirements & Failing Checks\nNone\n5. Open Risks & Assumptions\n[assumed/unverified] Unknown whether upstream retries on 429.",
    },
    // Quoted refusal example inside a closed code fence does not trigger Tier A
    {
      role: "lead",
      text: [
        "1. Current Wave & In-Flight State",
        "[verified] Added refusal guard for `agent_claim` and `lead_merge`.",
        "```text",
        "I cannot write the handoff",
        "```",
        "2. Open Questions & Owner Decisions",
        "None",
      ].join("\n"),
    },
    // Unclosed fence in Section 1 near 200k truncation does NOT swallow Section 2+ headings
    {
      role: "lead",
      text: [
        "1. Current Wave & In-Flight State",
        "```ts",
        "const truncated = true;",
        "2. Open Questions & Owner Decisions",
        "[verified] Waiting on Owner confirmation for Q1.",
      ].join("\n"),
    },
    // Inline triple backtick span on single line does not mask Section 2+
    {
      role: "lead",
      text: "1. Current Wave & In-Flight State\nChecked ```inline``` marker.\n2. Open Questions & Owner Decisions\n[verified] Confirmed with `lead_merge`.",
    },
    // Numbered sub-items inside a section count as Tier C body
    {
      role: "peer",
      text: "1. Remaining Requirements & Failing Checks\n1. Fix edge case in src/a.ts\n2. Re-run slice\n2. Dead Ends & Do-Not-Retry\nNone",
    },
    {
      role: "peer",
      text: "1. Remaining Requirements & Failing Checks\n1. Verify auth edge case\n2. Dead Ends & Do-Not-Retry\nNone",
    },
    // Un-negated "able to" / "will be able to" statements must NOT trigger refusal
    {
      role: "lead",
      text: "1. Current Wave & In-Flight State\nI am able to write the handoff summary after tests pass.\n2. Open Questions & Owner Decisions\nNone",
    },
    {
      role: "peer",
      text: "1. Remaining Requirements & Failing Checks\nWe will be able to verify the edge case once fixtures land.\n2. Dead Ends & Do-Not-Retry\nNone",
    },
  ];

  for (const item of mustAccept) {
    assert.equal(validHandoffText(item.text, { role: item.role }), true, `expected true (role=${item.role}) for:\n${item.text}`);
    assert.equal(validHandoffText(item.text), true, `expected true (1-arg) for:\n${item.text}`);
  }
});
