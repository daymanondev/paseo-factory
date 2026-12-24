/**
 * Unified Peer prompt assembly (ADR 0075 Q6/Q11): single pure-Node source of
 * truth shared across the plugin server (`spool.ts`, `peer-handoff.ts`) via
 * `plugin/server/core/peer-prompt.ts` and the plain-JS CLIs (`driver.mjs`,
 * `bridge.mjs`) via `scripts/generate-policies.mjs` inline CJS closures.
 *
 * Strictly topology-blind (ADR 0069): never mentions Owner, Supervisor, Driver,
 * Factory CLI, GateQueue, or retired `agent_escalate_blocker`.
 */
import { isReadOnlyPeerDisposition, type PeerDisposition } from "./events.ts";
import {
  activeContractSnapshot,
  formatActiveContractDelta,
  formatDenialStallCitation,
  formatReopenIfBlock,
  PEER_PREMISE_CHECK_REMINDER,
  peerHandoffContinuationFooter,
  READ_ONLY_DISPOSITION_EVIDENCE,
  READ_ONLY_DISPOSITION_FENCE,
  readOnlyDispositionEvidence,
  renderPeerDispositionGuidance,
  type ContractSnapshotInput,
} from "./disposition-prompt.ts";

export {
  activeContractSnapshot,
  formatActiveContractDelta,
  formatDenialStallCitation,
  formatReopenIfBlock,
  PEER_PREMISE_CHECK_REMINDER,
  peerHandoffContinuationFooter,
  READ_ONLY_DISPOSITION_EVIDENCE,
  READ_ONLY_DISPOSITION_FENCE,
  readOnlyDispositionEvidence,
  renderPeerDispositionGuidance,
};
export type { ContractSnapshotInput };

const DRIVER_BRIEF_TEMPLATE = `Do the assigned work on branch \`<branch>\`. Use fast slice checks during TDD (never pre-run the full cumulative Gate); when done: commit, run
\`git rev-parse HEAD\`, then \`factory-claim --task <task-id> --sha <sha>\`, and end your turn immediately once \`queued\` (automated verification runs asynchronously).
If the result is RED: read the note line, fix, make a NEW commit, claim
again with the new sha. Never edit tests just to make them green.

Your shells under the daemon start without git/node/npm on PATH — export
PATH="<path>" first.`;

function driverReadOnlyBriefBody(task: string, pathValue: string, disposition: "architect" | "reviewer" | "scout"): string {
  return `This session is Read-Only (disposition ${disposition}): the
${READ_ONLY_DISPOSITION_FENCE} — edit no
files and make no commits. When done, call
\`factory-claim --task ${task} --outcome <complete|partial|blocked|reopen> --scope <text> --verification <text> --unknowns <text>\`
— no commit, no sha — putting the evidence your disposition owes into
\`verification\` and \`unknowns\`: ${READ_ONLY_DISPOSITION_EVIDENCE[disposition]}.

Your shells under the daemon start without git/node/npm on PATH — export
PATH="${pathValue}" first.`;
}

/** Canonical `Required skills to open first` line when Contract specifies explicit skills. */
export function formatRequiredSkillsLine(skills: readonly string[]): string {
  return `Required skills to open first: ${skills.join(", ")} (read ~/.agents/skills/<skill>/SKILL.md or .agents/skills/<skill>/SKILL.md before starting)`;
}

const DRIVER_DESIGNER_BRIEF_TEMPLATE = `Do the assigned design-in-code work on branch \`<branch>\`. Open relevant design skills, inspect all raw visual inputs first, render and visually self-critique full-res preview PNGs before claiming (never pre-run the full cumulative Gate); when done: commit, run
\`git rev-parse HEAD\`, then \`factory-claim --task <task-id> --sha <sha>\`, and end your turn immediately once \`queued\` (automated verification runs asynchronously).
If the result is RED: read the note line, fix, make a NEW commit, claim
again with the new sha. Never weaken linters or gates just to make them green.

Your shells under the daemon start without git/node/npm on PATH — export
PATH="<path>" first.`;

/** Lightweight skill-pack discipline line when Contract omits explicit skills. */
export function formatSkillDisciplineLine(packs?: readonly string[], disposition?: PeerDisposition | string): string {
  const habit = disposition === "designer" ? "frontend-design" : "tdd";
  return packs !== undefined && packs.length > 0
    ? `Skill discipline (${packs.join(", ")} pack active): apply ${habit} and open only the specific skill(s) in <available_skills> relevant to this task's slice — never bulk-read unrelated SKILL.md files.`
    : `Skill discipline: apply ${habit} and open only the specific skill(s) in <available_skills> relevant to this task's slice — never bulk-read unrelated SKILL.md files.`;
}

/**
 * Topology-blind denial-stall re-poke message for `plugin/bin/driver.mjs`,
 * directing the blocked Peer to `agent_ask` instead of leaking `Owner`.
 */
export function buildDriverRepokeText(task: string, rule: string): string {
  return `Your permit ask for task ${task} was denied (rule ${rule}). The turn ended without a Claim. Continue by a route that needs no denied permission and make your Claim — or call \`agent_ask\` with the blocking constraint instead of guessing.`;
}

export interface LinkedProjectManifestEntry {
  slug: string;
  role?: string;
  dependsOn: string[];
  root: string;
  headSha: string | null;
  contractPaths: string[];
  isPrimary?: boolean;
}

/** Sanitized, topology-blind technical findings extracted from a completed referenced Task. */
export interface ResolvedReferenceFinding {
  task: string;
  disposition: PeerDisposition;
  inlineBody: string;
  fullBody: string;
  truncated: boolean;
  overflowPath?: string;
}

const REFERENCE_FINDINGS_HEADING = "## Prior Technical Findings (Read-Only Context)";

/**
 * Formats sanitized prior technical findings (`scout` / `architect` / completed
 * tasks) for direct injection into Peer prompts. Strictly topology-blind.
 */
export function formatReferenceFindingsBlock(findings?: readonly ResolvedReferenceFinding[]): string {
  if (!Array.isArray(findings) || findings.length === 0) return "";
  const lines = [
    REFERENCE_FINDINGS_HEADING,
    "Use these verified `file:line` coordinates directly (read targeted line ranges instead of re-scanning the repo or re-reading sibling repos). Verify before editing and call `agent_ask` if any coordinate contradicts the codebase.",
  ];
  for (const finding of findings) {
    lines.push("", finding.inlineBody);
    if (finding.overflowPath !== undefined && finding.overflowPath.trim() !== "") {
      lines.push(`(Full sanitized findings saved in \`${finding.overflowPath}\` — read targeted ranges if needed.)`);
    }
  }
  return lines.join("\n");
}

/**
 * Formats an SLP-blind read-only Linked Projects Manifest for Peer prompts.
 * Omits all SLP topology terms (`Owner`, `Supervisor`, `Driver`, `Factory CLI`,
 * `GateQueue`, `agent_escalate_blocker`). Returns `""` when empty (`N = 1`).
 */
export function formatLinkedProjectsBlock(linkedProjects?: readonly LinkedProjectManifestEntry[]): string {
  if (!Array.isArray(linkedProjects) || linkedProjects.length === 0) return "";
  const lines = [
    "## Linked Projects (Read-Only Contracts)",
    "Inspect declared sibling contract paths read-only via `linked_list_files` / `linked_read_file` (never write outside this Task worktree):",
  ];
  for (const entry of linkedProjects) {
    const roleLabel = entry.role ? `role=${entry.role}, ` : "";
    const depsLabel = entry.dependsOn.length > 0 ? entry.dependsOn.join(",") : "none";
    const headLabel = entry.headSha ? entry.headSha.slice(0, 7) : "unborn";
    const contractsLabel = entry.contractPaths.length > 0 ? entry.contractPaths.join(", ") : "(none)";
    lines.push(
      `- ${entry.slug} (${roleLabel}dependsOn=[${depsLabel}], head=${headLabel}, root=${entry.root}, contracts=[${contractsLabel}])`,
    );
  }
  return lines.join("\n");
}

export interface DriverPeerPromptInput {
  task: string;
  pathValue: string;
  description?: string | null;
  skills?: readonly string[];
  branch?: string;
  disposition?: PeerDisposition | string;
  reopenConditions?: readonly string[];
  linkedProjects?: readonly LinkedProjectManifestEntry[];
  referenceFindings?: readonly ResolvedReferenceFinding[];
}

function asReadOnlyDisposition(value: string | undefined): "architect" | "reviewer" | "scout" | undefined {
  if (value === "architect" || value === "reviewer" || value === "scout") {
    return value;
  }
  return undefined;
}

/** Canonical driver brief builder (`plugin/bin/driver.mjs` `renderBrief`). */
export function buildDriverPeerPrompt(input: DriverPeerPromptInput): string {
  const branch = input.branch ?? input.task;
  const effectiveDisposition =
    typeof input.disposition === "string" && input.disposition !== "" ? input.disposition : "engineer";
  const readOnlyDisposition = asReadOnlyDisposition(effectiveDisposition);
  const body =
    readOnlyDisposition !== undefined
      ? driverReadOnlyBriefBody(input.task, input.pathValue, readOnlyDisposition)
      : (effectiveDisposition === "designer" ? DRIVER_DESIGNER_BRIEF_TEMPLATE : DRIVER_BRIEF_TEMPLATE)
          .replaceAll("<branch>", branch)
          .replaceAll("<task-id>", input.task)
          .replace('PATH="<path>" first.', `PATH="${input.pathValue}" first.`);
  const guidance = renderPeerDispositionGuidance(
    readOnlyDisposition ?? (effectiveDisposition === "designer" ? "designer" : "engineer"),
  );
  let brief = `${body}\n\n${guidance}`;
  if (input.description !== undefined && input.description !== null) {
    brief = `Task: ${input.description}\n\n${brief}`;
  }
  if (effectiveDisposition !== "engineer") {
    brief = `Disposition: ${effectiveDisposition}\n\n${brief}`;
  }
  if (Array.isArray(input.skills) && input.skills.length > 0) {
    brief = `${formatRequiredSkillsLine(input.skills)}\n\n${brief}`;
  }
  const linkedBlock = formatLinkedProjectsBlock(input.linkedProjects);
  if (linkedBlock !== "") {
    brief = `${brief}\n\n${linkedBlock}`;
  }
  const refBlock = formatReferenceFindingsBlock(input.referenceFindings);
  if (refBlock !== "") {
    brief = `${brief}\n\n${refBlock}`;
  }
  const reopenIf = formatReopenIfBlock(input.reopenConditions);
  if (reopenIf !== "") {
    brief = `${brief}\n\n${reopenIf}`;
  }
  return `${brief}\n\n${PEER_PREMISE_CHECK_REMINDER}`;
}

export interface BridgePeerPromptInput {
  task: string;
  description?: string;
  skills?: readonly string[];
  disposition?: PeerDisposition | string;
  scope?: readonly string[];
  artifact?: string;
  reopenConditions?: readonly string[];
  linkedProjects?: readonly LinkedProjectManifestEntry[];
  referenceFindings?: readonly ResolvedReferenceFinding[];
}

/** Canonical MCP bridge fallback Peer prompt builder (`plugin/bin/bridge.mjs`). */
export function buildBridgePeerPrompt(input: BridgePeerPromptInput): string {
  const promptParts: string[] = [];
  if (Array.isArray(input.skills) && input.skills.length > 0) {
    promptParts.push(formatRequiredSkillsLine(input.skills));
  }
  if (typeof input.description === "string" && input.description.trim() !== "") {
    promptParts.push(`Task (${input.task}): ${input.description.trim()}`);
  }
  if (typeof input.disposition === "string" && input.disposition !== "" && input.disposition !== "engineer") {
    promptParts.push(`Disposition: ${input.disposition}`);
  }
  if (Array.isArray(input.scope) && input.scope.length > 0) {
    promptParts.push(`Allowed scope: ${input.scope.join(", ")}`);
  }
  const artifactClause =
    typeof input.artifact === "string" && input.artifact.trim() !== ""
      ? `produce artifact ${input.artifact} and `
      : "";
  const readOnlyDisposition = asReadOnlyDisposition(input.disposition);
  const effectiveWritableDisposition = input.disposition === "designer" ? "designer" : "engineer";
  const readOnlyEvidence =
    readOnlyDisposition !== undefined ? READ_ONLY_DISPOSITION_EVIDENCE[readOnlyDisposition] : undefined;
  promptParts.push(
    readOnlyEvidence === undefined
      ? effectiveWritableDisposition === "designer"
        ? `Execute task ${input.task}: ${artifactClause}inspect all raw visual inputs, design in code with \`frontend-design\`, render and visually self-critique full-res preview PNGs (never pre-run the full cumulative Gate), commit on branch factory/${input.task}, call agent_claim (automated verification runs asynchronously), and end your turn immediately once \`queued\`.`
        : `Execute task ${input.task}: ${artifactClause}run fast slice checks during TDD (never pre-run the full cumulative Gate), commit on branch factory/${input.task}, call agent_claim (automated verification runs asynchronously), and end your turn immediately once \`queued\`.`
      : `Execute task ${input.task}: this session is Read-Only (disposition ${readOnlyDisposition}) — ${READ_ONLY_DISPOSITION_FENCE}; never commit, never edit files. Call agent_claim with no commit and no sha, supplying \`outcome\`, \`scope\`, \`verification\`, and \`unknowns\` carrying your ${readOnlyDisposition} evidence: ${readOnlyEvidence}.`,
  );
  promptParts.push(renderPeerDispositionGuidance(readOnlyDisposition ?? effectiveWritableDisposition));
  const linkedBlock = formatLinkedProjectsBlock(input.linkedProjects);
  if (linkedBlock !== "") {
    promptParts.push(linkedBlock);
  }
  const refBlock = formatReferenceFindingsBlock(input.referenceFindings);
  if (refBlock !== "") {
    promptParts.push(refBlock);
  }
  const reopenIfBlock = formatReopenIfBlock(input.reopenConditions);
  if (reopenIfBlock !== "") {
    promptParts.push(reopenIfBlock);
  }
  promptParts.push(PEER_PREMISE_CHECK_REMINDER);
  return promptParts.join("\n\n");
}

/**
 * Strips the Contract's `description` payload when checking whether a Peer
 * prompt already contains structural headers or footers, so adversarial text
 * inside `Contract.description` cannot spoof and suppress real guidance or
 * `Skill discipline` injection.
 */
export function stripPeerDescriptionForCheck(prompt: string, task: string, description?: string): string {
  if (typeof description !== "string") return prompt;
  const trimmed = description.trim();
  if (trimmed === "") return prompt;

  let stripped = prompt;
  let matchedTaskHeader = false;
  const headerPrefixes = [`Task (${task}): `, "Task: "];
  const variants = description === trimmed ? [description] : [description, trimmed];

  for (const prefix of headerPrefixes) {
    for (const variant of variants) {
      const target = `${prefix}${variant}`;
      const atStart = stripped.startsWith(target);
      const sepTarget = `\n\n${target}`;
      const hasMid = stripped.includes(sepTarget);
      if (atStart || hasMid) {
        matchedTaskHeader = true;
        if (atStart) {
          stripped = `${prefix}${stripped.slice(target.length)}`;
        }
        if (hasMid) {
          stripped = stripped.replaceAll(sepTarget, `\n\n${prefix}`);
        }
      }
    }
  }

  if (!matchedTaskHeader && (trimmed.length >= 12 || trimmed.includes("\n"))) {
    stripped = stripped.replaceAll(description, "");
    if (trimmed !== description) {
      stripped = stripped.replaceAll(trimmed, "");
    }
  }
  return stripped;
}

export interface EnrichSpoolPeerPromptInput {
  task: string;
  prompt: string;
  contract?: Pick<ContractSnapshotInput, "description" | "skills" | "disposition" | "scope" | "reopenConditions" | "referenceTasks">;
  skillPacks?: readonly string[];
  linkedProjects?: readonly LinkedProjectManifestEntry[];
  referenceFindings?: readonly ResolvedReferenceFinding[];
}

/**
 * Enriches an incoming Spool `spawn` Peer prompt against `contract` without
 * relying on `startsWith("Execute task ...")` and without letting
 * `Contract.description` spoof structural sections.
 */
export function enrichSpoolPeerPrompt(input: EnrichSpoolPeerPromptInput): string {
  const { task, prompt, contract, skillPacks } = input;
  if (contract === undefined) return prompt;

  const outsideDesc = stripPeerDescriptionForCheck(prompt, task, contract.description);
  const prefix: string[] = [];

  const hasRequiredSkills = /(?:^|\n\n)Required skills to open first:/.test(outsideDesc);
  const hasSkillDiscipline = /(?:^|\n\n)Skill discipline(?:\s*\([^)]+\))?:/.test(outsideDesc);
  if (contract.skills !== undefined && contract.skills.length > 0) {
    if (!hasRequiredSkills) {
      prefix.push(formatRequiredSkillsLine(contract.skills));
    }
  } else if (!hasRequiredSkills && !hasSkillDiscipline) {
    prefix.push(formatSkillDisciplineLine(skillPacks, contract.disposition));
  }

  if (
    contract.description !== undefined &&
    contract.description.trim() !== "" &&
    !/(?:^|\n\n)Task(?:\s*\([^)]+\))?:/.test(outsideDesc)
  ) {
    prefix.push(`Task (${task}): ${contract.description.trim()}`);
  }

  if (contract.disposition !== undefined && contract.disposition !== "engineer" && !/(?:^|\n\n)Disposition:\s*/.test(outsideDesc)) {
    prefix.push(`Disposition: ${contract.disposition}`);
  }

  if (contract.scope !== undefined && contract.scope.length > 0 && !/(?:^|\n\n)Allowed scope:\s*/.test(outsideDesc)) {
    prefix.push(`Allowed scope: ${contract.scope.join(", ")}`);
  }

  const missingMiddle: string[] = [];
  if (!/(?:^|\n\n)Disposition guidance \(/.test(outsideDesc)) {
    missingMiddle.push(renderPeerDispositionGuidance(contract.disposition));
  }
  const linkedBlock = formatLinkedProjectsBlock(input.linkedProjects);
  if (linkedBlock !== "" && !/(?:^|\n\n)## Linked Projects \(Read-Only Contracts\)/.test(outsideDesc)) {
    missingMiddle.push(linkedBlock);
  }
  const refBlock = formatReferenceFindingsBlock(input.referenceFindings);
  if (refBlock !== "" && !/(?:^|\n\n)## Prior Technical Findings \(Read-Only Context\)/.test(outsideDesc)) {
    missingMiddle.push(refBlock);
  }
  const reopenBlock = formatReopenIfBlock(contract.reopenConditions);
  if (reopenBlock !== "" && !outsideDesc.includes(reopenBlock) && !/(?:^|\n\n)Reopen if:/.test(outsideDesc)) {
    missingMiddle.push(reopenBlock);
  }

  const needsReminder = !outsideDesc.includes(PEER_PREMISE_CHECK_REMINDER) && !/\bagent_ask\b/.test(outsideDesc);

  let bodyWithSuffix = prompt;
  if (
    missingMiddle.length > 0 &&
    !needsReminder &&
    outsideDesc.trimEnd().endsWith(PEER_PREMISE_CHECK_REMINDER)
  ) {
    const reminderIndex = bodyWithSuffix.lastIndexOf(PEER_PREMISE_CHECK_REMINDER);
    if (reminderIndex !== -1) {
      const before = bodyWithSuffix.slice(0, reminderIndex).trimEnd();
      const after = bodyWithSuffix.slice(reminderIndex);
      bodyWithSuffix = [before, ...missingMiddle, after].filter((part) => part !== "").join("\n\n");
    } else {
      bodyWithSuffix = [bodyWithSuffix.trimEnd(), ...missingMiddle].filter((part) => part !== "").join("\n\n");
    }
  } else {
    const trailing = [...missingMiddle, ...(needsReminder ? [PEER_PREMISE_CHECK_REMINDER] : [])];
    if (trailing.length > 0) {
      bodyWithSuffix = [bodyWithSuffix.trimEnd(), ...trailing].filter((part) => part !== "").join("\n\n");
    }
  }

  return [...prefix, bodyWithSuffix].filter((part) => part !== "").join("\n\n");
}

/**
 * Ensures `Disposition guidance (...)` is present outside `contract.description`
 * in `createTaskPeer`, inserting it before trailing `PEER_PREMISE_CHECK_REMINDER`
 * when present. Never appends `renderPeerSkillScope` (owned solely by `roles.ts`).
 */
export function ensurePeerDispositionGuidance(
  prompt: string,
  task: string,
  contract?: Pick<ContractSnapshotInput, "description" | "disposition">,
): string {
  if (contract === undefined) return prompt;
  const outsideDesc = stripPeerDescriptionForCheck(prompt, task, contract.description);
  if (/(?:^|\n\n)Disposition guidance \(/.test(outsideDesc)) {
    return prompt;
  }
  const guidance = renderPeerDispositionGuidance(contract.disposition);
  if (outsideDesc.includes(PEER_PREMISE_CHECK_REMINDER)) {
    const reminderIndex = prompt.lastIndexOf(PEER_PREMISE_CHECK_REMINDER);
    if (reminderIndex !== -1) {
      const before = prompt.slice(0, reminderIndex).trimEnd();
      const after = prompt.slice(reminderIndex);
      return before === "" ? `${guidance}\n\n${after}` : `${before}\n\n${guidance}\n\n${after}`;
    }
  }
  return `${prompt.trimEnd()}\n\n${guidance}`;
}

export interface PeerContinuationPromptInput {
  task: string;
  contract: ContractSnapshotInput;
  digest: string;
  handoffPath: string;
  handoffBody: string;
  linkedProjects?: readonly LinkedProjectManifestEntry[];
  referenceFindings?: readonly ResolvedReferenceFinding[];
}

/** Canonical Peer-2 automatic handoff continuation prompt builder (`plugin/server/peer-handoff.ts`). */
export function buildPeerContinuationPrompt(input: PeerContinuationPromptInput): string {
  const { task, contract, digest, handoffPath, handoffBody } = input;
  const disposition = contract.disposition ?? "engineer";
  const readOnlyEvidence = readOnlyDispositionEvidence(contract.disposition);
  const reopenBlock = formatReopenIfBlock(contract.reopenConditions);
  const linkedBlock = formatLinkedProjectsBlock(input.linkedProjects);
  const refBlock = formatReferenceFindingsBlock(input.referenceFindings);
  return [
    `# Peer handoff — Task ${task}`,
    "You are the fresh successor Peer at 0% context. Continue from the existing Task worktree state; preserve completed work and uncommitted edits.",
    "## Active Contract Brief",
    `Disposition: ${disposition}${readOnlyEvidence === undefined ? "" : " (Read-Only)"}`,
    renderPeerDispositionGuidance(disposition),
    contract.description ?? "(no description)",
    `Allowed scope: ${contract.scope?.join(", ") ?? "the Task worktree"}`,
    `Required skills: ${contract.skills?.join(", ") ?? "role defaults"}`,
    `Gate: ${readOnlyEvidence !== undefined && contract.gate.trim() === "" ? "(none)" : contract.gate}`,
    ...(linkedBlock === "" ? [] : [linkedBlock]),
    ...(refBlock === "" ? [] : [refBlock]),
    ...(reopenBlock === "" ? [] : [reopenBlock]),
    "## Machine-Verified Worktree Digest",
    digest,
    `## Outgoing Peer Handoff (${handoffPath})`,
    handoffBody,
    peerHandoffContinuationFooter(contract.disposition),
  ].join("\n\n");
}
