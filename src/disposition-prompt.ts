/**
 * Disposition-aware Peer prompt synthesis (v0.5.0 ticket 03, ADR 0054 §3):
 * the shared vocabulary the plugin-server prompt builders (the Spool re-poke
 * continuation and the Peer-mark (200k) handoff successor prompt) branch on. The
 * plain-JS CLIs (`plugin/bin/driver.mjs`, `plugin/bin/bridge.mjs`) carry their
 * own mirrors — they cannot import this module (ADR 0004).
 *
 * A read-only Peer (`scout | architect | reviewer`) is never told to commit:
 * every completion instruction names the `read-only-disposition-fence`, keeps
 * the claim invocation free of `commit` / `--sha`, and states the
 * disposition's own Paseo Room evidence expectations (ADR 0054 §2) so the
 * 6-Field Handoff carries actionable findings.
 */
import { isReadOnlyPeerDisposition, type PeerDisposition } from "./events.ts";
import type { ContractSet } from "./events.ts";

/** The read-only three's canonical evidence expectations (ADR 0054 §2, ADR 0069). */
export const READ_ONLY_DISPOSITION_EVIDENCE: Record<"architect" | "reviewer" | "scout", string> = {
  architect:
    "alternatives considered, the strongest counterargument against your recommendation, the conditions that would reverse it, and supporting file:line evidence",
  reviewer:
    "argue the strongest evidence-backed weakness with concrete claim plus file:line evidence before agreeing (never manufacturing objections when evidence holds), separating blocking defects from non-blocking notes",
  scout: "concrete file:line evidence paths, the remaining unknowns, and your confidence (low | medium | high)",
};

/** The evidence sentence a read-only disposition owes in its handoff — `undefined` for `engineer`. */
export function readOnlyDispositionEvidence(disposition: PeerDisposition | undefined): string | undefined {
  return isReadOnlyPeerDisposition(disposition)
    ? READ_ONLY_DISPOSITION_EVIDENCE[disposition as "architect" | "reviewer" | "scout"]
    : undefined;
}

/** The fence sentence every read-only completion instruction states (ADR 0054 §3). */
export const READ_ONLY_DISPOSITION_FENCE = "the read-only-disposition-fence forbids file edits and `git commit`";

/**
 * Closing user-turn premise/Gate verification reminder directing the Peer to
 * `agent_ask` before writing code when reality contradicts the brief (ADR 0069).
 */
export const PEER_PREMISE_CHECK_REMINDER =
  "Before writing code, verify the brief's premises and verification command against the actual repository; if reality conflicts with the brief, a prerequisite is missing, or an ambiguity changes behavior, call `agent_ask` immediately rather than guessing.";

/**
 * Disposition-specific contract clauses injected into `renderRoleContract("agent", { disposition })`
 * so Pi's shared `APPEND_SYSTEM.md` stays compact and disposition-neutral while each Task turn
 * receives only its active disposition rules (ADR 0074). Strictly topology-blind (ADR 0069).
 */
export interface PeerDispositionContractBlock {
  roleTitle: string;
  constraints: string;
  workflow: string;
  outputRule: string;
}

export const PEER_DISPOSITION_CONTRACTS: Readonly<Record<PeerDisposition, PeerDispositionContractBlock>> = {
  engineer: {
    roleTitle: "independent engineer",
    constraints:
      "Modular Tests & Serial Runners: Use modular per-slice test files with isolated fixtures (never bloat one monolithic test file); default runners to sequential single-worker execution (`--runInBand`, `--no-file-parallelism`, `--test-concurrency=1`). Never invoke multi-worker bundlers or native compilers (`expo export`, `next build`, `gradlew`, `xcodebuild`) inside unit tests. Never pre-run the full cumulative Gate before `agent_claim` / `factory-claim`, and never inflate watchdog timeouts to mask a hang.",
    workflow:
      "Iterate with fast targeted slice checks using explicit timeouts; catch any failed `git commit` by exit code (a SHA alone proves nothing). Commit completed work, call `paseo-factory_agent_claim` / `agent_claim`, and end your turn immediately when `queued` (automated verification runs asynchronously and sleeps your session at zero tokens). If the gate or brief is broken/stale, never weaken or skip tests — call `agent_ask` (`gate_mismatch` or `reopen_premise`).",
    outputRule:
      "`engineer` requires a committed `commit` SHA for `outcome: \"complete\"`; `reopen`, `blocked`, or `partial` hand back without running full verification (no commit SHA required for `reopen` / `blocked`).",
  },
  designer: {
    roleTitle: "independent product & brand designer",
    constraints:
      "Design-in-Code & 1s UI-Anchored Glance: Bespoke HTML/CSS/SVG tokens for product subject — >=60% real app UI in bezel on all slides (Apple 2.3.3/Play), >=7% display type, accessible contrast. No flat `<rect>` clipart, uniform ALL-CAPS eyebrows, subhead prose, 4-line callouts, 0%-UI posters, >135% chrome-stripping crops, or Settings/FAQ dumps. No taste unit tests, out-of-scope logic, or pre-running Gate.",
    workflow:
      "Open `frontend-design` (plus `mobile-store-release`/`open-design` when relevant) and inspect all real raw screenshots/screens FIRST. Plan domain palette/type/archetypes, build bespoke templates/artboards in code, render previews, and visually self-critique full-res PNGs (60pt silhouette, crop edges, locale match, declutter) before `git commit` (check exit code) and `agent_claim`; end turn when `queued`. Call `agent_ask` on broken premises or missing assets.",
    outputRule:
      "`designer` requires a committed `commit` SHA for `outcome: \"complete\"`, with `verification` naming the full-res rendered PNGs visually inspected; `reopen`, `blocked`, or `partial` hand back without full verification.",
  },
  scout: {
    roleTitle: "independent scout",
    constraints: `Read-Only Fence: ${READ_ONLY_DISPOSITION_FENCE} — edit no files, make no commits, keep the worktree clean at HEAD, and omit \`commit\` and sha on \`agent_claim\`.`,
    workflow:
      "Trace real symbols, configs, call paths, and boundaries directly from files; call `agent_ask` immediately on blocking ambiguity or missing prerequisite.",
    outputRule: `Omit commit and sha; \`verification\` and \`unknowns\` must carry \`scout\` evidence: ${READ_ONLY_DISPOSITION_EVIDENCE.scout}.`,
  },
  architect: {
    roleTitle: "independent architect",
    constraints: `Read-Only Fence: ${READ_ONLY_DISPOSITION_FENCE} — edit no files, make no commits, keep the worktree clean at HEAD, and omit \`commit\` and sha on \`agent_claim\`.`,
    workflow:
      "Evaluate boundary, lifecycle, and migration options against existing code and invariants; expose unresolved spec-vs-code contradictions via `agent_ask` rather than guessing.",
    outputRule: `Omit commit and sha; \`verification\` and \`unknowns\` must carry \`architect\` evidence: ${READ_ONLY_DISPOSITION_EVIDENCE.architect}.`,
  },
  reviewer: {
    roleTitle: "independent reviewer",
    constraints: `Read-Only Fence: ${READ_ONLY_DISPOSITION_FENCE} — edit no files, make no commits, keep the worktree clean at HEAD, and omit \`commit\` and sha on \`agent_claim\`.`,
    workflow:
      "Evaluate strictly against the Outcome, Spec/Invariants, and Diff/Commit; verify every claim directly against code, diffs, and real test output. On UI/Store Asset tasks, inspect full-res PNGs + contact sheet and fail flat clipart, uniform headers, 1s-glance/110pt squint clutter (wordy subheads/cards, Settings/FAQ walls), 0%-UI poster slides or >135% chrome-stripping crops (Apple 2.3.3/Play risk), clipped crops, low contrast, or wrong-locale/error screens as blocking.",
    outputRule: `Omit commit and sha; \`verification\` and \`unknowns\` must carry \`reviewer\` evidence: ${READ_ONLY_DISPOSITION_EVIDENCE.reviewer}.`,
  },
};

/**
 * Topology-blind active disposition guidance delivered at Task kickoff and
 * Peer-2 continuation when `APPEND_SYSTEM.md` is disposition-neutral (ADR 0074).
 */
export function renderPeerDispositionGuidance(disposition?: PeerDisposition): string {
  const effective: PeerDisposition = disposition ?? "engineer";
  if (effective === "engineer") {
    return "Disposition guidance (engineer): implement and test inside this isolated Task worktree; catch a failed `git commit` by exit code (a SHA alone proves nothing). Calling `agent_claim` (`factory-claim`) with `outcome: \"complete\"` requires a committed SHA; `reopen`, `blocked`, or `partial` bypasses full verification without burning an attempt (no commit SHA required for `reopen` or `blocked`).";
  }
  if (effective === "designer") {
    return "Disposition guidance (designer): design in code inside this isolated Task worktree; inspect all raw inputs first, open `frontend-design`, render and visually self-critique full-res preview PNGs before committing (catch a failed `git commit` by exit code). Calling `agent_claim` (`factory-claim`) with `outcome: \"complete\"` requires a committed SHA; `reopen`, `blocked`, or `partial` bypasses full verification without burning an attempt.";
  }
  if (effective === "scout") {
    return `Disposition guidance (scout): establish repository facts read-only (${READ_ONLY_DISPOSITION_FENCE}) — edit no files, make no commits, no commit sha; return ${READ_ONLY_DISPOSITION_EVIDENCE.scout}.`;
  }
  if (effective === "architect") {
    return `Disposition guidance (architect): read-only boundary design (${READ_ONLY_DISPOSITION_FENCE}) — edit no files, make no commits, no commit sha; return ${READ_ONLY_DISPOSITION_EVIDENCE.architect}.`;
  }
  return `Disposition guidance (reviewer): read-only independent audit (${READ_ONLY_DISPOSITION_FENCE}) — edit no files, make no commits, no commit sha; evaluate strictly against the Outcome, Spec/Invariants, and Diff/Commit, and ${READ_ONLY_DISPOSITION_EVIDENCE.reviewer}.`;
}

/**
 * Contract shape accepted by `activeContractSnapshot` — extends `ContractSet`
 * with optional `reopenConditions` (ADR 0069) and `referenceTasks`.
 */
export type ContractSnapshotInput = ContractSet & {
  reopenConditions?: readonly string[];
  referenceTasks?: readonly string[];
};

/**
 * Formats optional `reopenConditions` into a prominent `Reopen if:` block for
 * initial Peer briefs, snapshots, and handoff continuation prompts (ADR 0069).
 * Returns `""` when no non-empty conditions exist.
 */
export function formatReopenIfBlock(reopenConditions?: readonly string[]): string {
  if (!Array.isArray(reopenConditions)) return "";
  const items = reopenConditions.map((item) => item.trim()).filter((item) => item !== "");
  if (items.length === 0) return "";
  if (items.length === 1) return `Reopen if: ${items[0]}`;
  return ["Reopen if:", ...items.map((item) => `- ${item}`)].join("\n");
}

/**
 * The compact Active Contract Snapshot (spec Implementation Decision 3): what
 * a `lead_reply_peer` / `lead_repoke_agent` delivery always embeds so an
 * in-place `lead_set_contract` update (`resetPeer: false`) reaches the live
 * Peer — the CURRENT contract re-read at delivery time, never the epoch the
 * spool last cached.
 */
export function activeContractSnapshot(
  contract: ContractSnapshotInput | undefined,
  referenceFindingsBlock?: string,
): string {
  const disposition = contract?.disposition ?? "engineer";
  const gate = contract?.gate ?? "";
  // A read-only Contract's scope is normalized to [] (recorded omitted on the
  // line — ADR 0054 §1): an omitted scope there reads as no writable boundary,
  // never as the engineer's unrestricted default.
  const scope =
    contract?.scope === undefined
      ? isReadOnlyPeerDisposition(disposition)
        ? "(none — read-only)"
        : "(unrestricted)"
      : contract.scope.length === 0
        ? "(none)"
        : contract.scope.join(", ");
  const refBlock = referenceFindingsBlock?.trim() ?? "";
  const reopenIf = formatReopenIfBlock(contract?.reopenConditions);
  return [
    `Active Contract Snapshot${contract === undefined ? "" : ` (contract seq ${contract.seq})`}:`,
    `Disposition: ${disposition}`,
    `Gate: ${gate.trim() === "" ? "(none)" : `\`${gate}\``}`,
    `Scope: ${scope}`,
    `Description: ${contract?.description === undefined || contract.description.trim() === "" ? "(no description on this Contract)" : contract.description}`,
    ...(refBlock === "" ? [] : [refBlock]),
    ...(reopenIf === "" ? [] : [reopenIf]),
  ].join("\n");
}

/**
 * Formats a Ledger-derived delta Contract header when `unchanged` is true
 * (meaning an earlier `spawn_dispatched` or `repoke_dispatched` in the
 * current epoch already delivered `contract.seq`), or falls back to the full
 * `activeContractSnapshot(contract, referenceFindingsBlock)` when updated or
 * not yet delivered.
 */
export function formatActiveContractDelta(
  contract: ContractSnapshotInput | undefined,
  unchanged: boolean,
  referenceFindingsBlock?: string,
): string {
  if (unchanged && contract !== undefined) {
    return `Active Contract: seq ${contract.seq} (unchanged)`;
  }
  return activeContractSnapshot(contract, referenceFindingsBlock);
}

/**
 * Formats an exact `permit_denied` `rule` + `reason` citation for a
 * `denial-stall` re-poke nudge under topology-blind `agent_ask` framing.
 */
export function formatDenialStallCitation(
  denial: { rule?: string; reason?: string } | undefined,
): string | undefined {
  if (denial === undefined) return undefined;
  const rule = typeof denial.rule === "string" ? denial.rule.trim() : "";
  const reason = typeof denial.reason === "string" ? denial.reason.trim() : "";
  if (rule === "" && reason === "") return undefined;
  const detail = rule !== "" && reason !== "" ? `${rule} — ${reason}` : rule !== "" ? rule : reason;
  return `Latest permission denial: ${detail}. Continue by a route that avoids that denial, or call \`agent_ask\` with concrete evidence if the brief or allowed scope prevents progress.`;
}

/**
 * The topology-blind, disposition-aware continuation footer for re-poke /
 * reply turns (`lead_reply_peer` / `lead_repoke_agent`): omits Factory
 * internals (`GateQueue` / `Owner` / `Supervisor`) and closes with the
 * `agent_ask` premise-check reminder (ADR 0069).
 */
export function repokeCompletionFooter(task: string, contract: ContractSnapshotInput | undefined): string {
  const disposition = contract?.disposition ?? "engineer";
  const gate = contract?.gate ?? "";
  const evidence = readOnlyDispositionEvidence(disposition);
  if (evidence === undefined) {
    const verificationClause =
      gate.trim() === ""
        ? "automated verification runs asynchronously"
        : `automated verification runs \`${gate}\` asynchronously`;
    if (disposition === "designer") {
      return `Continue inside your Task worktree on branch factory/${task}, render and visually self-critique full-res preview PNGs (never pre-run the full cumulative Gate), commit your changes, call \`paseo-factory_agent_claim\` (or \`agent_claim\`), and end your turn immediately once \`queued\`; ${verificationClause}. ${PEER_PREMISE_CHECK_REMINDER}`;
    }
    return `Continue inside your Task worktree on branch factory/${task}, run fast slice checks during TDD (never pre-run the full cumulative Gate), commit your changes, call \`paseo-factory_agent_claim\` (or \`agent_claim\`), and end your turn immediately once \`queued\`; ${verificationClause}. ${PEER_PREMISE_CHECK_REMINDER}`;
  }
  const gateClause = gate.trim() === "" ? ":" : `, run the gate \`${gate}\` read-only,`;
  return [
    `Continue inside your Task worktree on branch factory/${task}${gateClause} this session is Read-Only (disposition ${disposition}) — ${READ_ONLY_DISPOSITION_FENCE}; never commit, never edit files.`,
    `When done, call \`paseo-factory_agent_claim\` (or \`agent_claim\`) with no commit and no sha, supplying \`--outcome --scope --verification --unknowns\` carrying your ${disposition} evidence: ${evidence}.`,
    PEER_PREMISE_CHECK_REMINDER,
  ].join(" ");
}

/**
 * Topology-blind, disposition-aware continuation footer for Peer-2 automatic
 * handoff prompts (`plugin/server/peer-handoff.ts`), preserving the read-only
 * fence while ending with the `agent_ask` premise-check reminder (ADR 0069).
 */
export function peerHandoffContinuationFooter(disposition: PeerDisposition | undefined): string {
  const effectiveDisposition = disposition ?? "engineer";
  const evidence = readOnlyDispositionEvidence(effectiveDisposition);
  if (evidence === undefined) {
    if (effectiveDisposition === "designer") {
      return `Continue design-in-code inside the Task worktree: inspect raw inputs, open \`frontend-design\`, render and visually self-critique full-res preview PNGs (do not pre-run the full cumulative Gate before claiming). Commit, call \`agent_claim\` (or \`factory-claim\`) for the committed HEAD so automated verification runs asynchronously, and end your turn immediately when queued. ${PEER_PREMISE_CHECK_REMINDER}`;
    }
    return `Run fast targeted modular slice tests sequentially with isolated fixtures and explicit timeouts while iterating (never invoke multi-worker bundlers or native compilers inside unit tests, and do not pre-run the full cumulative Gate before claiming). Commit, call \`agent_claim\` (or \`factory-claim\`) for the committed HEAD so automated verification runs asynchronously, and end your turn immediately when queued. ${PEER_PREMISE_CHECK_REMINDER}`;
  }
  return `This succession is Read-Only (disposition ${effectiveDisposition}): ${READ_ONLY_DISPOSITION_FENCE} — the worktree must stay clean at HEAD; never commit, never edit files. Call \`agent_claim\` (or \`factory-claim\`) with no commit and no sha, supplying \`outcome\`, \`scope\`, \`verification\`, and \`unknowns\` carrying your ${effectiveDisposition} evidence: ${evidence}, then end your turn. ${PEER_PREMISE_CHECK_REMINDER}`;
}
