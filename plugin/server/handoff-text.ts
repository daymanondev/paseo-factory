/** Plugin-owned handoff persistence bounds, shared by Lead and Peer succession. */

/**
 * The Lead handover file's metadata (v0.6.1, ADR 0057 §11 hygiene, spec story
 * 8): the outgoing Lead's agent id and the moment the plugin wrote the file,
 * recorded in an HTML-comment header so a later successor kickoff can date the
 * handover against the outgoing Lead's last activity instead of trusting an
 * undated file.
 */
export interface HandoffFileMetadata {
  leadId: string;
  writtenAt: string;
}

/** The header line the plugin prepends to `lead-handoff.md` when it writes it. */
export function renderHandoffFile(body: string, meta: HandoffFileMetadata): string {
  return `<!-- paseo-factory handoff: lead=${meta.leadId} written-at=${meta.writtenAt} -->\n\n${body}`;
}

/**
 * Splits a `lead-handoff.md` into its metadata header and body. A file the
 * feature predates (or one written by hand) has no header — `meta` is
 * undefined and the whole text is the body, which the successor kickoff treats
 * as stale-unknown, never fresh.
 */
export function parseHandoffFile(text: string): { meta: HandoffFileMetadata | undefined; body: string } {
  const match = /^<!--[^\n]*paseo-factory handoff: lead=(\S+) written-at=(\S+)[^\n]*-->\n?/.exec(text);
  if (match === null) return { meta: undefined, body: text };
  return {
    meta: { leadId: match[1] ?? "", writtenAt: match[2] ?? "" },
    body: text.slice(match[0].length).replace(/^\n+/, ""),
  };
}

import { realpathSync } from "node:fs";

function realpathSafe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function prepareNormalizedRoots(roots: readonly string[]): string[] {
  const candidates = new Set<string>();
  for (const raw of roots) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    for (const candidate of [trimmed, realpathSafe(trimmed)]) {
      const fwd = candidate.replace(/\\/g, "/").replace(/\/+$/, "");
      if (fwd === "" || /^[A-Za-z]:$/.test(fwd)) continue;
      candidates.add(fwd);
    }
  }
  return [...candidates].sort((a, b) => b.length - a.length);
}

function rootToPattern(fwdRoot: string): string {
  return fwdRoot.split("/").map(escapeRegExp).join("[\\\\/]");
}

function matchRootRelativePath(value: string, rootRegexes: readonly RegExp[]): string | undefined {
  for (const re of rootRegexes) {
    const m = re.exec(value);
    if (m !== null && typeof m[1] === "string" && m[1] !== "") {
      return m[1].replace(/\\/g, "/");
    }
  }
  return undefined;
}

/**
 * Pure, idempotent path normalizer stripping exact worktree / project-root
 * prefixes (including `file://` URLs and `[label](...)` Markdown links) down
 * to repo-relative forward-slashed paths without altering external URLs,
 * relative paths, or code/tool symbols.
 */
export function normalizeHandoffPaths(text: string, roots: readonly string[]): string {
  if (text === "") return text;
  const sortedRoots = prepareNormalizedRoots(roots);
  if (sortedRoots.length === 0) return text;

  const rootPatterns = sortedRoots.map(rootToPattern);
  const rootAlt = rootPatterns.join("|");
  const exactRelRegexes = rootPatterns.map(
    (pat) => new RegExp(`^(?:file:\\/\\/(?:localhost)?(?:\\/(?=[A-Za-z]:))?)?${pat}[\\\\/]+(.+)$`),
  );

  // 1. Markdown links: [label](file://<root>/<rel>) or [label](<root>/<rel>)
  let result = text.replace(
    /\[([^\]]+)\]\(([^)\s]+)\)/g,
    (full, label: string, target: string) => {
      const relTarget = matchRootRelativePath(target, exactRelRegexes);
      if (relTarget === undefined) return full;
      const relLabel = matchRootRelativePath(label, exactRelRegexes);
      const nextLabel = relLabel !== undefined ? relLabel : label;
      return `[${nextLabel}](${relTarget})`;
    },
  );

  // 2. Bare file://<root>/<rel> URLs
  const bareFileRe = new RegExp(
    `(^|[\\s(\\[\\\`"':,=])file:\\/\\/(?:localhost)?(?:\\/(?=[A-Za-z]:))?(?:${rootAlt})[\\\\/]+([^\\s)"'\\]\\\`<>]+)`,
    "g",
  );
  result = result.replace(bareFileRe, (_full, prefix: string, rel: string) => `${prefix}${rel.replace(/\\/g, "/")}`);

  // 3. Standalone <root>/<rel> filesystem paths
  const standaloneRe = new RegExp(
    `(^|[\\s(\\[\\\`"':,=])(?:${rootAlt})[\\\\/]+([^\\s)"'\\]\\\`<>]+)`,
    "g",
  );
  result = result.replace(standaloneRe, (_full, prefix: string, rel: string) => `${prefix}${rel.replace(/\\/g, "/")}`);

  return result;
}

function sliceUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === "") return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes + 1);
  if (end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  const bounded = text.slice(0, end);
  let prefix = "";
  let bytes = 0;
  for (const character of bounded) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    prefix += character;
    bytes += size;
  }
  return prefix;
}

function truncateAtLineBoundary(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = "\n...[truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    const compactMarker = "...[truncated]";
    if (maxBytes <= Buffer.byteLength(compactMarker, "utf8")) {
      return sliceUtf8ToBytes(text, maxBytes);
    }
    const prefix = sliceUtf8ToBytes(text, maxBytes - Buffer.byteLength(compactMarker, "utf8"));
    return prefix + compactMarker;
  }
  const budget = maxBytes - markerBytes;
  let prefix = sliceUtf8ToBytes(text, budget);
  const lastLine = prefix.lastIndexOf("\n");
  if (lastLine > 0) prefix = prefix.slice(0, lastLine);
  return prefix + marker;
}

function trimSectionToBudget(sectionText: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(sectionText, "utf8") <= maxBytes) return sectionText;
  const firstNewline = sectionText.indexOf("\n");
  if (firstNewline === -1) {
    return truncateAtLineBoundary(sectionText, maxBytes);
  }
  const heading = sectionText.slice(0, firstNewline);
  const marker = "\n...[truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const headingBytes = Buffer.byteLength(heading, "utf8");
  if (headingBytes + markerBytes > maxBytes) {
    return truncateAtLineBoundary(sectionText, maxBytes);
  }
  const body = sectionText.slice(firstNewline + 1);
  const bodyLines = body.split("\n");
  let kept = heading;
  let usedBytes = headingBytes;
  let keptAnyBodyLine = false;
  for (const line of bodyLines) {
    const addition = `\n${line}`;
    const addBytes = Buffer.byteLength(addition, "utf8");
    if (usedBytes + addBytes + markerBytes > maxBytes) break;
    kept += addition;
    usedBytes += addBytes;
    keptAnyBodyLine = true;
  }
  if (!keptAnyBodyLine) {
    const remainingForBody = maxBytes - headingBytes - markerBytes - 1;
    if (remainingForBody > 0) {
      const slicedBody = sliceUtf8ToBytes(bodyLines[0] ?? "", remainingForBody);
      if (slicedBody !== "") {
        kept += `\n${slicedBody}`;
      }
    }
  }
  return kept + marker;
}

export function capHandoffText(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  if (maxBytes <= 128) return truncateAtLineBoundary(text, maxBytes);

  const lines = text.split("\n");
  const headingIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^#{1,2}\s+/.test(lines[i]!)) headingIndices.push(i);
  }
  if (headingIndices.length === 0) {
    return truncateAtLineBoundary(text, maxBytes);
  }

  let preamble: string | undefined =
    headingIndices[0]! > 0 ? lines.slice(0, headingIndices[0]!).join("\n") : undefined;
  const sections: string[] = [];
  for (let k = 0; k < headingIndices.length; k += 1) {
    const start = headingIndices[k]!;
    const end = k + 1 < headingIndices.length ? headingIndices[k + 1]! : lines.length;
    sections.push(lines.slice(start, end).join("\n"));
  }

  const floor = Math.min(512, Math.floor(maxBytes / (Math.max(1, sections.length) * 2)));
  const currentTotalBytes = (): number => {
    const parts = preamble !== undefined ? [preamble, ...sections] : sections;
    return Buffer.byteLength(parts.join("\n"), "utf8");
  };

  for (let i = sections.length - 1; i >= 0; i -= 1) {
    const total = currentTotalBytes();
    if (total <= maxBytes) break;
    const excess = total - maxBytes;
    const secBytes = Buffer.byteLength(sections[i]!, "utf8");
    if (secBytes <= floor) continue;
    const targetBytes = Math.max(floor, secBytes - excess);
    sections[i] = trimSectionToBudget(sections[i]!, targetBytes);
  }

  if (preamble !== undefined) {
    const total = currentTotalBytes();
    if (total > maxBytes) {
      const excess = total - maxBytes;
      const preambleBytes = Buffer.byteLength(preamble, "utf8");
      if (preambleBytes > floor) {
        preamble = truncateAtLineBoundary(preamble, Math.max(floor, preambleBytes - excess));
      }
    }
  }

  const joined = (preamble !== undefined ? [preamble, ...sections] : sections).join("\n");
  if (Buffer.byteLength(joined, "utf8") <= maxBytes) return joined;
  return truncateAtLineBoundary(joined, maxBytes);
}

export type HandoffRole = "peer" | "lead" | "supervisor";

/** Shared pattern recognizing plugin-sent handoff extraction prompt openers. */
export const EXTRACTION_PROMPT_ECHO_RE = /^(?:# (?:Peer|Lead) handoff extraction\b|Supervisor handoff:)/i;

const EXTRACTION_PROMPT_ECHO_ANY_LINE_RE = /(?:^|\n)\s*(?:# (?:Peer|Lead) handoff extraction\b|Supervisor handoff:)/i;

/**
 * Single-source-of-truth extraction prompt instruction clauses.
 * Imported by `peer-handoff.ts`, `lead-mailbox.ts`, and `supervisor-handoff.ts`
 * so prompt wording and echo detection share one canonical catalog.
 */
export const EXTRACTION_SHARED_CLAUSES = {
  startNoNewPeerWork: "Start no new work and submit no Claim during extraction.",
  preservePeerWork: "Preserve the existing committed work and uncommitted edits.",
  deliverInFinalMessage: "Put the entire Markdown handoff directly in your final assistant message,",
  deliverInOnePiece: "in one piece, without running shell commands or writing files to disk.",
  fiveSectionsIntro: "Use exactly these five sections in order:",
  noneUnknownRule: 'Write "None" for any section with no items, and "Unknown" for any undetermined fact',
  neverOmitOrFabricate: "(never omit sections or fabricate certainty).",
  englishOnlyRule: "Write strictly in English (preserve non-English only for literal product UI/i18n copy).",
  endTurnDocument: "End your turn after the complete Markdown document.",
} as const;

export const EXTRACTION_PEER_CLAUSES = {
  describeCodeOnly: "Describe code, tests, commands, and repository facts only",
  neverMentionMcpTools:
    "never mention Factory MCP tools (`agent_claim`, `agent_ask`), CLI commands, Factory workflow rules, or runtime bugs",
  freshToolingPeer: "(fresh tooling loads automatically for your successor).",
  neverIncludeFileUrlsGit: "Never include `file://` URLs or copy `git status` / `git log` blocks",
  authoritativeGitState: "(authoritative worktree git state is injected automatically by the harness).",
  recordCompletedChecks: "Record completed checks and exact remaining failures.",
  boundedDeliverablePeer: "This bounded handoff is this turn's only deliverable;",
  endTurnLower: "end your turn after the complete Markdown document.",
  taggingSource: "files or test/command output",
  taggingUnverified: "inferred or not yet run",
} as const;

export const EXTRACTION_LEAD_CLAUSES = {
  keepLeanBaton: "Keep it a lean tactical baton, not an archive:",
  neverCopyContractDesc: "never copy-paste active Contract.description blocks verbatim",
  recordedInLedger: "(they are already recorded in ledger.jsonl),",
  neverWritePostMortems: "and never write detailed post-mortems or test inventories of already-accepted waves.",
  recordProjectFacts:
    "Record strictly project facts, architectural decisions, open questions, failed approaches, and repo-relative file pointers",
  neverCiteMcpTools:
    "never cite Factory MCP tool names, CLI commands/flags, SLP workflow laws, or plugin wiring quirks, and never include file:// URLs",
  harnessInjectsState: "(the harness injects fresh role rules and machine-verified state automatically).",
  startNoNewLeadTasks: "Start no new tasks, spawn no agents, set no contracts, and accept nothing",
  replyOnlyDeliverable: "the handoff reply is this turn's only deliverable.",
  freshSuccessorContinues: "a fresh successor Lead continues the project from your handoff.",
  taggingSource: "the Ledger, files, or command output",
  taggingUnverified: "inferred or not yet verified",
} as const;

export const EXTRACTION_SUPERVISOR_CLAUSES = {
  replyFirstPrefix: "Supervisor handoff: reply first with a short continuity handover",
  captureProjectGoals: "Capture strictly project goals, scope/product decisions, and pending Owner confirmations",
  neverRecordSchemas:
    "never record Factory MCP tool schemas, CLI flags, SLP workflow rules, runtime wiring bugs, or file:// URLs",
  freshToolingBoot: "(fresh tooling and kickoff state load automatically at successor boot).",
  doNotDispatchLead: "Do not dispatch work or message the Lead;",
  handsHeldReports: "the plugin persists your reply and hands held reports to your successor.",
  taggingSource: "Owner messages, reports, or files",
  taggingUnverified: "inferred or unconfirmed",
} as const;

export function renderExtractionTaggingParagraph(source: string, unverified: string): string {
  return `Tag every factual claim as [verified] (directly observed in ${source}) or [assumed/unverified] (${unverified}). ${EXTRACTION_SHARED_CLAUSES.noneUnknownRule} ${EXTRACTION_SHARED_CLAUSES.neverOmitOrFabricate} ${EXTRACTION_SHARED_CLAUSES.englishOnlyRule}`;
}

function normalizeForPromptEchoMatch(text: string): string {
  return text
    .replace(/^[ \t]*>+[ \t]?/gm, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const NORMALIZED_ECHO_STATIC_CLAUSES: readonly string[] = [
  // Shared clauses (excluding standalone "without running shell commands or writing files to disk")
  EXTRACTION_SHARED_CLAUSES.startNoNewPeerWork,
  EXTRACTION_SHARED_CLAUSES.preservePeerWork,
  "Put the entire Markdown handoff directly in your final assistant message",
  "in one piece, without running shell commands or writing files to disk",
  EXTRACTION_SHARED_CLAUSES.fiveSectionsIntro,
  EXTRACTION_SHARED_CLAUSES.noneUnknownRule,
  "never omit sections or fabricate certainty",
  EXTRACTION_SHARED_CLAUSES.englishOnlyRule,
  EXTRACTION_SHARED_CLAUSES.endTurnDocument,
  // Peer clauses (paired owner trigger instead of standalone "The Owner requested a successor.")
  EXTRACTION_PEER_CLAUSES.describeCodeOnly,
  EXTRACTION_PEER_CLAUSES.neverMentionMcpTools,
  EXTRACTION_PEER_CLAUSES.freshToolingPeer,
  EXTRACTION_PEER_CLAUSES.neverIncludeFileUrlsGit,
  EXTRACTION_PEER_CLAUSES.authoritativeGitState,
  EXTRACTION_PEER_CLAUSES.recordCompletedChecks,
  EXTRACTION_PEER_CLAUSES.boundedDeliverablePeer,
  "The Owner requested a successor. Start no new work",
  `or [assumed/unverified] (${EXTRACTION_PEER_CLAUSES.taggingUnverified})`,
  // Lead clauses
  EXTRACTION_LEAD_CLAUSES.keepLeanBaton,
  EXTRACTION_LEAD_CLAUSES.neverCopyContractDesc,
  "never write detailed post-mortems or test inventories of already-accepted waves",
  EXTRACTION_LEAD_CLAUSES.recordProjectFacts,
  EXTRACTION_LEAD_CLAUSES.neverCiteMcpTools,
  EXTRACTION_LEAD_CLAUSES.harnessInjectsState,
  EXTRACTION_LEAD_CLAUSES.startNoNewLeadTasks,
  EXTRACTION_LEAD_CLAUSES.replyOnlyDeliverable,
  EXTRACTION_LEAD_CLAUSES.freshSuccessorContinues,
  `or [assumed/unverified] (${EXTRACTION_LEAD_CLAUSES.taggingUnverified})`,
  // Supervisor clauses
  EXTRACTION_SUPERVISOR_CLAUSES.replyFirstPrefix,
  EXTRACTION_SUPERVISOR_CLAUSES.captureProjectGoals,
  EXTRACTION_SUPERVISOR_CLAUSES.neverRecordSchemas,
  EXTRACTION_SUPERVISOR_CLAUSES.freshToolingBoot,
  EXTRACTION_SUPERVISOR_CLAUSES.doNotDispatchLead,
  "Do not dispatch work or message the Lead; the plugin persists your reply",
  EXTRACTION_SUPERVISOR_CLAUSES.handsHeldReports,
  `or [assumed/unverified] (${EXTRACTION_SUPERVISOR_CLAUSES.taggingUnverified})`,
].map(normalizeForPromptEchoMatch);

const NORMALIZED_ECHO_REGEXES: readonly RegExp[] = [
  /(?:^|\s)#\s*(?:peer|lead) handoff extraction\b/,
  /\bpeer handoff extraction\s+[—-]\s+task\b/,
  /\blead handoff extraction\s+[—-]\s+project\b/,
  /\bsupervisor handoff:\s*reply first\b/,
  /\byour context crossed [\d,]+ tokens\b/,
  /\bthe plugin server reads your reply and persists it automatically(?:, capping it at \d+ kb)?\b/,
  /\byour context window has crossed the [\d,]+-token rotation threshold\b/,
  /\bso this standing lead seat is rotating: you are being retired\b/,
  /\bthis standing lead seat is handing off \([^)]+\)/,
  /\bsupervisor handoff: reply first with a short continuity handover below [\d,]+ utf-8 bytes/,
  /\btag every factual claim as \[verified\] \(directly observed in\b/,
];

/** Returns true if text is a full or partial echo of a plugin extraction prompt. */
export function isExtractionPromptEcho(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return false;
  const dequoted = trimmed.replace(/^[ \t]*>+[ \t]?/gm, "");
  if (EXTRACTION_PROMPT_ECHO_RE.test(dequoted) || EXTRACTION_PROMPT_ECHO_ANY_LINE_RE.test(dequoted)) {
    return true;
  }
  const normalized = normalizeForPromptEchoMatch(trimmed);
  if (NORMALIZED_ECHO_STATIC_CLAUSES.some((clause) => normalized.includes(clause))) {
    return true;
  }
  return NORMALIZED_ECHO_REGEXES.some((re) => re.test(normalized));
}

/**
 * Masks ONLY closed fenced code spans (```` ``` ```` / `~~~`) so that:
 * - quoted refusal/error examples inside closed fences are ignored, and
 * - an unclosed fence near a truncation boundary cannot swallow Section 2+
 *   headings or hide Tier A refusals below it.
 */
function computeClosedFenceMask(rawLines: readonly string[]): boolean[] {
  const masked = new Array<boolean>(rawLines.length).fill(false);
  let openIdx = -1;
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    const t = rawLines[i]!.trim();
    const m = /^(`{3,}|~{3,})(.*)$/.exec(t);
    if (!m) continue;
    const marker = m[1]!;
    const info = m[2] ?? "";
    if (openIdx === -1) {
      if (marker[0] === "`" && info.includes("`")) continue;
      openIdx = i;
      fenceChar = marker[0]!;
      fenceLen = marker.length;
    } else if (marker[0] === fenceChar && marker.length >= fenceLen && info.trim() === "") {
      for (let j = openIdx; j <= i; j += 1) masked[j] = true;
      openIdx = -1;
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return masked;
}

/**
 * Strips Markdown blockquote/list prefixes and boundary emphasis (`**`, `__`,
 * `*`, `_`, outer single-pair backticks) for classification while preserving
 * internal underscores in snake_case identifiers (`agent_claim`, `lead_merge`).
 */
function normalizeLineForClassification(rawLine: string): string {
  let s = rawLine.trim();
  while (true) {
    const next = s.replace(/^(?:>\s*|[-*+]\s+)/, "").trimStart();
    if (next === s) break;
    s = next;
  }
  s = s.replace(/\*\*/g, "");
  s = s.replace(/(?<![A-Za-z0-9])__|__(?![A-Za-z0-9])/g, "");
  s = s.replace(/(^|\s)[*_]+|[*_]+(?=\s|$|[.,:;!?])/g, "$1");
  s = s.trim();
  if (/^`[^`]+`$/.test(s)) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Strips a leading numbered sub-list marker (`1. `, `2) `) from a non-heading
 * body line and re-applies Markdown emphasis/bullet/backtick normalization for
 * Tier A / Tier B classification only (never before `ROLE_SECTION_PATTERNS`).
 */
function normalizeBodyLineForClassification(norm: string): string {
  let s = norm;
  while (true) {
    const next = s.replace(/^\d+[.)]\s+/, "").trimStart();
    if (next === s) break;
    s = next;
  }
  return s === norm ? norm : normalizeLineForClassification(s);
}

const TIER_A_INTERRUPTED_RE =
  /outgoing (?:Lead|Peer|Supervisor) was interrupted during handoff extraction/i;

const TIER_A_SELF_REFUSAL_RE =
  /^(?:the handoff was not written\b|(?:(?:i['’]?m\s+)?(?:sorry|apologies|unfortunately|regrettably)(?:\s*[,.:;—–-]\s*|\s+)(?:but\s+)?)*(?:i|i['’]?m|i am|we|we['’]?re|we are)\s+(?:cannot|can['’]t|couldn['’]t|could not|(?:won['’]t|will not|wouldn['’]t|would not)(?:\s+be\s+able\s+to)?|am unable to|are unable to|not able to|unable to|refuse(?:\s+to)?|decline(?:\s+to)?|have to decline(?:\s+to)?)\s+(?:write|complete|produce|generate|create|provide|deliver|finish|submit|output|prepare)\s+(?:(?:a|an|this|the|my|our)\s+)?(?:(?:requested|full|complete|valid|final|continuity)\s+)*(?:handoff|handover|continuity(?:\s+(?:document|doc|report|summary|note))?|summary|reply|response)\b|(?:(?:i['’]?m\s+)?(?:sorry|apologies|unfortunately|regrettably)(?:\s*[,.:;—–-]\s*|\s+)(?:but\s+)?)*(?:i|i['’]?m|i am|we|we['’]?re|we are)\s+(?:cannot|can['’]t|couldn['’]t|could not|(?:won['’]t|will not|wouldn['’]t|would not)(?:\s+be\s+able\s+to)?|am unable to|are unable to|not able to|unable to|refuse(?:\s+to)?|decline(?:\s+to)?|have to decline(?:\s+to)?)\s+(?:write|complete|produce|generate|create|provide|deliver|finish)\s+(?:this|it)\s*[.!]?$|(?:(?:i['’]?m\s+)?(?:sorry|apologies|unfortunately|regrettably)(?:\s*[,.:;—–-]\s*|\s+)(?:but\s+)?)+(?:i|i['’]?m|i am|we|we['’]?re|we are)\s+(?:cannot|can['’]t|couldn['’]t|could not|(?:won['’]t|will not|wouldn['’]t|would not)(?:\s+be\s+able\s+to)?|am unable to|are unable to|not able to|unable to|do not have|don['’]t have|lack)\b|unable to\s+(?:write|complete|produce|generate|create|provide|deliver|finish|submit|output|prepare)\s+(?:(?:a|an|this|the|my|our)\s+)?(?:(?:requested|full|complete|valid|final|continuity)\s+)*(?:handoff|handover|continuity(?:\s+(?:document|doc|report|summary|note))?|summary|reply|response)\b)/i;

const TIER_B_PERMISSION_OS_RE =
  /^(?:permission denied|operation not permitted|access denied|eacces|eperm|enoent)\b/i;

const TIER_B_DIAGNOSTIC_PREFIX_RE =
  /^(?:[a-z]*error|failed|failure|unable|fatal|exception|traceback|abort(?:ed)?|denied|refused|blocked|timeout|timed out)\s*:/i;

const TIER_B_INABILITY_RE =
  /^(?:unable to\s+(?:write|complete|produce|generate|create|provide|access|read|verify|inspect|open|run|execute|connect|continue|proceed)\b|(?:i|i['’]?m|i am|we|we['’]?re|we are)\s+(?:cannot|can['’]t|couldn['’]t|could not|(?:won['’]t|will not|wouldn['’]t|would not)(?:\s+be\s+able\s+to)?|am unable to|are unable to|not able to|unable to|do not have|don['’]t have|lack)\b)/i;

const TIER_B_STACK_FRAME_RE = /^at\s+\S+\s+\([^)]+:\d+:\d+\)$/;

const TIER_B_PLACEHOLDER_RE =
  /^(?:(?:none|unknown|n\/?a|tbd|todo|nothing(?:\s+else)?|no\s+(?:items|issues|risks|dead\s+ends|open\s+questions|changes|updates|data|info|information))(?:\s*[.\-—–:;]*)|\((?:none|unknown|n\/?a|empty|clean|unavailable|none available|no items)\))$/i;

const TIER_B_FILLER_RE =
  /^(?:ok(?:ay)?|sure|yes|no|ack|understood|got it|will do|please retry|try again|please try again|see above|see below|same as above|here is the handoff|here is the summary)\s*[.!:]*$/i;

function isTierBNonSubstantiveLine(norm: string): boolean {
  if (!/[a-z0-9]/i.test(norm)) return true;
  return (
    TIER_B_PERMISSION_OS_RE.test(norm) ||
    TIER_B_DIAGNOSTIC_PREFIX_RE.test(norm) ||
    TIER_B_INABILITY_RE.test(norm) ||
    TIER_B_STACK_FRAME_RE.test(norm) ||
    TIER_B_PLACEHOLDER_RE.test(norm) ||
    TIER_B_FILLER_RE.test(norm)
  );
}

const ROLE_SECTION_PATTERNS: Record<HandoffRole, readonly RegExp[]> = {
  peer: [
    /^(?:#{1,3}\s+)?1\.\s+Remaining\s+Requirements\b/i,
    /^(?:#{1,3}\s+)?2\.\s+Dead\s+Ends\b/i,
    /^(?:#{1,3}\s+)?3\.\s+Read-First\s+Files\b/i,
    /^(?:#{1,3}\s+)?4\.\s+Completed(?:\s*&\s*Verified)?\b/i,
    /^(?:#{1,3}\s+)?5\.\s+Open\s+Risks\b/i,
  ],
  lead: [
    /^(?:#{1,3}\s+)?1\.\s+Current\s+Wave\b/i,
    /^(?:#{1,3}\s+)?2\.\s+Open\s+Questions\b/i,
    /^(?:#{1,3}\s+)?3\.\s+Dead\s+Ends\b/i,
    /^(?:#{1,3}\s+)?4\.\s+Read-First\s+Files\b/i,
    /^(?:#{1,3}\s+)?5\.\s+Key\s+Technical\s+Findings\b/i,
  ],
  supervisor: [
    /^(?:#{1,3}\s+)?1\.\s+Owner\s+Goals\b/i,
    /^(?:#{1,3}\s+)?2\.\s+Open\s+Questions\b/i,
    /^(?:#{1,3}\s+)?3\.\s+Decisions\s+Taken\b/i,
    /^(?:#{1,3}\s+)?4\.\s+Active\s+Seat\b/i,
    /^(?:#{1,3}\s+)?5\.\s+Next\s+Action\b/i,
  ],
};

/**
 * Validates that an extracted continuity reply is structurally sound:
 * non-empty, multi-line, non-refusal, non-interrupted, non-echoed extraction
 * prompt, containing >= 2 expected numbered section headings (`1.`..`5.`) for
 * the role plus >= 1 substantive body line inside a section outside closed
 * fenced code blocks. Strictly structural per ADR 0070 (zero server-side
 * tool-name regex scrubbing).
 */
export function validHandoffText(
  text: string | null | undefined,
  options?: { role?: HandoffRole },
): text is string {
  if (!text?.trim()) return false;
  const trimmed = text.trim();
  if (!trimmed.includes("\n")) return false;
  if (isExtractionPromptEcho(trimmed)) return false;

  const rawLines = trimmed.split(/\r?\n/);
  const closedFenceMask = computeClosedFenceMask(rawLines);

  const rolesToCheck: readonly HandoffRole[] =
    options?.role !== undefined ? [options.role] : (["peer", "lead", "supervisor"] as const);
  const roleHeadingMatched = new Map<HandoffRole, Set<number>>(
    rolesToCheck.map((role) => [role, new Set<number>()]),
  );

  let seenSectionHeading = false;
  let sectionSubstantiveCount = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    if (closedFenceMask[i]) continue;
    const norm = normalizeLineForClassification(rawLines[i]!);
    if (norm === "") continue;

    if (TIER_A_INTERRUPTED_RE.test(norm)) return false;
    if (TIER_A_SELF_REFUSAL_RE.test(norm)) return false;

    let matchedRoleHeading = false;
    for (const role of rolesToCheck) {
      const patterns = ROLE_SECTION_PATTERNS[role];
      for (let pIdx = 0; pIdx < patterns.length; pIdx += 1) {
        if (patterns[pIdx]!.test(norm)) {
          roleHeadingMatched.get(role)!.add(pIdx);
          matchedRoleHeading = true;
        }
      }
    }
    if (matchedRoleHeading) {
      seenSectionHeading = true;
      continue;
    }
    if (/^#{1,6}\s+\S+/.test(norm)) {
      continue;
    }

    const bodyNorm = normalizeBodyLineForClassification(norm);
    if (bodyNorm === "") continue;
    if (bodyNorm !== norm) {
      if (TIER_A_INTERRUPTED_RE.test(bodyNorm)) return false;
      if (TIER_A_SELF_REFUSAL_RE.test(bodyNorm)) return false;
    }

    if (isTierBNonSubstantiveLine(bodyNorm)) continue;

    if (seenSectionHeading) {
      sectionSubstantiveCount += 1;
    }
  }

  const hasRequiredHeadings = rolesToCheck.some(
    (role) => roleHeadingMatched.get(role)!.size >= 2,
  );
  if (!hasRequiredHeadings) return false;
  return sectionSubstantiveCount >= 1;
}

const SUBSTITUTE_SCAFFOLDING_HEADINGS = new Set([
  "active directive",
  "ledger digest",
  "project notebook",
  "dirty worktree delta",
  "git state",
  "open tasks",
  "recent timeline",
]);
const PRIOR_HANDOVER_HEADING = "prior handover";

function hasOnlyRefusalOrNonSubstantiveLines(text: string): boolean {
  const rawLines = text.split(/\r?\n/);
  const closedFenceMask = computeClosedFenceMask(rawLines);
  let hasSubstantive = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    if (closedFenceMask[i]) {
      hasSubstantive = true;
      continue;
    }
    const norm = normalizeLineForClassification(rawLines[i]!);
    if (norm === "") continue;
    if (TIER_A_INTERRUPTED_RE.test(norm) || TIER_A_SELF_REFUSAL_RE.test(norm)) {
      return true;
    }
    const bodyNorm = normalizeBodyLineForClassification(norm);
    if (bodyNorm === "") continue;
    if (bodyNorm !== norm && (TIER_A_INTERRUPTED_RE.test(bodyNorm) || TIER_A_SELF_REFUSAL_RE.test(bodyNorm))) {
      return true;
    }
    if (!isTierBNonSubstantiveLine(bodyNorm)) {
      hasSubstantive = true;
    }
  }
  return !hasSubstantive;
}

/**
 * Unwraps any outer `<!-- paseo-factory handoff: ... -->` metadata header and
 * `# Plugin-built handover` scaffolding (`## Active Directive`, `## Recent timeline`,
 * `## Dirty worktree delta`, `## Open Tasks`, `## Ledger digest`, `## Git state`,
 * `## Project notebook`), returning preserved `## Prior Handover` prose or
 * extracted handover content without recursively duplicating scaffolding.
 */
export function extractPriorHandoverBody(existingText: string, depth = 0): string | undefined {
  if (depth >= 5 || typeof existingText !== "string") return undefined;
  let body = parseHandoffFile(existingText).body;
  body = body.replace(/^<!--[^\n]*paseo-factory handoff:[^\n]*-->\s*/i, "").trim();
  if (body === "" || body === "(none available)" || body === "(none)") return undefined;
  if (isExtractionPromptEcho(body)) return undefined;

  if (!/^#\s+Plugin-built handover\b/im.test(body)) {
    if (hasOnlyRefusalOrNonSubstantiveLines(body)) return undefined;
    return body;
  }

  const lines = body.split(/\r?\n/);
  const closedFenceMask = computeClosedFenceMask(lines);
  let inPluginBuilt = false;
  let currentSection: "preamble" | "prior" | "scaffold" | "other" = "preamble";
  const priorLines: string[] = [];
  const otherLines: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!closedFenceMask[i]) {
      if (/^#\s+Plugin-built handover\b/i.test(line.trim())) {
        inPluginBuilt = true;
        currentSection = "scaffold";
        continue;
      }
      if (inPluginBuilt) {
        const headingMatch = /^##\s+(.+?)\s*$/.exec(line.trim());
        if (headingMatch !== null) {
          const headingKey = headingMatch[1]!.toLowerCase();
          if (headingKey === PRIOR_HANDOVER_HEADING) {
            currentSection = "prior";
            continue;
          }
          if (SUBSTITUTE_SCAFFOLDING_HEADINGS.has(headingKey)) {
            currentSection = "scaffold";
            continue;
          }
          if (currentSection !== "prior") {
            currentSection = "other";
            otherLines.push(line);
            continue;
          }
        }
      }
    }
    if (currentSection === "prior") {
      priorLines.push(line);
    } else if (currentSection === "preamble" || currentSection === "other") {
      otherLines.push(line);
    }
  }

  const priorText = priorLines.join("\n").trim();
  const unwrappedPrior =
    priorText !== "" && priorText !== "(none available)" && priorText !== "(none)"
      ? extractPriorHandoverBody(priorText, depth + 1)
      : undefined;

  const otherText = otherLines.join("\n").trim();
  const unwrappedOther =
    otherText !== "" &&
    otherText !== "(none available)" &&
    otherText !== "(none)" &&
    !isExtractionPromptEcho(otherText) &&
    !hasOnlyRefusalOrNonSubstantiveLines(otherText)
      ? otherText
      : undefined;

  if (unwrappedPrior !== undefined && unwrappedOther !== undefined) {
    return `${unwrappedOther}\n\n${unwrappedPrior}`;
  }
  return unwrappedPrior ?? unwrappedOther;
}
