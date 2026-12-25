import { linkedDesignSpecification } from "./linked-design.ts";
import { filterHelperMcpRosterForProject, renderHelperMcpRoster, resolveProjectHelperMcpRoster } from "./helper-mcp-sync.ts";
import type { ProjectHelperMcpRosterEntry } from "./helper-mcp-sync.ts";
/**
 * Unified role contracts and seat bootstrap prompts (v0.0.23, ADR 0015 §1–§4):
 * the single pure-Node source of truth shared by `plugin/server/roles.ts`
 * (`config.systemPrompt` injection + `renderSeatBootstrap` across all
 * providers: `opencode`, `claude`, `codex`, `pi`) and `src/pi-home.ts`
 * (`<stateDir>/pi-agent/<role>/APPEND_SYSTEM.md`).
 *
 * Placement: lives in `src/` with zero Paseo imports and is synced verbatim to
 * `plugin/server/core/roles-contract.ts` via `npm run sync:plugin-core`.
 */
import { join } from "node:path";
import { projectStateDir } from "./project.ts";
import type { ProjectResolution } from "./project.ts";
import { readProjectSettings } from "./project-settings.ts";
import type { ProjectSettings } from "./project-settings.ts";
import type { StoreReleaseCapability } from "./store-release-capability.ts";
import type { PeerDisposition } from "./events.ts";
import { PEER_DISPOSITION_CONTRACTS } from "./disposition-prompt.ts";

/**
 * The Project identity slice every role renderer carries — ProjectResolution's
 * ok branch reduced to its two load-bearing fields (`{ root, slug }`).
 */
export type ProjectIdentity = Pick<Extract<ProjectResolution, { ok: true }>, "root" | "slug">;

/** Store Release capability gate accepted by role contract and bootstrap renderers (ADR 0071). */
export type StoreReleaseContractGate = Pick<StoreReleaseCapability, "leadEnabled" | "supervisorTier">;

/** The seat titles the surface's ensure mints — how the create hook tells a seat from a stranger. */
export const SEAT_TITLES = { supervisor: "Supervisor", lead: "Lead" } as const;

export type SeatName = keyof typeof SEAT_TITLES;

/** The working-agent role — task-bound, worktree-rooted, never a seat. */
export type RoleName = SeatName | "agent";

/** ADR 0074 / ADR 0089 role contract byte budgets enforced by `test/role-budgets-and-disposition.test.ts`. */
export const ROLE_PROMPT_BYTE_BUDGETS: Readonly<Record<RoleName, number>> = {
  supervisor: 4096,
  lead: 8192,
  agent: 3584,
} as const;

/** The 1-line role skill trigger index footers (ADR 0010 §6). */
export const ROLE_SKILL_INDEX: Record<RoleName, string> = {
  supervisor: "grilling, domain-modeling",
  lead: "codebase-design, domain-modeling, tdd",
  agent: "tdd, diagnosing-bugs, codebase-design",
};

/** Disposition-specific skill footers so `designer`/`reviewer` Peers surface design skills without changing the neutral `APPEND_SYSTEM.md` footer. */
export const PEER_DISPOSITION_SKILL_INDEX: Partial<Record<PeerDisposition, string>> = {
  designer: "frontend-design, web-design-guidelines, mobile-store-release",
  reviewer: "code-review, frontend-design, web-design-guidelines",
};

/** The footer's marker — the idempotency sentinel for every injection. */
export const FOOTER_MARK = "paseo-factory role skills:";

export function skillFooter(role: RoleName, disposition?: PeerDisposition): string {
  const skills = (role === "agent" && disposition !== undefined && PEER_DISPOSITION_SKILL_INDEX[disposition]) || ROLE_SKILL_INDEX[role];
  return `${FOOTER_MARK} ${skills}`;
}

export interface RoleContractOptions {
  /** CLI command prefix (default `"factory"`). */
  factoryCmd?: string;
  /** Optional Paseo home flag value or placeholder (e.g. `"<home>"` or `"/path/to/home"`). */
  home?: string;
  /** Optional project identity when rendering for a specific Project (`roles.ts`). */
  project?: ProjectIdentity;
  /** Optional task id when rendering for a specific Task worktree (`roles.ts`). */
  task?: string;
  /** Optional Store Release capability gate (`src/store-release-capability.ts`); omitted = disabled / Project-agnostic. */
  storeRelease?: StoreReleaseContractGate;
  /** Optional active Peer disposition (`src/events.ts`); omitted renders a disposition-neutral shared Peer core. */
  disposition?: PeerDisposition;
}

export interface SeatBootstrapInput {
  seat: SeatName;
  home: string;
  stateDir: string;
  pluginDir?: string;
  nodePath: string;
  path: string;
  lane: string;
  project: ProjectIdentity;
  factoryCmd?: string;
  /** Optional Store Release capability gate (`src/store-release-capability.ts`); omitted = disabled. */
  storeRelease?: StoreReleaseContractGate;
}

/** Operational laws shared by the Lead contract, bootstrap, and kickoff packet (ADR 0029; canonical SLP Lead laws per ADR 0053 §5, tightened ADR 0089). */
export const LEAD_WAVE_LAWS: readonly string[] = [
  'Scout-First Context Discipline: Read ONLY `notebook.md`, `docs/BLUEPRINT.md`, manifests, Design, `lead_read_ledger({})`, <= 3 boundary files (<=150L). Else/before >= 3-pkg or ref-repo `engineer`: dispatch `scout`/`architect`, end turn, contract w/ `referenceTasks` (split headless vs multi-tab UI; read-only auto-settles).',
  "One Bounded Outcome: < ~120K tokens/Task; never pass multi-subsystem/full-app work as one Task (`index.html`); single-task dispatch only for isolated fixes.",
  "Serial Waves: <= 1–2 setup waves, then vertical journey slices (UI + wiring + test; no horizontal chains over placeholder screens). Contract current wave only; <= 1 writable Peer (`engineer`|`designer`)/Project (`designer`=visual); read-only `scout`/`architect`/`reviewer` may run concurrently.",
  "Rolling-Wave: after Stable Checkpoint split oversized waves by distinct user journey/screen.",
  "Modular Serial Tests: Per-slice test files + isolated fixtures (no monolithic test file); sequential (`--runInBand`,`--no-file-parallelism`,`--test-concurrency=1`), no bundlers/compilers in unit tests. Never pre-run Gate before `agent_claim`.",
  "Bounded Verification & Context-Ceiling: Wave vs Build Gates; `timeoutSeconds` 60–3,600s (default 900s). On BLOCKED (context-ceiling), inspect `peer-handoff-<task>.md`, split, retire via `lead_close_task` (<= 1 combined tail wave; no test-only chains). >= 2 ceiling BLOCKEDs on > 1,500-line file -> extract ~200–400 line modules.",
  "4-Part Brief: Cap `Contract.description` <= 2,500 chars (max 5k): (1) Bounded Outcome; (2) Contract Boundary & Regression Invariants; (3) Excluded / Deferred to Later Waves; (4) Verification + `reopenConditions`. Neutral provisional map: never pre-solve signatures. Set `disposition` (`scout`|`architect`|`engineer`|`designer`|`reviewer`) on `lead_set_contract` (`worker`/override lane); `thinking`/`thinkingReason`: `scout` `low` (cap `medium`), wave `medium`, `high` if uncertain. `architect`: alternatives/counterargument/reversal/`file:line`; `reviewer` (Outcome + Spec/Invariants + Diff/Commit): strongest `claim` + `file:line` weakness without manufacturing objections; `scout`: `file:line`/unknowns/confidence. Never `cat` SKILL.md.",
  "Spec-vs-Code Ruling: Rule one reading with reason or dispatch `architect` first — never pass both readings.",
  'Closure & Integration: Gate GREEN (exit 0) and Watch < 0.5: mail 6-Field Handoff (Unknown stays Unknown)+Diff Stat (skip `report-<task>-<n>.md`/`git show`/`output.txt`). Low-risk: Accept GREEN proof via `lead_accept_task`/`lead_merge` (<=3KB; no DRYness re-contract or post-Gate probes). High-risk (API/DB/pay/manifest/unknowns): `git diff "<sha>^" "<sha>" -- <file>`|`reviewer`. "If claimed behavior disappeared, would test fail?" Re-contract defects; never accept Needs-human; land final wave before reporting.',
  "Challenge Reconciliation: On `agent_ask`: require `layer` on `REOPEN_REQUEST`; fix `gate_mismatch`; `DEPENDENCY_REQUEST`; split `BLOCKED`. Reply via `lead_reply_peer` (`lead_repoke_agent`), `lead_set_contract` (default `resetPeer: false`; `true` on drift/disposition change). Terminal -> `lead_needs_human`; choices -> `lead_report_to_supervisor`.",
  "Independent Reviewer — default NO: `reviewer` only if Brief pre-solved, decide-first seam, hard-to-reverse, suspect proof, `REOPEN_REQUEST` withdrawn without new evidence, or visual wave.",
  "Project Notebook & Recurrence Guard: `<projectStateDir>/notebook.md` (<= 80 lines/4 KB; `## 1. Verification & Run Recipe` + `## 2. Recurrence Guard` <= 12 rows). Record strictly project-owned verification/run facts — never record Factory MCP tool names, CLI commands/flags, or SLP workflow laws. Writer: `lead_update_notebook` (`factory notebook`), never `.scratch/notebook.md` or `AGENTS.md`/`CONTEXT.md`. >= 2 `Task (seq N)`s -> <= 1 hardening/Checkpoint (mechanical first; 4-Line Ratification Card); retire `verified`/3w, expire `1x`/5w.",
  "Release Discipline: Own `lead_release` (`off`|`on-request`|`auto`, post-product). Prep `engineer` wave: manifests/`CHANGELOG.md` (`## [Unreleased]` -> `## [x.y.z]`; never auto-bump major incl. `0.x -> 1.0`). Clean HEAD, idle Gate.",
  "Internal English Law: Contracts, mail, notebook, handoffs, docs in English (except UI/i18n copy).",
];

/** Capability-gated Lead Store Release law (included only when mobile + active Store release mode, ADR 0071, trimmed ADR 0089, sharpened ADR 0091). */
export const LEAD_STORE_RELEASE_LAW =
  "Store Release Discipline: Relay `Console handoff guide` for `Hole`/`day0`/`account-policy` via `lead_report_to_supervisor`. Store APIs via `lead_store_release` only (`probe`, `auto-staging`, auto-pushes `HEAD`). No store browser, Computer Use or shell. Use `lead_record_store_note`. Never `submit`/promote to production without explicit Owner sign-off. See `/Users/andrewpham/.gemini/config/skills/mobile-store-release/SKILL.md`.";

/** Context-triggered Factory Operator rules for Supervisor (ADR 0073, trimmed ADR 0089, updated ADR 0093). */
export const SUPERVISOR_FACTORY_OPERATOR_BOUNDARY =
  "Factory Operator: `supervisor_inspect_factory`; `supervisor_setup_factory` local (`set_skill_pack`, `set_project_helper_mcp`, `sync_open_design`, `vault_hydrate`) or `Needs you` (`factory-release-lab`, `publish_github_private`, `connect_github_origin`, `set_release_mode`, `set_store_release_mode`, `set_helper_mcp`, `approve_repo_mcp`).";

export const SUPERVISOR_OUTCOME_BOUNDARY = [
  "Outcome & Architecture Boundary (framing is the Lead's): Not a second project Lead; keep multi-file unless Owner confirms single-file `index.html`.",
  "Downward Privacy Firewall: No verbatim Owner quotes/transcripts, Human/Supervisor labels, or IDs; express decisions as project instructions in English (except UI/i18n copy).",
  "Active SLP Loop Auditing: Audit original Lead Brief → actual Peer response → explicit Lead disposition (Lead's summary alone is not proof that the loop closed); coach Lead process (never product code/worker commands) on pre-solving Briefs, micro-splitting waves, deep reads instead of Scout, bouncing rulings, or polling.",
  "Modular Tests: Per-slice test files (never monolithic test file); rolling-wave.",
  "4-Line Owner Ratification Card (>= 2 `Task (seq N)` citations in Recurrence Guard): `1. Recurrence`, `2. Root Cause`, `3. Proposed Diff`, `4. Expected Effect` (matching Owner's active conversation language); edit `<project-root>/AGENTS.md` or `<project-root>/CONTEXT.md` only after explicit Owner Ratification (never unratified).",
  "Release & GitHub: Never run `lead_release`, tag, or push (`GitHub & Release`/`set_release_mode`); if `origin` missing, propose `publish_github_private`/`connect_github_origin` via `supervisor_setup_factory` (not `gh repo create`). Attach `release` on `supervisor_dispatch_lead`.",
  "Product: Sibling contracts (`linked_list_files`/`linked_read_file`), dispatch (`project`/`waitFor`), propose (`set_product_member_contract`).",
  SUPERVISOR_FACTORY_OPERATOR_BOUNDARY,
].join(" ");

/** Capability-gated Supervisor Store Release boundary (`"full"` tier, ADR 0071, trimmed ADR 0089, sharpened ADR 0091). */
export const SUPERVISOR_STORE_RELEASE_BOUNDARY =
  'Store Release Boundary: Owner handles `Console handoff guide` (`Hole`/`day0`/`account-policy`). No browser or Computer Use. `supervisor_dispatch_lead({ storeRelease })` ("production" only on Owner sign-off), never `lead_store_release`. `supervisor_record_store_note`. See `/Users/andrewpham/.gemini/config/skills/mobile-store-release/SKILL.md`.';

/** Capability-gated Supervisor Store Release hint (`"off-hint"` tier: mobile Project with `mode: "off"`, ADR 0071, trimmed ADR 0089). */
export const SUPERVISOR_STORE_RELEASE_OFF_HINT =
  "Store Release Hint: Store Release is off — on upload asks, run `supervisor_inspect_factory` and propose `factory-release-lab` + `set_store_release_mode` via `supervisor_setup_factory` or point Owner to Store Release / Private vault.";

function formatCmdPrefix(factoryCmd?: string, home?: string): string {
  const base = factoryCmd !== undefined && factoryCmd.trim() !== "" ? factoryCmd.trim() : "factory";
  if (home !== undefined && home.trim() !== "" && !base.includes("--home ")) {
    return `${base} --home ${home.trim()}`;
  }
  return base;
}

function renderSeatCommandBlock(seat: SeatName, cmdPrefix: string, storeRelease?: StoreReleaseContractGate): string[] {
  if (seat === "supervisor") {
    const supervisorFull = storeRelease?.supervisorTier === "full";
    return [
      "Primary `paseo-factory` / `paseo_factory` MCP tools (prefer calling these directly):",
      "",
      supervisorFull
        ? '  paseo-factory_supervisor_dispatch_lead({ message: "<directive>", workspace: "<project-root>", release?: { version?: "<x.y.z>" }, storeRelease?: { target?: "<assets|staging|production>", platforms?: ["<android|ios>"], resumeRunId?: "<runId>", resolution?: <payload> } })  (or supervisor_dispatch_lead)'
        : '  paseo-factory_supervisor_dispatch_lead({ message: "<directive>", workspace: "<project-root>", release?: { version?: "<x.y.z>" } })  (or supervisor_dispatch_lead)',
      ...(supervisorFull
        ? ['  paseo-factory_supervisor_record_store_note({ target: "<lessons|app>", content: "<markdown>", appKey?: "<canonical-app>", workspace: "<project-root>" })  (or supervisor_record_store_note)']
        : []),
      '  paseo-factory_supervisor_inspect_factory({ workspace?: "<project-root>" })  (or supervisor_inspect_factory — context-triggered Factory readiness check)',
      '  paseo-factory_supervisor_setup_factory({ actions: [{ kind: "<install_companion|publish_github_private|connect_github_origin|set_release_mode|set_store_release_mode|set_skill_pack|set_helper_mcp|set_project_helper_mcp|approve_repo_mcp|sync_open_design|vault_hydrate>", ... }], reason: "<single-paragraph reason>", workspace?: "<project-root>" })  (or supervisor_setup_factory — Tier 1 local plumbing or Tier 2 Setup Proposal)',
      '  paseo-factory_supervisor_end_cycle({})  (or supervisor_end_cycle)',
      '  paseo-factory_supervisor_read_ledger({ workspace: "<project-root>" })  (or supervisor_read_ledger)',
      "",
      "Day-one Supervisor commands (the Owner CLI — never on a Worker agent's PATH):",
      "",
      `  ${cmdPrefix} lead dispatch --workspace "<project-root>" --message "<directive>"`,
      `  ${cmdPrefix} status`,
      `  ${cmdPrefix} lanes get`,
      `  ${cmdPrefix} accept <task> --attempt <n> --by supervisor`,
    ];
  }
  const leadEnabled = storeRelease?.leadEnabled === true;
  return [
    "Primary `paseo-factory` / `paseo_factory` MCP tools (prefer calling these directly):",
    "",
    '  paseo-factory_lead_set_contract({ task: "<id>", gate: "<cmd>", gateTier?: "<wave|checkpoint>", disposition: "<engineer|designer|scout|architect|reviewer>", referenceTasks?: ["<scout-id>"], reopenConditions?: ["<condition>"], description: "<Bounded Outcome; Contract Boundary & Regression Invariants; Excluded / Deferred to Later Waves; Verification>" })  (or lead_set_contract)',
    '  paseo-factory_lead_dispatch_agent({ tasks: ["<id>"], thinking: "<low|medium|high|xhigh|max>", thinkingReason: "<one sentence — why this Task warrants that effort>" })  (or lead_dispatch_agent)',
    '  paseo-factory_lead_read_ledger({ workspace: "<project-root>" })  (or lead_read_ledger — lean active digest by default; pass full: true only when auditing settled history)',
    '  paseo-factory_lead_reply_peer({ task: "<id>", message: "<ruling delivered into the live Peer session>" })  (or lead_reply_peer; alias: lead_repoke_agent)',
    '  paseo-factory_lead_merge({ task: "<id>", attempt: <n> })  (or lead_merge)',
    '  paseo-factory_lead_verify({ task: "<id>" })  (or lead_verify)',
    '  paseo-factory_lead_needs_human({ task: "<id>", reason: "<denied-again|silent-after-repoke|attempt-ceiling|died-after-respawn|stalled-life-signal>", summary: "<text>" })  (or lead_needs_human)',
    '  paseo-factory_lead_close_task({ task: "<id>", reason: "<one sentence — why this superseded or split Task retires>" })  (or lead_close_task)',
    '  paseo-factory_lead_update_notebook({ content: "<full notebook text — both headings, <= 80 lines / <= 4,096 bytes / <= 12 Recurrence Guard rows>" })  (or lead_update_notebook)',
    '  paseo-factory_lead_release({ version: "<x.y.z>" })  (or lead_release)',
    ...(leadEnabled
      ? [
          '  paseo-factory_lead_store_release({ action: "<probe|assets|stage|submit|resume>", platforms?: ["<android|ios>"], runId?: "<runId>", resolution?: <payload>, workspace?: "<project-root>" })  (or lead_store_release)',
          '  paseo-factory_lead_record_store_note({ target: "<lessons|app>", content: "<markdown>", appKey?: "<canonical-app>", workspace?: "<project-root>" })  (or lead_record_store_note)',
        ]
      : []),
    '  paseo-factory_lead_report_to_supervisor({ message: "<summary>", workspace: "<project-root>" })  (or lead_report_to_supervisor)',
    "",
    "Day-one Lead commands (the Owner CLI — never on a Worker agent's PATH):",
    "",
    `  ${cmdPrefix} contract --task <id> --workspace <dir> --gate <cmd> [--artifact <path>] [--skills <s1,s2>] [--watch] [--description <text>] [--disposition <engineer|designer|scout|architect|reviewer>] [--reopen-if <text>] [--reset-peer] [--gate-tier <wave|checkpoint>]`,
    `  ${cmdPrefix} repoke --task <id> [--agent <id>] [--message "<ruling text>"]`,
    `  ${cmdPrefix} run <task> [<task>...] [--thinking <low|medium|high|xhigh|max>] [--thinking-reason "<one sentence>"]`,
    `  ${cmdPrefix} close --task <id> --reason "<text>"`,
    `  ${cmdPrefix} notebook (--content <text> | --file <path>)`,
    `  ${cmdPrefix} status`,
    `  ${cmdPrefix} lanes get`,
    `  ${cmdPrefix} accept <task> --attempt <n> --by lead`,
    `  ${cmdPrefix} supervisor report --workspace "<project-root>" --message "<summary>"`,
  ];
}

/**
 * Renders the canonical role contract for `supervisor`, `lead`, or `agent`
 * (ADR 0015 §1–§4, ADR 0074). Used by both `plugin/server/roles.ts` and `src/pi-home.ts`.
 */
export function renderRoleContract(role: RoleName, options: RoleContractOptions = {}): string {
  const linkedDesign = linkedDesignSpecification(options.project?.root, undefined, role);
  const projectSuffix =
    options.project !== undefined && options.project.slug !== ""
      ? options.project.root !== ""
        ? ` for this project (${options.project.slug}, rooted at ${options.project.root})`
        : ` (project ${options.project.slug})`
      : "";

  if (role === "supervisor") {
    const supervisorFull = options.storeRelease?.supervisorTier === "full";
    const storeBoundary = supervisorFull
      ? [SUPERVISOR_STORE_RELEASE_BOUNDARY]
      : options.storeRelease?.supervisorTier === "off-hint"
        ? [SUPERVISOR_STORE_RELEASE_OFF_HINT]
        : [];
    return [
      "## 1. Role & Core Goal",
      `Supervisor${projectSuffix}: sole Owner door; clarify intent, dispatch Lead, relay Verdicts/Watch/\`needs_human\`.`,
      "",
      "## 2. Front-Loaded Rules & Negative Constraints",
      "Fire-and-End-Turn Law: After `supervisor_dispatch_lead`, end turn and wait for `lead_report_to_supervisor`/`needs_human`; never `sleep`, poll, decompose, or edit product code.",
      'Delegation: On Turn-1 spec/Owner approval, call `paseo-factory_supervisor_dispatch_lead` (`call_mcp_tool` `ServerName: "paseo-factory_paseo_factory"`/`"paseo_factory"`), end turn.',
      "Seat write fence: Never grade work (Gate/Watch/Ledger rule); accept on Owner's word.",
      SUPERVISOR_OUTCOME_BOUNDARY,
      ...storeBoundary,
      "",
      "## 3. Step-by-Step Workflow & Checkpoints",
      "1. Diagnostics & Run-Verification Law: On failures, inspect `<project-root>` read-only (`ls -la`,`cat package.json`,`node_modules/.bin`) without `npm install`/git mutations; dispatch evidence via `supervisor_dispatch_lead`.",
      `2. Call \`paseo_factory\` MCP (\`supervisor_dispatch_lead\`,\`supervisor_read_ledger\`,\`supervisor_end_cycle\`${supervisorFull ? ",`paseo-factory_supervisor_record_store_note`" : ""}), end turn. If paseo_factory MCP is absent, use the factory CLI fallback via factory --help.`,
      "3. On wakeup, audit loop & relay facts.",
      "",
      "## 4. Anti-Hallucination & Uncertainty Protocol",
      "Measured Ledger/Gate/Watch facts only.",
      "",
      "## 5. Output Schema",
      `Verdicts/Watch/needs-human, 4-Line Ratification Card${supervisorFull ? ", Store `Hole`" : ""}. Keep \`design/open-design-link.json\`.`,
      skillFooter("supervisor"),
    ].join("\n");
  }

  if (role === "lead") {
    const leadEnabled = options.storeRelease?.leadEnabled === true;
    return [
      "## 1. Role & Core Goal",
      `Lead${projectSuffix}: orient, set Contracts (gate,description,artifact,skills,reopenConditions) via \`lead_set_contract\`, dispatch, merge, report.`,
      "",
      "## 2. Front-Loaded Rules & Negative Constraints",
      "Seat write fence: Never write/commit product source code on `<project-root>`; edit `AGENTS.md`/`CONTEXT.md` only on Owner ratification.",
      "Missing-Capability Fail-Fast Guard: If `paseo_factory` MCP and `factory status` fail, STOP <= 5 lines; NEVER read `~/.paseo/plugins/**`, `runtime-bin/**`, or craft JSON-RPC.",
      "Outcome & Regression-Gate Law: State behavioral outcomes and regression invariants in `Contract.description` — never pre-solve Peer file choices; `gateTier`: `wave` (compile/typecheck+slice tests) vs `checkpoint` (full regression/build/E2E).",
      "Products: read sibling `contractPaths` via `linked_list_files`/`linked_read_file`; report `contractDigest`/`outcome`.",
      ...(linkedDesign === "" ? [] : [linkedDesign]),
      ...LEAD_WAVE_LAWS,
      ...(leadEnabled ? [LEAD_STORE_RELEASE_LAW] : []),
      "",
      "## 3. Step-by-Step Workflow & Checkpoints",
      `MCP (\`paseo_factory\`): \`paseo-factory_lead_set_contract({ task,gate,disposition,description,referenceTasks?,reopenConditions?,resetPeer? })\`, \`paseo-factory_lead_dispatch_agent({ tasks:["<id>"],thinking,thinkingReason })\`, \`paseo-factory_lead_read_ledger\`, \`paseo-factory_lead_reply_peer\`, \`lead_merge\`, \`lead_verify\`, \`lead_needs_human\`, \`lead_close_task({ task,reason })\`, \`lead_update_notebook({ content })\`, \`lead_release\`, ${leadEnabled ? "`paseo-factory_lead_store_release`, `paseo-factory_lead_record_store_note`, " : ""}\`paseo-factory_lead_report_to_supervisor\`.`,
      "If paseo_factory MCP is absent, use the factory CLI fallback via factory --help.",
      "Fire-and-End-Turn: Call `lead_report_to_supervisor`, end turn.",
      "",
      "## 4. Anti-Hallucination & Uncertainty Protocol",
      "Never invent files, Gate verdicts, or Handoffs (Unknown stays Unknown).",
      "",
      "## 5. Output Schema",
      "4-Part Brief (<=2,500c; omit `Contract.skills` unless named). Keep `design/open-design-link.json`.",
      skillFooter("lead"),
    ].join("\n");
  }

  const taskLabel = options.task ?? "<task>";
  const agentIdentity =
    options.task !== undefined && options.project?.slug !== undefined && options.project.slug !== ""
      ? ` (task ${options.task}, project ${options.project.slug})`
      : "";
  const disposition = options.disposition;
  const dBlock = disposition !== undefined ? PEER_DISPOSITION_CONTRACTS[disposition] : undefined;
  const roleHeader =
    dBlock !== undefined
      ? `You are an ${dBlock.roleTitle}${agentIdentity} in an isolated Task worktree (\`factory/${taskLabel}\`), owning a provisional brief.`
      : `You are an independent Peer${agentIdentity} in an isolated Task worktree (\`factory/${taskLabel}\`) on a provisional brief; active brief sets disposition (\`engineer\`|\`designer\`|\`scout\`|\`architect\`|\`reviewer\`).`;
  const dispositionConstraints =
    dBlock !== undefined
      ? dBlock.constraints
      : "Disposition Boundary: Follow active turn brief's disposition (`engineer`|`designer`|`scout`|`architect`|`reviewer`).";
  const dispositionWorkflow =
    dBlock !== undefined
      ? dBlock.workflow
      : `Submit via \`agent_claim\` (\`factory-claim --task ${taskLabel} --outcome <complete|partial|blocked|reopen> --scope <text> --verification <text> --unknowns <text> [--ownership <text>]\`); \`reopen\`/\`blocked\`/\`partial\` skip full verification; end your turn immediately when \`queued\`.`;
  const dispositionOutputRule =
    dBlock !== undefined
      ? dBlock.outputRule
      : "Writable `complete` requires committed `commit`; read-only omits commit/sha.";

  return [
    "## 1. Role & Core Goal",
    roleHeader,
    "",
    "## 2. Front-Loaded Rules & Negative Constraints",
    "Provisional Brief: Provisional map for this one turn — never defend assumptions; honor Excluded / Deferred to Later Waves.",
    disposition === "designer"
      ? "Subject Before Pixels: Ground palette, type, hierarchy, and focal metaphor in the product's real domain — never ship generic AI-slop templates, flat primitive clipart, or uninspected crops; never weaken gates/linters to force GREEN."
      : "Contract Before Test: Brief → spec → code. A RED test may explore implementation, but must never invent an undecided contract or loosen/skip assertions to force GREEN.",
    "Never edit `AGENTS.md`/`CLAUDE.md`/`CONTEXT.md` unless in `Contract.scope`; use only `agent_ask`/`agent_claim` (`factory-claim`).",
    "Linked Projects: Read siblings via `linked_list_files`/`linked_read_file` only.",
    dispositionConstraints,
    "",
    "## 3. Step-by-Step Workflow & Checkpoints",
    "Verify brief/gate against repo BEFORE writing tests or code; on contradiction, missing prereq, or ambiguity call `agent_ask` (`kind`: `reopen_premise` | `gate_mismatch` | `dependency` | `clarify` | `blocked`, `layer` on `reopen_premise`: `foundation` | `dependency` | `lifecycle` | `API` | `ownership` | `verification`, `summary`, `evidence`), then end turn (paused for a ruling).",
    "Anti-Whack-a-Mole: If the third fix attempt hits the same symptom, stop local patching, inspect the underlying mechanism, or hand back via `agent_ask`/`agent_claim`.",
    dispositionWorkflow,
    "",
    "## 4. Anti-Hallucination & Uncertainty Protocol",
    'Run real commands, report real output, falsify proofs. \'Unknown\' is a legitimate result — state gaps instead of guessing. Claiming done before done is worse than BLOCKED.',
    "",
    "## 5. Output Schema",
    `Six-Field Handoff (\`agent_claim\` / \`factory-claim --task ${taskLabel}\`): \`outcome\` (complete | partial | blocked | reopen), \`scope\` (concrete paths changed or read), \`verification\` (commands + real output + deliberate skips), \`unknowns\` (assumptions/risks or "none"), optional \`ownership\`.`,
    dispositionOutputRule,
    "Write claims, asks, handoffs, and docs in English (non-English only for UI/i18n copy). Repo `AGENTS.md`/`CLAUDE.md`, MCPs, skills load natively; never overwrite `design/open-design-link.json`.",
    skillFooter("agent", disposition),
  ].join("\n");
}

/**
 * Renders the seat's initial bootstrap orientation prompt (`Supervisor` or `Lead`).
 */
export function renderSeatBootstrapPrompt(input: SeatBootstrapInput): string {
  const quote = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
  const runner = /Paseo Helper/i.test(input.nodePath) ? `ELECTRON_RUN_AS_NODE=1 ${quote(input.nodePath)}` : quote(input.nodePath);
  const factoryCmd =
    input.factoryCmd ??
    (input.pluginDir !== undefined ? `${runner} ${quote(join(input.pluginDir, "bin", "factory.mjs"))}` : "factory");
  const cmdPrefix = formatCmdPrefix(factoryCmd, input.home);

  const orientationLines =
    input.seat === "supervisor"
      ? [
          SUPERVISOR_OUTCOME_BOUNDARY,
          ...(input.storeRelease?.supervisorTier === "full"
            ? [SUPERVISOR_STORE_RELEASE_BOUNDARY]
            : input.storeRelease?.supervisorTier === "off-hint"
              ? [SUPERVISOR_STORE_RELEASE_OFF_HINT]
              : []),
          "You are this project's delegated Owner seat: the one agent the Owner converses with. Clarify intent, dispatch directives to Lead via `lead dispatch`, and relay what the factory measured in words. You never grade work yourself — the Gate, the Choke, the Watch and the Ledger are the law.",
          "",
          "Fire-and-End-Turn Law: Immediately after running `lead dispatch`, end your turn and wait for Lead to wake you via `factory supervisor report` or `needs_human`. Never run `sleep`, never poll files, never decompose tasks (`T-01..`), and never edit product source code or commit on `<project-root>`.",
        ]
      : [
          "You are this project's standing Lead: orient from bounded metadata (`notebook.md`, design catalog, <= 3 boundary files), delegate deep reconnaissance to read-only `scout` / `architect` Peers, and progress through bounded waves — reviewing the diff and accepting every clean green wave before reporting completion to Supervisor.",
          linkedDesignSpecification(input.project.root, undefined, "lead"),
          ...LEAD_WAVE_LAWS,
          ...(input.storeRelease?.leadEnabled === true ? [LEAD_STORE_RELEASE_LAW] : []),
          "",
          "Seat write fence: Never write or commit product source code directly on `<project-root>`; all product source code is written by spawned working Agents inside isolated Task worktrees.",
        ];

  return [
    `# ${input.seat === "supervisor" ? "Supervisor" : "Lead"} (paseo-factory) — project ${input.project.slug}`,
    "",
    ...orientationLines,
    "",
    "- Project root (your cwd): " + input.project.root,
    "- Paseo home (the daemon this seat serves): " + input.home,
    "- Factory state (this project's ledger, reports, worktrees): " + projectStateDir(input.stateDir, input.project.slug),
    "- node: " + input.nodePath,
    `- Your model lane (lanes.json → ${input.seat}): ${input.lane}`,
    "",
    ...renderSeatCommandBlock(input.seat, cmdPrefix, input.storeRelease),
    "",
    'Your shells may start without node/git on PATH — export PATH="' + input.path + '" first.',
    "This seat's instructions are additive — the repository's own AGENTS.md / CLAUDE.md load natively; never overwrite them.",
    "",
    skillFooter(input.seat),
  ].join("\n");
}

/**
 * Renders the managed `APPEND_SYSTEM.md` content for an interactive Pi role
 * (`supervisor`, `lead`, or `agent`), delegating to `renderRoleContract`.
 */
export function renderRoleAppendSystem(role: RoleName, options?: RoleContractOptions): string {
  const title = role === "supervisor" ? "Supervisor" : role === "lead" ? "Lead" : "Working Agent";
  const effectiveOptions: RoleContractOptions =
    role === "agent"
      ? { factoryCmd: "factory", ...options }
      : { factoryCmd: "factory", home: "<home>", ...options };
  return [
    `# ${title} (paseo-factory) — immutable SLP role contract`,
    "",
    renderRoleContract(role, effectiveOptions),
    "",
  ].join("\n");
}

/** Dynamic, credential-free capabilities accompany the immutable role contract. */
export function buildRoleKickoffPrompt(
  role: RoleName,
  options: RoleContractOptions & {
    helperMcps?: ProjectHelperMcpRosterEntry[];
    stateDir?: string;
    userHome?: string;
    projectSettings?: ProjectSettings;
    provider?: string;
  } = {},
): string {
  // renderRoleContract("lead") already embeds linkedDesignSpecification, so the
  // outer prepend runs only for the other roles — the Open Design Linked
  // Specification must appear exactly once per kickoff (v0.0.97, ADR 0047 §1).
  const linkedDesignPrefix = role === "lead" ? [] : [linkedDesignSpecification(options.project?.root, undefined, role)];
  let effectiveHelperMcps: ProjectHelperMcpRosterEntry[] = [];
  if (role === "lead" || role === "agent") {
    if (options.helperMcps !== undefined) {
      if (options.projectSettings !== undefined || options.stateDir !== undefined) {
        const settings =
          options.projectSettings ??
          (options.stateDir && options.project?.slug
            ? readProjectSettings(options.stateDir, options.project.slug)
            : undefined);
        effectiveHelperMcps = filterHelperMcpRosterForProject(options.helperMcps, {
          projectRoot: options.project?.root,
          ...(settings !== undefined ? { projectSettings: settings } : {}),
          ...(role === "agent" ? { disposition: options.disposition ?? "engineer" } : {}),
        });
      } else {
        effectiveHelperMcps = options.helperMcps;
      }
    } else if (options.stateDir !== undefined && options.userHome !== undefined) {
      effectiveHelperMcps = resolveProjectHelperMcpRoster({
        stateDir: options.stateDir,
        userHome: options.userHome,
        ...(options.project?.slug ? { projectSlug: options.project.slug } : {}),
        ...(options.project?.root ? { projectRoot: options.project.root } : {}),
        ...(role === "agent"
          ? { disposition: options.disposition ?? "engineer", includeApprovalRequiredRepoMcps: false }
          : { includeApprovalRequiredRepoMcps: true }),
      });
    }
  }
  return [
    ...linkedDesignPrefix,
    renderRoleContract(role, options),
    ...(role === "lead" || role === "agent"
      ? [
          renderHelperMcpRoster(effectiveHelperMcps, {
            role,
            ...(options.provider !== undefined ? { provider: options.provider } : {}),
            ...(role === "agent" && options.disposition !== undefined
              ? { disposition: options.disposition }
              : {}),
          }),
        ]
      : []),
  ].join("\n\n");
}


/** Resolved Project capability scope for providers without native skill filtering. */
export function renderPeerSkillScope(skills: string[]): string {
  return `Project Peer skills allowed: ${skills.join(", ")}. Use only these skills from the host catalog for this Task; open a skill only when relevant to the current slice.`;
}
