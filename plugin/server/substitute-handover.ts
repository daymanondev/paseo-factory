import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { TaskView } from "../shared/view.ts";
import { ACTIVE_DIRECTIVE_MAX_BYTES, elideDirectiveMiddle } from "./core/mailbox.ts";
import { capHandoffText, extractPriorHandoverBody, isExtractionPromptEcho } from "./handoff-text.ts";

export const MIN_TIMELINE_ENTRIES = 16;
export const DEFAULT_TIMELINE_ENTRIES = 20;

export { extractPriorHandoverBody };

/**
 * Extracts only human-readable `user_message` and `assistant_message` text
 * from heterogeneous timeline entries, stripping tool blobs and echoed
 * plugin handoff extraction prompts. Defaults to `DEFAULT_TIMELINE_ENTRIES` (20).
 */
export function extractCleanTimelineText(
  entries: readonly unknown[],
  options?: { maxEntries?: number },
): string {
  const messages: string[] = [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object") continue;
    const candidate =
      "item" in entry && entry.item !== null && typeof entry.item === "object"
        ? entry.item
        : entry;
    const type = (candidate as { type?: unknown }).type;
    const text = (candidate as { text?: unknown }).text;
    if ((type !== "user_message" && type !== "assistant_message") || typeof text !== "string") {
      continue;
    }
    const trimmed = text.trim();
    if (trimmed === "" || isExtractionPromptEcho(trimmed)) continue;
    const collapsed = trimmed.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
    const speaker = type === "user_message" ? "User" : "Assistant";
    messages.push(`${speaker}: ${collapsed}`);
  }
  const maxEntries = options?.maxEntries ?? DEFAULT_TIMELINE_ENTRIES;
  const bounded = maxEntries <= 0 ? [] : messages.slice(-maxEntries);
  return bounded.join("\n\n");
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === "") return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const chars = [...text];
  let start = chars.length;
  let bytes = 0;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const chBytes = Buffer.byteLength(chars[i]!, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    start = i;
  }
  return chars.slice(start).join("");
}

function trimLinesOldestFirst(lines: readonly string[], sep: string, maxBytes: number): string {
  if (maxBytes <= 0 || lines.length === 0) return "";
  const sepBytes = Buffer.byteLength(sep, "utf8");
  const kept: string[] = [];
  let usedBytes = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const entry = lines[i]!;
    const entryBytes = Buffer.byteLength(entry, "utf8");
    const extra = kept.length > 0 ? sepBytes : 0;
    if (usedBytes + extra + entryBytes > maxBytes) break;
    kept.push(entry);
    usedBytes += extra + entryBytes;
  }
  if (kept.length > 0) {
    kept.reverse();
    return kept.join(sep);
  }
  const newest = lines[lines.length - 1]!;
  if (sep !== "\n" && newest.includes("\n")) {
    return trimLinesOldestFirst(newest.split("\n"), "\n", maxBytes);
  }
  return sliceUtf8Suffix(newest, maxBytes);
}

function trimTimelineOldestFirst(timeline: string, maxBodyBytes: number): string {
  if (maxBodyBytes <= 0) return "";
  if (Buffer.byteLength(timeline, "utf8") <= maxBodyBytes) return timeline;

  const speakerBlocks = timeline.split(/\n\n(?=(?:User|Assistant): )/);
  if (speakerBlocks.length > 1) {
    const first = speakerBlocks[0]!;
    const hasNoticePrefix = !/^(?:User|Assistant): /.test(first);
    if (hasNoticePrefix) {
      const noticeBytes = Buffer.byteLength(first, "utf8");
      if (noticeBytes + 2 < maxBodyBytes && noticeBytes <= Math.floor(maxBodyBytes * 0.6)) {
        const restBudget = maxBodyBytes - noticeBytes - 2;
        const trimmedRest = trimLinesOldestFirst(speakerBlocks.slice(1), "\n\n", restBudget);
        return trimmedRest !== "" ? `${first}\n\n${trimmedRest}` : first;
      }
      return capHandoffText(first, maxBodyBytes);
    }
    return trimLinesOldestFirst(speakerBlocks, "\n\n", maxBodyBytes);
  }

  if (timeline.includes("\n\n")) {
    return trimLinesOldestFirst(timeline.split("\n\n"), "\n\n", maxBodyBytes);
  }
  if (timeline.includes("\n")) {
    return trimLinesOldestFirst(timeline.split("\n"), "\n", maxBodyBytes);
  }
  return sliceUtf8Suffix(timeline, maxBodyBytes);
}

function extractDirtyWorktreeDelta(git: string): string {
  if (!git || git.trim() === "") return "(none available)";
  const lines = git.split(/\r?\n/);
  const dirtyIdx = lines.findIndex((line) => /^Dirty files:\s*/i.test(line));
  if (dirtyIdx >= 0) {
    const inline = lines[dirtyIdx]!.replace(/^Dirty files:\s*/i, "").trim();
    const rest = lines.slice(dirtyIdx + 1).join("\n").trim();
    const combined = [inline, rest].filter(Boolean).join("\n");
    return combined || "(clean)";
  }
  const filtered = lines
    .filter((line) => !/^(?:Branch|HEAD):/i.test(line.trim()))
    .join("\n")
    .trim();
  return filtered || "(clean)";
}

/**
 * Reads the first non-empty prior handover excerpt across candidate `.md` or
 * `-extraction.json` paths (`.prior` / `.text`), stripping outer metadata headers
 * and `# Plugin-built handover` scaffolding so repeated archives preserve prior
 * knowledge without recursive duplication.
 */
export function readPriorHandoverExcerpt(paths: readonly string[]): string | undefined {
  for (const path of paths) {
    if (typeof path !== "string" || path.trim() === "") continue;
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    if (path.endsWith(".json")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (parsed === null || typeof parsed !== "object") continue;
      const record = parsed as { prior?: unknown; text?: unknown };
      for (const candidate of [record.prior, record.text]) {
        if (typeof candidate !== "string") continue;
        const extracted = extractPriorHandoverBody(candidate);
        if (extracted !== undefined) return extracted;
      }
      continue;
    }
    const extracted = extractPriorHandoverBody(raw);
    if (extracted !== undefined) return extracted;
  }
  return undefined;
}

export interface SubstituteHandoverInput {
  digest: string;
  notebook?: string;
  git: string;
  tasks: string;
  timeline: string;
  maxBytes: number;
  omitKickoffDuplicates?: boolean;
  activeDirective?: string | null;
  priorHandover?: string | null;
}

function renderSection(title: string, body: string): string {
  return `## ${title}\n${body}`;
}

function allocateEvidenceSections(
  specs: readonly [string, string][],
  maxTotalBytes: number,
): string[] {
  if (specs.length === 0 || maxTotalBytes <= 0) return [];
  const natural = specs.map(([title, body]) => renderSection(title, body));
  const sepTotal = Math.max(0, specs.length - 1) * 2;
  const naturalSum = natural.reduce((sum, sec) => sum + Buffer.byteLength(sec, "utf8"), 0) + sepTotal;
  if (naturalSum <= maxTotalBytes) {
    return natural;
  }

  const headerBytes = specs.map(([title]) => Buffer.byteLength(`## ${title}\n`, "utf8"));
  const totalHeaders = headerBytes.reduce((a, b) => a + b, 0) + sepTotal;
  const bodyBudgetTotal = Math.max(0, maxTotalBytes - totalHeaders);

  const indexed = specs.map(([title, body], idx) => ({
    idx,
    title,
    body,
    bytes: Buffer.byteLength(body, "utf8"),
  }));
  const sorted = [...indexed].sort((a, b) => a.bytes - b.bytes);
  const budgets = new Array<number>(specs.length).fill(0);
  let remainingBody = bodyBudgetTotal;
  for (let i = 0; i < sorted.length; i += 1) {
    const item = sorted[i]!;
    const remCount = sorted.length - i;
    const share = Math.floor(remainingBody / remCount);
    const allocated = Math.min(item.bytes, share);
    budgets[item.idx] = allocated;
    remainingBody -= allocated;
  }

  const rendered: string[] = [];
  let usedBytes = 0;
  for (let i = 0; i < specs.length; i += 1) {
    const [title, body] = specs[i]!;
    const secSep = rendered.length > 0 ? 2 : 0;
    const availForSec = maxTotalBytes - usedBytes - secSep;
    if (availForSec <= headerBytes[i]!) break;
    const targetBodyBudget = Math.min(budgets[i]!, availForSec - headerBytes[i]!);
    const cappedBody =
      Buffer.byteLength(body, "utf8") <= targetBodyBudget
        ? body
        : capHandoffText(body, targetBodyBudget);
    const section = renderSection(title, cappedBody || "(none available)");
    const sectionBytes = Buffer.byteLength(section, "utf8");
    if (usedBytes + secSep + sectionBytes > maxTotalBytes) {
      const clamped = capHandoffText(section, availForSec);
      if (clamped !== "") {
        rendered.push(clamped);
        usedBytes += secSep + Buffer.byteLength(clamped, "utf8");
      }
      break;
    }
    rendered.push(section);
    usedBytes += secSep + sectionBytes;
  }
  return rendered;
}

/** Shared continuity document for a dead or unresponsive Supervisor, Lead or Peer. */
export function buildSubstituteHandover(input: SubstituteHandoverInput): string {
  if (input.maxBytes <= 0) return "";
  const docHeader = "# Plugin-built handover\n\n";
  const docHeaderBytes = Buffer.byteLength(docHeader, "utf8");
  if (input.maxBytes <= docHeaderBytes + 16) {
    return capHandoffText("# Plugin-built handover", input.maxBytes);
  }

  let remaining = input.maxBytes - docHeaderBytes;
  const placedSections: string[] = [];
  const pushSection = (section: string): void => {
    const sep = placedSections.length > 0 ? 2 : 0;
    const bytes = Buffer.byteLength(section, "utf8");
    if (sep + bytes <= remaining) {
      placedSections.push(section);
      remaining -= sep + bytes;
    }
  };

  // Priority 1: Active Directive (Lead only when non-empty; middle-elided <= 2,560 bytes)
  const rawDirective = typeof input.activeDirective === "string" ? input.activeDirective.trim() : "";
  if (rawDirective !== "") {
    const dirHeaderBytes = Buffer.byteLength("## Active Directive\n", "utf8");
    const maxDirectiveCap =
      input.maxBytes >= ACTIVE_DIRECTIVE_MAX_BYTES + 512
        ? ACTIVE_DIRECTIVE_MAX_BYTES
        : Math.max(0, Math.floor(remaining * 0.45) - dirHeaderBytes);
    const directiveBodyBudget = Math.min(ACTIVE_DIRECTIVE_MAX_BYTES, maxDirectiveCap, Math.max(0, remaining - dirHeaderBytes));
    if (directiveBodyBudget > 0) {
      const elided = elideDirectiveMiddle(rawDirective, directiveBodyBudget);
      if (elided !== "") {
        pushSection(renderSection("Active Directive", elided));
      }
    }
  }

  // Prepare Priority 3 (Evidence) specs to reserve minimum essential space ahead of Priority 2 sizing
  const evidenceSpecs: [string, string][] =
    input.omitKickoffDuplicates === true
      ? [
          ["Dirty worktree delta", extractDirtyWorktreeDelta(input.git) || "(none available)"],
          ["Open Tasks", input.tasks || "(none available)"],
        ]
      : [
          ["Ledger digest", input.digest || "(none available)"],
          ...(input.notebook === undefined
            ? []
            : [["Project notebook", input.notebook || "(none available)"] as [string, string]]),
          ["Git state", input.git || "(none available)"],
          ["Open Tasks", input.tasks || "(none available)"],
        ];
  const naturalEvidenceBytes =
    evidenceSpecs.reduce((sum, [t, b]) => sum + Buffer.byteLength(renderSection(t, b), "utf8"), 0) +
    Math.max(0, evidenceSpecs.length - 1) * 2;
  const evidenceReserve =
    remaining >= 512
      ? Math.min(naturalEvidenceBytes, Math.max(Math.min(naturalEvidenceBytes, 256), Math.floor(remaining * 0.35)))
      : Math.min(naturalEvidenceBytes, Math.floor(remaining * 0.4));

  // Priority 2: Prior Handover (bounded proportionally so never erased by Recent timeline noise)
  const cleanedPrior =
    typeof input.priorHandover === "string" ? extractPriorHandoverBody(input.priorHandover) : undefined;
  if (cleanedPrior !== undefined && cleanedPrior !== "") {
    const priorSep = placedSections.length > 0 ? 2 : 0;
    const priorHeaderBytes = Buffer.byteLength("## Prior Handover\n", "utf8");
    const evidenceSep = evidenceSpecs.length > 0 ? 2 : 0;
    const priorMaxBody = Math.max(0, remaining - priorSep - priorHeaderBytes - evidenceReserve - evidenceSep);
    if (priorMaxBody >= 64) {
      const priorBody =
        Buffer.byteLength(cleanedPrior, "utf8") <= priorMaxBody
          ? cleanedPrior
          : capHandoffText(cleanedPrior, priorMaxBody);
      if (priorBody !== "") {
        pushSection(renderSection("Prior Handover", priorBody));
      }
    }
  }

  // Priority 3: Dirty worktree delta / Open Tasks / Ledger digest / Project notebook / Git state
  const evidenceSep = placedSections.length > 0 ? 2 : 0;
  const evidenceBudget = Math.max(0, remaining - evidenceSep);
  for (const sec of allocateEvidenceSections(evidenceSpecs, evidenceBudget)) {
    pushSection(sec);
  }

  // Priority 4: Recent timeline (<= 20 clean entries trimmed from oldest end first to fit remaining budget)
  const tlSep = placedSections.length > 0 ? 2 : 0;
  const tlHeaderBytes = Buffer.byteLength("## Recent timeline\n", "utf8");
  const tlBodyBudget = remaining - tlSep - tlHeaderBytes;
  if (tlBodyBudget > 0) {
    const rawTimeline = input.timeline || "(none available)";
    const trimmedTimeline = trimTimelineOldestFirst(rawTimeline, tlBodyBudget);
    if (trimmedTimeline !== "") {
      pushSection(renderSection("Recent timeline", trimmedTimeline));
    }
  }

  let result = docHeader + placedSections.join("\n\n");
  if (Buffer.byteLength(result, "utf8") > input.maxBytes) {
    result = capHandoffText(result, input.maxBytes);
  }
  return result;
}

export function readNotebook(path: string): string {
  try { return readFileSync(path, "utf8"); }
  catch { return "(no Project notebook)"; }
}

/** Bounded, read-only git observation at the root/worktree relevant to the seat. */
export function readHandoverGit(root: string): string {
  const git = (args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 5000 });
    return result.status === 0 ? result.stdout.trim() : "(unavailable)";
  };
  return `Branch: ${git(["branch", "--show-current"])}\nHEAD: ${git(["rev-parse", "HEAD"])}\nDirty files:\n${git(["status", "--short"]) || "(clean)"}`;
}

/** Open continuity work excludes both terminal Task outcomes. */
export function renderOpenTaskEvidence(tasks: readonly TaskView[]): string {
  return tasks.filter(task => task.status !== "accepted" && task.status !== "closed")
    .map(task => `${task.task}: ${task.status}; Attempts: ${task.attempts.length}`).join("\n");
}
