import { recordShadowPair } from "./shadow-pair.ts";
import { deliveryIndex, supervisorIndex, requirementPage, reviewRequirements } from "./requirements.ts";
import { requirementDir } from "./core/requirement-source.ts";
import { screenshotDecision } from "./screenshot-decision.ts";
import { prepareOpenDesignDispatch } from "./core/open-design/open-design-link.ts";
import { resolveProjectHelperMcpRoster } from "./core/helper-mcp-sync.ts";
import { resolveVaultUserHome } from "./core/vault-materialization.ts";
import { liveSeatCandidates } from "./seats.ts";
import { withProjectIngressLock } from "./core/project-ingress-lock.ts";
import { atomicJson, readOptionalJson } from "./core/json-store.ts";
import {
  readReleaseSettings,
  readStoreReleaseSettings,
  setReleaseRequest,
  setStoreReleaseRequest,
} from "./core/project-settings.ts";
import { commitSeatMemoryOnRoot } from "./core/workspace.ts";
/**
 * The Lead mailbox runtime (v0.0.20, ADR 0013 Decisions 3–5): the plugin-side
 * single writer around one `<projectStateDir>/mailbox.jsonl` per Project. The
 * pure fold and the append helpers live in `./core/mailbox.ts` (ticket 05's
 * core); this module owns everything around them:
 *
 *   - the serialized per-Project async lane `projectLane(slug)` — backed by the
 *     re-entrant `withProjectIngressLock`, so every read-then-append against a
 *     Project's mailbox and every seat act on that Project run in submission
 *     order without a second per-Project queue (the single-writer law ADR
 *     0004 names);
 *   - `enqueueLeadMail` — append `mail_queued` through the core, on the lane;
 *   - `drainLeadMailbox` — when the Project's Lead is idle (no pending
 *     permissions), `rotationState === "normal"`, nothing is in flight, and mail
 *     is queued: batch ALL queued items into one formatted prompt,
 *     `agents.ref(leadAgentId).send(...)`, then append `mail_delivered`;
 *   - `readLeadContextTokens` — the deterministic Lead-mark (160k) context sensor (0 LLM
 *     tokens, no 4th agent role): the live snapshot's `lastUsage` first, the
 *     Pi session `.jsonl` at `persistence.nativeHandle` as the fallback across
 *     daemon restarts;
 *   - `pumpProjectLead` — run the lane; while the Lead is `running` over
 *     `LEAD_ROTATE_TOKENS` the pump persists `rotation_pending` and never
 *     interrupts the turn; once no Task Peer remains in flight it
 *     transitions a held `rotation_pending` into `beginHandoff` (ADR 0031
 *     Quiet-Point Succession), and while `handing_over` it resolves the
 *     pause-aware fuse (v0.2.2, ADR 0050: trip over a dead or hung Lead,
 *     re-send an alive paused one within the episode send cap);
 *   - `onLeadTurnEnded` — the turn-boundary state machine (ticket 07): settle
 *     the in-flight batch (`mail_acked` on completed, `mail_requeued` on
 *     failed/canceled), then either complete a handoff (archive the outgoing
 *     Lead, spawn the successor with the roster + digest + handoff kickoff,
 *     reset `normal`, drain the held mail), begin one (lock `handing_over`,
 *     steer the bounded extraction prompt) at a quiet point only — while any
 *     Task Peer runs the rotation holds in `rotation_pending` with the
 *     outgoing Lead live and all mail `mail_queued` — or drain per ticket 06;
 *     since v0.2.2 (ADR 0050 Decision 2) only a `completed` extraction turn
 *     completes the handoff — a `failed`/`canceled` one holds `handing_over`
 *     for a bounded re-send instead of fabricating a finished handoff;
 *   - `dispatchLead` — the spool's `lead_dispatch` handler: resolve the target
 *     Project (`workspace` via resolveProject, `project` slug via the
 *     registry), auto-ensure the Lead seat (the `leadEnsure` path — the
 *     spec's `ensureProjectSeat("lead")`), append `mail_queued`
 *     (`from` = the request's `from ?? "owner"`), pump, and reply with the
 *     dispatch facts;
 *   - `notifyPeer` — the spool's peer hook: a Task's terminal Verdict or
 *     needs-human recording lands as `from: "peer"` mail on the owning
 *     Project's lane, held while a synchronous CLI Driver wave is in flight
 *     (derived from the ledger alone) and flushed as one consolidated
 *     delivery when the wave's last outcome closes it;
 *   - `startupRecovery` — run the core's recovery helper with
 *     `reason: "daemon-restart"` for every registered Project, so an un-acked
 *     delivery from a crashed lifetime returns to `queued` (zero mail lost);
 *   - `settleLeadRotation` — the same recovery with `reason: "lead-rotated"`
 *     for one Project, fired by the surface's `retireSeat` through its
 *     `onLeadRetired` door the moment a Lead is archived, so a manual rotate
 *     racing a live delivery returns the batch to `queued` instead of
 *     stranding it `inFlight` until the next plugin restart;
 *   - `onAgentArchived` / `markPluginArchive` — the lost-Lead door (v0.6.1,
 *     ADR 0057 §4): the shell's `agent.archive.after` registration hands
 *     every daemon archive here; an outside archive of a bound Lead (one the
 *     surface did not mark first) clears the binding, requeues un-acked mail
 *     (`reason: "lead_lost"`), marks the on-disk handover stale-unknown, and
 *     pumps — the normal succession path raises the successor with the
 *     handover plus a staleness line.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Factory } from "./core/factory.ts";
import { readCorrelations } from "./core/correlations.ts";
import { MAX_ATTEMPTS } from "./core/events.ts";
import type { LedgerEvent } from "./core/events.ts";
import { hasUnansweredPeerAsk, projectTask } from "./core/task-state.ts";
import { ensureProjectRegistered, listProjectRegistrations, projectStateDir, projectNotebookPath, readProjectRegistration, resolveProject } from "./core/project.ts";
import { clearProductMemberSupervisors, writeNormalizedProjectRegistration, type ProjectRegistrationPatch } from "./seat-binding.ts";
import type { LeadRotationState, ProjectRegistration } from "./core/project.ts";
import {
  findProductByProject,
  listProductRegistrations,
  productHandoffExtractionPath,
  productHandoffPath,
  productMailboxPath,
  readProductRegistration,
  resolveProductRegistration,
  writeProductRegistration,
} from "./core/products.ts";
import type { ProductRegistration } from "./core/products.ts";
import { withProductIngressLock } from "./core/product-ingress-lock.ts";
import { buildKickoffProductTopology, buildLinkedSiblingManifest } from "./core/product-contracts.ts";
import { attachDispatchMailId, readDispatchDeps } from "./core/product-dispatch-deps.ts";
import { FactoryError } from "./core/errors.ts";
import { loadLanes, normalizeLanesWithProviders, parseLane, saveLanes } from "./core/lanes.ts";
import { buildSeatKickoffPacket, summarizeActiveStoreRelease } from "./core/preflight.ts";
import { resolveStoreReleaseCapability } from "./core/store-release-capability.ts";
import { taskWorktreeBranch, taskWorktreePath } from "./core/workspace.ts";
import {
  beginInFlightRevive,
  clearLeadAutoReviveGuard,
  clearPluginArchiveMarker,
  clearRevivableSeat,
  consumePluginArchiveMarker,
  endInFlightRevive,
  hasPluginArchiveMarker,
  markPluginArchiveMarker,
  readLeadAutoReviveGuard,
  readPluginArchiveMarkers,
  readRevivableSeat,
  writeLeadAutoReviveGuard,
  writeRevivableSeat,
  type ReviveAgentOverrides,
  type ReviveDaemonBridge,
  type RevivableFetchedAgent,
  type RevivablePersistenceHandle,
  type RevivableSeatRecord,
} from "./core/revivable-seats.ts";
import type { ReviveLineageRecord, SessionUsageRecord } from "./core/usage-status.ts";
import { FACTORY_SEAT_PROVIDER_IDS, SEAT_TITLES, inferRoleFromProviderId, isPiSeat, resolveEffectiveProviderFamily, resolveEffectiveSupervisorStoreReleaseCapability } from "./roles.ts";
import type { ProductService } from "./product-service.ts";
import {
  ackLeadMail as appendMailAcked,
  aggregateActiveDirective,
  deliverLeadMail as appendMailDelivered,
  enqueueLeadMail as appendMailQueued,
  readLeadMailbox,
  readMailboxEvents,
  recoverLeadMailbox,
  requeueLeadMail as appendMailRequeued,
} from "./core/mailbox.ts";
import type { LeadMailFrom, LeadMailItem, LeadMailKind, MailRecipient } from "./core/mailbox.ts";
import { boundTaskPeers, peerIsRunning } from "./task-peers.ts";
import { driverWavesInFlight, projectEventsOf as sharedProjectEventsOf, projectFactoryOf, projectOwnAndTaskEventsOf as sharedProjectOwnAndTaskEventsOf, projectPeersInFlight, projectStreamOf as sharedProjectStreamOf, taskFactoryOf as sharedTaskFactoryOf, taskHasSettledPeerOutcome, tasksWithOpenGate } from "./peer-in-flight.ts";
import { foldTasks, renderLedgerLine } from "./view.ts";
import type { TaskView } from "../shared/view.ts";
import { normalizeLanesWithDaemon, readBeforeLeadPumpHook } from "./spool.ts";
import type {
  SpoolLeadDispatchRequest,
  SpoolReply,
  SpoolSupervisorDispatchRequest,
  SpoolSupervisorReportRequest,
} from "./spool.ts";
import type { ProviderEntry, SurfaceAgentSnapshot, SurfaceDaemonApi } from "./surface-rpc.ts";
import {
  capHandoffText,
  EXTRACTION_LEAD_CLAUSES,
  EXTRACTION_SHARED_CLAUSES,
  normalizeHandoffPaths,
  parseHandoffFile,
  renderExtractionTaggingParagraph,
  renderHandoffFile,
  validHandoffText,
} from "./handoff-text.ts";
import type { HandoffFileMetadata } from "./handoff-text.ts";
import { readHandoffProgress, writeHandoffProgress, laneRef, laneValue } from "./handoff-progress.ts";
import { buildSubstituteHandover, DEFAULT_TIMELINE_ENTRIES, extractCleanTimelineText, readNotebook, readHandoverGit, readPriorHandoverExcerpt, renderOpenTaskEvidence } from "./substitute-handover.ts";
import type { HandoffProgress, HandoffRequest, HandoffReply } from "../shared/handoff.ts";
import { createSupervisorHandoffRuntime, snapshotSupervisorSubstituteHandover, SUPERVISOR_HANDOFF_MAX_BYTES } from "./supervisor-handoff.ts";
import { refetchTurnTimeline } from "./turn-timeline.ts";
import {
  isPaseoWorkspaceArchivedOnDisk,
  restoreDaemonWorkspaceViaWs,
  setAgentModelViaCli,
  setAgentThinkingViaCli,
  stopAgentViaCli,
} from "./daemon-cli.ts";
import { createPeerHandoffRuntime } from "./peer-handoff.ts";
import { createPeerWatchdog, readAllPeerWatchdogStates, type PeerWatchdogRuntime, type WatchdogTimings } from "./peer-watchdog.ts";
import type { QuotaReader } from "./quota-reader.ts";
import type { DaemonReply } from "./daemon-cli.ts";
import type { UsagePaths } from "./core/usage-extractor.ts";
import { readLeadContextTokens } from "./context-tokens.ts";
import type { UsageAgentSnapshotLike, UsageRuntime } from "./usage-rollup.ts";
import { factoryRegistryFor } from "./projects.ts";
import type { FactoryRegistry } from "./projects.ts";
export { PEER_HANDOFF_TOKENS } from "./peer-handoff.ts";
import { HANDOFF_EXTRACTION_MAX_SENDS, HANDOFF_EXTRACTION_TIMEOUT_MS, LEAD_ROTATE_TOKENS, handoffMarkTokens } from "./handoff-limits.ts";
export { HANDOFF_EXTRACTION_MAX_SENDS, HANDOFF_EXTRACTION_TIMEOUT_MS, LEAD_ROTATE_TOKENS };
/**
 * The `lead-handoff.md` byte ceiling (v0.0.97, ADR 0047 §3.3, amending ADR 0044):
 * 8,192 bytes (8 KB). The handoff is a lean ~2k-token tactical baton — the
 * machine-verified roster and ledger digest carry the authoritative state, so
 * an outgoing Lead's prose never re-bloats the successor's Turn 0.
 */
export const LEAD_HANDOFF_MAX_BYTES = 8 * 1024;


const INTERRUPTED_HANDOFF_EXTRACTION_NOTE =
  "(the outgoing Lead was interrupted during handoff extraction — rely on the Machine-Verified Active Peer Roster and Ledger State Digest above)";

/**
 * The human gloss of each degraded-completion reason (v0.2.2, ADR 0050
 * Decision 4), quoted in the one `needs_human` mail the runtime appends to
 * the Supervisor slice whenever a handoff completes without a `completed`
 * extraction turn behind it.
 */
const DEGRADED_HANDOFF_COMPLETION_REASONS: Record<"extraction-send-failed" | "extraction-timeout" | "extraction-send-cap", string> = {
  "extraction-send-failed": "the extraction prompt could not be delivered to the outgoing Lead (absent, errored, or the send threw)",
  "extraction-timeout": "the extraction window elapsed with the outgoing Lead still running",
  "extraction-send-cap": "the episode's extraction re-send cap was exhausted",
};

/**
 * Whether an agent's attention state blocks mailbox delivery (v0.0.24, ADR 0015 §2):
 * only a mid-turn permission prompt (`attentionReason === "permission"`) holds
 * mail; a stale `attentionReason === "error"` from an earlier failed turn never
 * freezes the mailbox.
 */
const LEAD_COMPACTION_SAFE_STORE_RELEASE_REMINDER = [
  "Store Release discipline reminder (compaction-safe):",
  "- Official APIs through Factory only. Never open or drive App Store Connect or Play Console by browser, Computer Use, shell or Peer. For manual work give the Owner the link, menu path, exact values and confirmation step. For unsupported API operations report the runner gap. Use stage with platforms [ios] for TestFlight only.",
  "- For Android use lead_store_release with reconcile-store and the staged runId before retrying. Stop when published or in review. Check audit-listing, prepare-production and validate-release. Report missing fields or conflicts. Use only the specific approved sync-listing, create-draft or submit-review action. Never reuse a draft approval for review.",
  "- Never run `release-lab` or ad-hoc store upload scripts in a shell or Peer; use `lead_store_release({ action: \"probe\" | \"stage\" | \"submit\" | \"resume\" })` (then immediately end your turn for async runs) and `lead_record_store_note({ target: \"lessons\" | \"app\", content, appKey? })` (without dirtying `<project-root>`).",
  "- Before `submit`, if `probe` / `Review preflight` flags UI/behavioral App Review compliance (3.1.1 Restore Purchases before login, 5.1.1(v) in-app Account Deletion) or `antiRejectionWarnings`, verify real app behavior via a read-only `reviewer` Peer (`file:line`) or E2E test before attesting in `.store-release/manifest.json`.",
  "- Two-route failure policy: `app-repo` -> bounded Peer repair wave (<= 2 attempts) through Gate; `tool-bug` / `account-policy` -> halt immediately, never work around the runner, confirm `Upstream issue`, and report via `lead_report_to_supervisor`. On `github-actions` targets, `lead_store_release` (`stage`/`submit`/`assets` and `store-assets-approval` `resume`) auto-pushes Gate-accepted unpushed `HEAD` to `origin/<branch>` server-side (`Store release remote sync`) — call `lead_store_release` directly after accepting a wave without halting on `release-fence` or bumping versions.",
  "- On a `Hole`, `day0`, or `account-policy` blocker (from `probe` `consoleGuideDigest` or a paused run), present `runId`, `phase`, `holeKind`, options, and the full **Console handoff guide** / `Review preflight` summary (numbered steps, Console URLs, non-secret `serviceAccountEmail`, legal URLs, signed `.aab` path, copy values, questionnaire answers, `Done by API`, anti-rejection warnings, `CONSOLE_GUIDE.md` path) verbatim via `lead_report_to_supervisor` and end your turn.",
].join("\n");

const SUPERVISOR_COMPACTION_SAFE_HOLE_REMINDER = [
  "Store Release Hole relay reminder (compaction-safe):",
  "- Present any `Review preflight` summary, **Console handoff guide** (numbered steps, deep-links/URLs, non-secret `serviceAccountEmail`, legal URLs, signed `.aab` path, pre-filled copy values and questionnaire answers, `Done by API` items, `CONSOLE_GUIDE.md` path), and anti-rejection warnings from `Hole`/`day0`/`account-policy` verbatim to the Owner in chat (preserving exact URLs, values, answers, and warnings) and tell the Owner how to confirm in chat once done.",
  "- When the Owner confirms resolution (or approves production), resume via `supervisor_dispatch_lead({ message, storeRelease: { target, resumeRunId, resolution } })` (using `target: \"production\"` only with explicit Owner approval). Record any store rejections in the Store notebook via `supervisor_record_store_note`.",
].join("\n");

const SUPERVISOR_COMPACTION_SAFE_STORE_RELEASE_REMINDER = [
  "Store Release capability reminder (compaction-safe):",
  "- Official APIs through Factory only. Never open or drive App Store Connect or Play Console by browser, Computer Use, shell or Peer. For manual work give the Owner the link, menu path, exact values and confirmation step. For unsupported API operations report the runner gap. Use stage with platforms [ios] for TestFlight only.",
  "- Use `supervisor_dispatch_lead({ message, storeRelease: { target, platforms?, resumeRunId?, resolution? } })` (`target: \"staging\"` by default, `target: \"production\"` only with explicit Owner approval) and `supervisor_record_store_note({ target: \"lessons\" | \"app\", content, appKey? })` (never modifying `<project-root>`).",
  "- Present any `Hole`/`day0`/`account-policy` `Review preflight` summary, **Console handoff guide**, and anti-rejection warnings verbatim to the Owner in chat and pass their confirmation back via `resumeRunId` + `resolution`.",
].join("\n");

function isStoreReleaseRunnerWakeupText(text: string): boolean {
  return /\[Store release (?:failed|paused at Hole|completed|internal error)\]/i.test(text);
}

function isStoreReleaseHoleReportText(text: string): boolean {
  return /Console handoff guide|consoleGuideDigest|CONSOLE_GUIDE\.md|Review preflight|antiRejectionWarnings|Anti-rejection warnings|day0-store-init|\bday0\b|account-policy|price-conflict|store-assets-approval|final-release-approval|holeKind|Store release paused|\bHole\b/i.test(text);
}

export function isBlockedByAttention(agent: SurfaceAgentSnapshot): boolean {
  return agent.requiresAttention === true && agent.attentionReason === "permission";
}

/**
 * Whether a non-archived seat (`Lead` or `Supervisor`) is ready to receive a
 * mailbox batch (ADR 0031): both `"idle"` and Paseo's idle-runtime-collected
 * `"closed"` state (`archivedAt === null`) are ready when not blocked by a
 * mid-turn permission prompt (`isBlockedByAttention`). Calling `.send(prompt)`
 * on a `"closed"` seat automatically resumes its runtime from persistence.
 */
export function isSeatReadyForMail(agent: SurfaceAgentSnapshot): boolean {
  return (agent.status === "idle" || agent.status === "closed") && !isBlockedByAttention(agent);
}

export { readLeadContextTokens } from "./context-tokens.ts";
export type { LeadContextTokens } from "./context-tokens.ts";

/** The ensure result the surface handlers' `leadEnsure` / `supervisorEnsure` answers — the runtime's seat door. */
export type EnsureLeadResult =
  | { ok: true; agentId: string; created: boolean; projectRoot: string; slug: string }
  | { ok: false; code: string; error: string };

export type LeadSeatEnsureResult = EnsureLeadResult;

export type LeadMailboxStateChangeKind =
  | "mail_queued"
  | "mail_delivered"
  | "mail_acked"
  | "mail_requeued"
  | "mailbox_recovered"
  | "mailbox_rotated"
  | "mailbox_reset"
  | "registration_written"
  | "peer_watchdog";

export interface LeadMailboxStateChange {
  projectSlug: string;
  kind: LeadMailboxStateChangeKind;
}

export interface LeadMailRuntimeDeps {
  factory: Factory;
  stateDir: string;
  home?: string;
  /**
   * An already-constructed Per-Project Factory registry (v0.0.92): when
   * present, the runtime uses THIS instance instead of resolving the
   * process-wide one — so a test's runtime, Spool, and assertions share one
   * registry per stateDir. Production omits it (the shell's
   * `factoryRegistryFor` returns the one registry the whole process uses).
   */
  registry?: FactoryRegistry;
  stopAgent?: (agentId: string, home?: string) => Promise<DaemonReply>;
  /** The daemon to deliver through — the live PaseoApi or the tests' fake. */
  daemon: SurfaceDaemonApi | (() => SurfaceDaemonApi);
  /**
   * Auto-ensure a Project's Lead seat (ADR 0013 Decision 4's
   * `ensureProjectSeat("lead")`): the surface handlers' `leadEnsure` is the
   * implementation — find-or-create the standing `seat=lead` agent at the
   * Project's root under its lane.
   */
  ensureLead: (input: { projectRoot: string; message?: string; accountSlot?: string; laneOverride?: string }) => Promise<EnsureLeadResult>;
  /**
   * Retire a Project's Lead (v0.0.20, ADR 0013 §5): the surface handlers'
   * `leadRotate` is the implementation — the `retireSeat` sequence of
   * best-effort cancel, `archive()`, and registration `lead: null`. The
   * handoff's archive step rides it.
   */
  retireLead: (input: { projectRoot: string }) => Promise<{ ok: true; agentId: string } | { ok: false; code: string; error: string }>;
  /**
   * The per-Project usage rollup runtime (v0.0.87, ADR 0043 §3): the outgoing
   * Lead's final session usage is flushed into `<projectStateDir>/usage.json`
   * the moment the Lead-mark (160k) handoff archives it — rotated sessions are never
   * lost from the Project's totals.
   */
  usage?: UsageRuntime;
  /**
   * Store-root overrides for the multi-provider context sensor (tests pass
   * temp homes; the default resolves the operator's real provider stores).
   */
  usagePaths?: UsagePaths;
  /**
   * Optional override for the `handing_over` extraction fuse timeout in ms
   * (v0.0.28, ADR 0018 §3; defaults to `HANDOFF_EXTRACTION_TIMEOUT_MS = 180_000`).
   */
  handoffTimeoutMs?: number;
  ownerHandoffTimeoutMs?: number;
  /**
   * The released-Supervisor settle door (v0.6.1 review fix, ADR 0057 §4): the
   * surface's `settleReleasedSupervisor` is the implementation. The lost-Lead
   * path fires it when a parented Lead is archived from OUTSIDE the plugin —
   * every released Supervisor waiting on that Lead archives (the cascade risk
   * died with the Lead) and its record clears, so a release always has a
   * settlement path even when the Lead never hands off through the plugin.
   */
  settleReleasedSupervisor?: (input: { slug: string; leadAgentId: string }) => Promise<void>;
  /** Optional daemon WS revive/fetch bridge for lossless seat revive (ADR 0090). */
  reviveBridge?: ReviveDaemonBridge;
  /** Optional model/thinking sync overrides (tests). */
  setAgentModel?: (agentId: string, model: string, home?: string) => Promise<DaemonReply>;
  setAgentThinking?: (agentId: string, thinkingOptionId: string, home?: string) => Promise<DaemonReply>;
  /** Optional Multi-Repo Product service for waitFor / Digest / Contract coordination. */
  productService?: ProductService;
  /** Optional QuotaReader for proactive routing on Peer handoffs and watchdog replacements. */
  quotaReader?: QuotaReader;
  /** Optional PeerWatchdog timing overrides (tests). */
  watchdogTimings?: Partial<WatchdogTimings>;
  /** Optional GateQueue running/queued predicate for PeerWatchdog Rule A exclusion. */
  isGateActive?: (slug: string, task: string) => boolean;
  /** Optional hook notified when mailbox state or project registration is mutated. */
  onStateChange?: (event: LeadMailboxStateChange) => void;
  onLog?: (message: string) => void;
  logger?: { warn?: (message: string) => void; info?: (message: string) => void; error?: (message: string) => void };
}

/** One runtime's public face — see the module doc for each member's law. */
export interface LeadMailRuntime {
  handoff(input: HandoffRequest): Promise<HandoffReply>;
  hasPendingHandoff(slug: string): boolean;
  /** Gates, spawned/running Task Peers, and delivered standing-seat turns. */
  hasActiveWork(): Promise<boolean>;
  dispatchLead(request: SpoolLeadDispatchRequest, options?: { existingDesignSnapshot: true }): Promise<SpoolReply>;
  dispatchSupervisor(request: SpoolSupervisorDispatchRequest): Promise<SpoolReply>;
  reportSupervisor(request: SpoolSupervisorReportRequest): Promise<SpoolReply>;
  notifyPeer(input: { task: string; kind: "verdict" | "needs_human" | "peer_challenge"; text: string; projectSlug?: string }): Promise<void>;
  enqueueLeadMail(
    slug: string,
    mail: { requestId?: string; to?: MailRecipient; from: LeadMailFrom; kind: LeadMailKind; task?: string; storeRelease?: boolean; text: string },
  ): Promise<{ mailId: string }>;
  notifySupervisorSetup(slug: string, requestId: string, text: string): Promise<{ mailId: string }>;
  pumpProjectLead(slug: string): Promise<void>;
  pumpProjectSupervisor(slug: string): Promise<void>;
  pumpProductSupervisor(productSlug: string): Promise<void>;
  /**
   * The turn-boundary state machine (ticket 07 / v0.0.23): `agent.turn_ended`
   * for a registered Lead or Supervisor, with the event's outcome kind and
   * timeline (structural — no SDK types here). Never rejects; every failure
   * logs and holds.
   */
  onLeadTurnEnded(input: LeadTurnEndedInput): Promise<void>;
  startupRecovery(): void;
  /**
   * Pump every registered Project's Lead lane then Supervisor lane (v0.0.31,
   * ADR 0017 §5/§6) — invoked the moment the daemon API is captured at boot
   * (`onPaseoCaptured`), so mail requeued by `startupRecovery()` or queued by
   * an early spool drain (before `paseoApi` arrived) delivers immediately
   * instead of waiting for the next dispatch.
   */
  pumpAll(): Promise<void>;
  /** Periodic Peer context observation without retrying unrelated seat mail. */
  sweepPeers(): Promise<void>;
  /**
   * The rotation settle (ADR 0013 Decision 3's last arm): requeue any
   * un-acked in-flight delivery of one Project's mailbox as `mail_requeued`
   * (`reason: "lead-rotated"`) — the surface's `retireSeat` fires it through
   * its `onLeadRetired` door after a Lead is archived, so a manual rotate
   * racing a live delivery never strands the batch `inFlight`. Idempotent.
   */
  settleLeadRotation(slug: string): void;
  /**
   * The lost-Lead door (v0.6.1, ADR 0057 §4): the shell's
   * `agent.archive.after` registration hands every daemon archive event here.
   * An archive of a registered Lead that the plugin did NOT perform itself
   * (`markPluginArchive` was never fired for the id) clears the binding,
   * requeues delivered-but-unacked Lead mail (`mail_requeued`, reason
   * `lead_lost`), marks the on-disk handover stale-unknown, settles every
   * released Supervisor waiting on that Lead (the `settleReleasedSupervisor`
   * door — the cascade risk died with the Lead), and pumps — the
   * normal succession path creates the successor with the handover plus a
   * staleness line. Never rejects; every failure logs and holds.
   */
  onAgentArchived(input: { agentId: string; wasRunningAtArchive?: boolean }): Promise<void>;
  /**
   * Records that the plugin itself is about to archive `agentId` (v0.6.1,
   * ADR 0057 §4) — the surface fires this BEFORE its own archive calls, so
   * the daemon's `agent.archive.after` for that id is recognised as a plugin
   * archive and `onAgentArchived` never runs lost-Lead recovery for it. The
   * marker persists across plugin restarts (the daemon may deliver its event
   * late); it is consumed by the event and cleared by `clearPluginArchive`
   * when the archive call fails.
   */
  markPluginArchive(agentId: string): void;
  /**
   * Clears a marker set by `markPluginArchive` (v0.6.1 review fix): the
   * surface fires it when its own archive call FAILED — the plugin did not
   * archive the id after all, so a later genuine outside archive of the same
   * id must not be swallowed by a stale marker.
   */
  clearPluginArchive(agentId: string): void;
  /** Checks whether `agentId` is currently marked as a plugin-initiated archive. */
  isPluginArchived(agentId: string): boolean;
  /**
   * Quiet-Point Early-Yield check for Lead tool replies (`contract`/`accept`/`close`):
   * calls `observeRotation` (best-effort) and returns a single yield note only when
   * `rotation_pending` is durably persisted and no Peer is currently in flight.
   */
  checkLeadQuietYieldHint(slug: string): Promise<string | null>;
  /**
   * Lazy Lead revive check for `dispatchLead` and `surface.leadEnsure`:
   * evaluates `revivable-lead.json`, `lead-revive-guard.json`, `rotationState`,
   * and provider family before creating a fresh `0%`-context Lead.
   */
  reopenOrReviveLeadIfNeeded(slug: string): Promise<
    | { ok: true; agentId: string; revived: boolean; created: boolean }
    | { ok: false; code: string; error: string }
    | undefined
  >;
  /**
   * Explicit Owner-triggered `Reopen` for a `Closed · Revivable` Supervisor
   * (standalone or Product) or Lead seat (`factory.seat.reopen`).
   */
  reopenSeat(input: {
    projectRoot?: string;
    project?: string;
    product?: string;
    seat: "supervisor" | "lead";
  }): Promise<
    | { ok: true; seat: "supervisor" | "lead"; agentId: string; revived: boolean; summary: string }
    | { ok: false; code: string; error: string }
  >;
  /**
   * Clears in-memory retry and handoff state for one Project (`slug`), used
   * by `Project reset` (`v0.0.24`, ADR 0015 §5).
   */
  resetProjectMailbox(slug: string): void;
  /**
   * Rotate seats (ADR 0060): cancels every in-flight seat job of one Project,
   * clears its seat runtime and drops its mail and Lead handover files — the
   * Peers' handoff state is left alone.
   */
  rotateProjectMailbox(slug: string): void;
  rotateProductSupervisorMailbox(productSlug: string): void;
  /**
   * Marks one seat `agentId` as having already received its initial kickoff
   * turn (v0.0.28, ADR 0018 §2).
   */
  markKickoffSent(agentId: string): void;
  /** Whether a seat has already received its initial user/kickoff turn. */
  isSeatStarted(agent: { id: string; lastUserMessageAt?: string | null }): boolean;
  /** PeerWatchdog instance supervising task-bound Peers. */
  watchdog: PeerWatchdogRuntime;
  /** Clears `pausedByOwner` when the Owner opens/resumes a Peer session directly in chat. */
  onPeerSessionOpen(input: { agentId: string; cwd?: string; purpose?: string; reason?: string }): boolean;
  /**
   * Clears all active handoff extraction timers on shutdown (v0.0.28, ADR 0018 §3).
   */
  stop(): void;
}

/** What the `agent.turn_ended` wiring hands the machine — the SDK event reduced to plain data. */
export interface LeadTurnEndedInput {
  agentId: string;
  /**
   * The discriminated turn outcome (`PluginTurnOutcome`'s shape, structural —
   * no SDK types here): only `kind` is interpreted; the failure payloads ride
   * through unexamined for the caller's benefit.
   */
  outcome: { kind: "completed" | "failed" | "canceled"; error?: { message: string; code?: string }; reason?: string };
  timeline?: readonly { type: string; text?: string }[];
  turnId?: string | null;
  /** Suppresses watchdog Lead failure mail when reactive quota fallback took over the Peer. */
  suppressPeerFailureMail?: boolean;
  /** Skips retrying a failed batch on an exhausted Lead/Supervisor seat before reactive replacement. */
  suppressFailedBatchRetry?: boolean;
}

export function createLeadMailRuntime(deps: LeadMailRuntimeDeps): LeadMailRuntime {
  const handingOverBySlug = new Set<string>();
  const handoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Slugs with an extraction send whose turn has not ended yet (v0.2.2, ADR
   * 0050 Decision 2) — suppresses a pre-timeout re-send in the window between
   * the send and the daemon flipping the Lead to `running`. Cleared when the
   * extraction turn ends (any outcome) or the episode completes; after a
   * restart the durable `rotationState` plus the same pause-aware fuse rule
   * carry the decision without it.
   */
  const extractionOutstandingBySlug = new Set<string>();
  const countWaitingPeers = (slug: string, events: readonly LedgerEvent[], live: Map<string, SurfaceAgentSnapshot>) =>
    foldTasks(events).filter(task => !task.accepted && boundTaskPeers({
      stateDir: deps.stateDir, slug, task: task.task, events, live: [...live.values()],
    }).some(peer => peer.status !== "error")).length;
  const progressOf = (slug: string) => readHandoffProgress(deps.stateDir, slug, "lead");
  const updateProgress = (slug: string, patch: Partial<HandoffProgress>): void => {
    const previous = progressOf(slug);
    const current = previous?.state === "done" && patch.state === "scheduled" ? null : previous;
    const loaded = loadLanes(deps.stateDir, slug);
    const lane = loaded.ok ? loaded.lanes.lead : "pi/zcode/glm-5.3";
    const now = new Date().toISOString();
    writeHandoffProgress(deps.stateDir, slug, { seat: "lead", reason: "context-mark", state: "scheduled", fromLane: laneRef(lane), toLane: laneRef(lane), startedAt: now, ...current, ...patch, updatedAt: now });
  };
  const extractionTimeout = (slug: string) => progressOf(slug)?.reason === "context-mark" || progressOf(slug) === null ? handoffTimeoutMs : deps.ownerHandoffTimeoutMs ?? 90_000;
  const handoffTimeoutMs = deps.handoffTimeoutMs ?? HANDOFF_EXTRACTION_TIMEOUT_MS;
  const lastLeadTurnAt = new Map<string, string>();
  const retriedFailedMailIds = new Set<string>();
  const kickoffSentAgentIds = new Set<string>();
  const inFlightKickoffAgentIds = new Set<string>();
  const failedFirstTurnAgentIds = new Set<string>();
  const pendingHandoffByAgentId = new Map<string, string>();
  const inFlightHandoffByAgentId = new Map<string, string>();
  const inFlightTopologyRevisionByAgentId = new Map<string, number>();
  const clearHandoffTimer = (slug: string): void => {
    const timer = handoffTimers.get(slug);
    if (timer !== undefined) {
      clearTimeout(timer);
      handoffTimers.delete(slug);
    }
  };
  const stop = (): void => {
    peerHandoff.stop();
    supervisorHandoff.stop();
    for (const timer of handoffTimers.values()) clearTimeout(timer);
    handoffTimers.clear();
  };
  const log = deps.onLog ?? (() => {});
  const warn = (message: string): void => {
    log(message);
    deps.logger?.warn?.(message);
  };
  // The Per-Project Factory registry (v0.0.89, ADR 0045 §1): every Ledger read
  // below scopes to the OWNING Project's Factory — the post-split root Ledger
  // the runtime was wired with carries no Contracts, so kickoff rosters,
  // in-flight Peer detection, and contract workspace lookups would all read an
  // empty stream. A slug the registry cannot open falls back to the wired
  // Factory, and a task the Project's Factory does not own but the wired
  // Factory still does reads from the wired one (the legacy root bridge, the
  // spool router's own law) — never a wrong-Project stream. Production wires
  // nothing here (the process-wide `factoryRegistryFor` resolves the shell's
  // one registry); tests pass their own `registry` so the runtime, the Spool,
  // and the assertions share ONE instance per stateDir.
  const registry = deps.registry ?? factoryRegistryFor(deps.stateDir, { root: deps.factory });
  const ledgerSource = { factory: deps.factory, registry };
  const projectFactory = (slug: string): Factory => projectFactoryOf(ledgerSource, slug);
  /** The Factory owning `task` for this Project — the Project's own first, the wired root-bridge second. */
  const taskFactoryOf = (slug: string, task: string | undefined): Factory => sharedTaskFactoryOf(ledgerSource, slug, task);
  /** The Project's Ledger stream: its OWN Factory's events plus any task the wired Factory still owns (the legacy root bridge). */
  const projectStreamOf = (slug: string): readonly LedgerEvent[] => sharedProjectStreamOf(ledgerSource, slug);
  const projectOwnAndTaskEventsOf = (slug: string, explicitRoot?: string): readonly LedgerEvent[] => {
    const root = explicitRoot ?? readProjectRegistration(deps.stateDir, slug)?.root;
    return root !== undefined && root !== ""
      ? sharedProjectOwnAndTaskEventsOf(ledgerSource, deps.stateDir, slug, root)
      : projectStreamOf(slug);
  };
  /** Every available Ledger stream — the root fallback's plus each ALREADY-OPEN
   * Project's (a pure peek: the polling paths must never open, validate, or
   * recover a Ledger mid-maintenance, and a read never mints state). */
  const eventStreamsOf = (): readonly (readonly LedgerEvent[])[] => {
    const streams: (readonly LedgerEvent[])[] = [deps.factory.ledger.events];
    for (const slug of registry.slugs()) {
      const factory = registry.cachedFactoryFor(slug);
      if (factory !== undefined && factory !== deps.factory) streams.push(factory.ledger.events);
    }
    return streams;
  };
  const resolveDaemon = (): SurfaceDaemonApi => (typeof deps.daemon === "function" ? deps.daemon() : deps.daemon);
  const mailboxPath = (slug: string): string => join(projectStateDir(deps.stateDir, slug), "mailbox.jsonl");
  const supervisorProductOf = (slug: string): ProductRegistration | undefined =>
    findProductByProject(deps.stateDir, slug);
  const emitStateChange = (projectSlug: string, kind: LeadMailboxStateChangeKind): void => {
    deps.onStateChange?.({ projectSlug, kind });
  };
  const queueMail = (slug: string, mail: Parameters<typeof appendMailQueued>[1]) => {
    const queued = appendMailQueued(mailboxPath(slug), mail);
    emitStateChange(slug, "mail_queued");
    return queued;
  };
  const queueProductMail = (
    productSlug: string,
    mail: Parameters<typeof appendMailQueued>[1],
    stateChangeSlug?: string,
  ) => {
    const queued = appendMailQueued(productMailboxPath(deps.stateDir, productSlug), mail);
    const notifySlug = stateChangeSlug ?? mail.fromProject ?? readProductRegistration(deps.stateDir, productSlug)?.primaryProject ?? productSlug;
    emitStateChange(notifySlug, "mail_queued");
    return queued;
  };
  const deliverMail = (slug: string, delivery: Parameters<typeof appendMailDelivered>[1]): void => {
    appendMailDelivered(mailboxPath(slug), delivery);
    emitStateChange(slug, "mail_delivered");
  };
  const ackMail = (slug: string, ack: Parameters<typeof appendMailAcked>[1]): void => {
    appendMailAcked(mailboxPath(slug), ack);
    emitStateChange(slug, "mail_acked");
  };
  const requeueMail = (slug: string, requeue: Parameters<typeof appendMailRequeued>[1]): void => {
    appendMailRequeued(mailboxPath(slug), requeue);
    emitStateChange(slug, "mail_requeued");
  };
  const recoverMailbox = (
    slug: string,
    reason: Parameters<typeof recoverLeadMailbox>[1],
    to?: Parameters<typeof recoverLeadMailbox>[2],
  ) => {
    const settled = recoverLeadMailbox(mailboxPath(slug), reason, to);
    if (settled.length > 0) emitStateChange(slug, "mailbox_recovered");
    return settled;
  };
  const writeRegistration = (slug: string, patch: ProjectRegistrationPatch): void => {
    writeNormalizedProjectRegistration(deps.stateDir, slug, patch, { onLog: log });
    emitStateChange(slug, "registration_written");
  };
  const peerBlockersQueued = new Set<string>();
  const peerHandoff = createPeerHandoffRuntime({
    factory: deps.factory, factoryFor: (slug, task) => taskFactoryOf(slug, task), eventsFor: slug => projectOwnAndTaskEventsOf(slug), stateDir: deps.stateDir, home: deps.home, stopAgent: deps.stopAgent,
    daemon: resolveDaemon, timeoutMs: handoffTimeoutMs, ownerTimeoutMs: deps.ownerHandoffTimeoutMs, readTokens: (agent) => readLeadContextTokens(agent, deps.usagePaths), log,
    markPluginArchive: (agentId) => markPluginArchive(agentId),
    clearPluginArchive: (agentId) => clearPluginArchive(agentId),
    ...(deps.usage === undefined ? {} : { recordUsage: async (input: { slug: string; task: string; agent: SurfaceAgentSnapshot }) => { await deps.usage!.meterAgentBoundary({ task: input.task, agent: input.agent, slug: input.slug }); } }),
    isPausedByOwner: (slug, task) => peerWatchdog.isPausedByOwner(slug, task),
    queueNotice: (slug, task, key, text) => {
      queueMail(slug, { requestId: `peer-owner-handoff:${task}:${key}:lead`, to: "lead", from: "peer", kind: "report", task, text });
      peerBlockersQueued.add(slug);
    },
    queueBlocked: (slug, task, epoch, text) => {
      // ADR 0053 Decision 2 / spec Decision 6: a context-ceiling blocker is a
      // genuine needs-human-grade Peer stall, but it routes exclusively to the
      // Lead mailbox — Supervisor mail comes only from Owner directives and
      // `lead_report_to_supervisor`, never from a Peer stall.
      queueMail(slug, { requestId: `peer-context-ceiling:${task}:${epoch}:lead`, to: "lead", from: "peer", kind: "needs_human", task, text });
      peerBlockersQueued.add(slug);
    },
    ...(deps.quotaReader === undefined ? {} : { quotaReader: deps.quotaReader }),
    wake: async slug => {
      const project = readProjectRegistration(deps.stateDir, slug);
      if (project) await observePeers(project);
    },
  });
  const peerWatchdog = createPeerWatchdog({
    stateDir: deps.stateDir,
    ...(deps.home === undefined ? {} : { paseoHome: deps.home, home: deps.home }),
    factory: deps.factory,
    registry,
    eventsFor: (slug, root) => projectEventsOf(slug, root),
    taskFactoryFor: (slug, task) => taskFactoryOf(slug, task),
    daemon: resolveDaemon,
    ...(deps.stopAgent === undefined ? {} : { stopAgent: deps.stopAgent }),
    ...(deps.reviveBridge === undefined ? {} : { reviveBridge: deps.reviveBridge }),
    ...(deps.setAgentModel === undefined ? {} : { setAgentModel: deps.setAgentModel }),
    ...(deps.setAgentThinking === undefined ? {} : { setAgentThinking: deps.setAgentThinking }),
    ...(deps.usage === undefined ? {} : { usage: deps.usage }),
    ...(deps.quotaReader === undefined ? {} : { quotaReader: deps.quotaReader }),
    isExtracting: (slug, task) => peerHandoff.isExtracting(slug, task),
    ...(deps.isGateActive === undefined ? {} : { isGateActive: deps.isGateActive }),
    isPluginArchived: (agentId) => isPluginArchived(agentId),
    markPluginArchive: (agentId) => markPluginArchive(agentId),
    clearPluginArchive: (agentId) => clearPluginArchive(agentId),
    queueLeadMail: (slug, mail) => {
      queueMail(slug, mail);
    },
    emitStateChange: (slug, _reason) => {
      emitStateChange(slug, "peer_watchdog");
    },
    ...(deps.watchdogTimings === undefined ? {} : { timings: deps.watchdogTimings }),
    onLog: log,
  });

  // The Project's seat epoch (ADR 0060, S1): Rotate seats bumps it, and every
  // lane job carries the epoch it was admitted under. Rotate lands from
  // outside the lane (it holds the Project's own Factory, this lane holds the
  // root's), so a job paused on an await can resume after the rotation. Every
  // such job re-checks `stillCurrent` after each await and before each write
  // that could carry old context forward — a handover file, a Substitute, a
  // seat create, a kickoff — and abandons when the epoch moved.
  const seatEpochs = new Map<string, number>();
  const seatEpochOf = (slug: string): number => seatEpochs.get(slug) ?? 0;
  const laneEpochs = new AsyncLocalStorage<{ slug: string; epoch: number }>();
  const stillCurrent = (slug: string, where: string): boolean => {
    const lease = laneEpochs.getStore();
    if (lease === undefined || lease.slug !== slug || lease.epoch === seatEpochOf(slug)) return true;
    log(`lead-mailbox: ${where} of ${slug} abandoned — the Project's seats were rotated while it was in flight`);
    return false;
  };
  /** A seat created for a job the rotation superseded: retire every live Lead candidate, nothing carries over. */
  const abandonSupersededLead = async (slug: string, root: string): Promise<void> => {
    const retired = await deps.retireLead({ projectRoot: root }).catch((error) => ({ ok: false as const, code: "retire-failed", error: messageOf(error) }));
    if (!retired.ok && retired.code !== "no-lead") log(`lead-mailbox: could not retire the superseded Lead of ${slug} (${retired.code}: ${retired.error})`);
  };

  const deferredProductNotices = new Map<
    string,
    Array<{ productSlug: string; stateChangeSlug: string; mail: Parameters<typeof appendMailQueued>[1] }>
  >();

  const productLane = <T>(productSlug: string, run: () => Promise<T>): Promise<T> =>
    withProductIngressLock(deps.stateDir, productSlug, () =>
      deps.factory.history.runOperation(run),
    );

  const projectLane = async <T>(slug: string, run: () => Promise<T>): Promise<T> => {
    const result = await withProjectIngressLock(deps.stateDir, slug, () =>
      deps.factory.history.runOperation(() => laneEpochs.run({ slug, epoch: seatEpochOf(slug) }, run)),
    );
    const pendingNotices = deferredProductNotices.get(slug);
    if (pendingNotices !== undefined && pendingNotices.length > 0) {
      deferredProductNotices.delete(slug);
      for (const notice of pendingNotices) {
        try {
          await productLane(notice.productSlug, async () => {
            queueProductMail(notice.productSlug, notice.mail, notice.stateChangeSlug);
            await drainProductSupervisorMailbox(notice.productSlug);
          });
        } catch (err) {
          log(`lead-mailbox: deferred Product Supervisor notice for ${notice.productSlug} failed (${messageOf(err)})`);
        }
      }
    }
    return result;
  };

  const supervisorHandoff = createSupervisorHandoffRuntime({
    stateDir: deps.stateDir, daemon: resolveDaemon, timeoutMs: deps.ownerHandoffTimeoutMs ?? 90_000,
    onLane: projectLane, onProductLane: productLane, renderMail: renderSupervisorMailBatch, log,
    markKickoffSent: id => { kickoffSentAgentIds.add(id); inFlightKickoffAgentIds.add(id); },
    evidence: slug => {
      const events = projectOwnAndTaskEventsOf(slug);
      const digestEvents = events.filter(evt => !(evt.event === "git_blocked" && (!("task" in evt) || typeof evt.task !== "string")));
      return { events, digest: renderLedgerDigest(digestEvents), tasks: renderOpenTaskEvidence(foldTasks(events)) };
    },
    retire: async (slug, agent, productSlug) => {
      const product = productSlug !== undefined
        ? readProductRegistration(deps.stateDir, productSlug)
        : supervisorProductOf(slug);
      const entries = (await resolveDaemon().agents.list({ filter: { includeArchived: false, includeBackground: true } })).entries;
      if (product !== undefined) {
        const children = entries.map((e) => e.agent).filter((a) => {
          if (a.archivedAt || a.parentAgentId !== agent.id) return false;
          for (const member of product.members) {
            const mReg = readProjectRegistration(deps.stateDir, member.slug);
            if (a.id === mReg?.lead || (a.labels.seat === "lead" && a.labels.project === member.slug)) {
              return true;
            }
          }
          return false;
        });
        if (children.length > 0) {
          const updated = writeProductRegistration(deps.stateDir, {
            ...product,
            releasedSupervisors: [
              ...(product.releasedSupervisors ?? []).filter((r) => r.agentId !== agent.id),
              { agentId: agent.id, waitingOnLeads: children.map((c) => c.id), releasedAt: new Date().toISOString(), reason: "supervisor-handoff" },
            ],
            updatedAt: new Date().toISOString(),
          });
          emitStateChange(updated.primaryProject, "registration_written");
          return;
        }
        if (deps.usage) await deps.usage.flushAgent(agent, { slug: product.primaryProject });
        await (deps.stopAgent ?? stopAgentViaCli)(agent.id, deps.home);
        markPluginArchive(agent.id);
        try { await resolveDaemon().agents.ref(agent.id).archive(); }
        catch (error) { clearPluginArchive(agent.id); throw error; }
        return;
      }
      const reg = readProjectRegistration(deps.stateDir, slug);
      if (!reg) return;
      const child = entries.map(e => e.agent).find(a => !a.archivedAt && a.parentAgentId === agent.id && (a.id === reg.lead || (a.labels.seat === "lead" && a.labels.project === slug)));
      if (child) {
        writeRegistration(slug, { root: reg.root, releasedSupervisors: [...(reg.releasedSupervisors ?? []).filter(r => r.agentId !== agent.id), { agentId: agent.id, waitingOnLead: child.id, releasedAt: new Date().toISOString() }] });
        return;
      }
      if (deps.usage) await deps.usage.flushAgent(agent, { slug });
      await (deps.stopAgent ?? stopAgentViaCli)(agent.id, deps.home);
      markPluginArchive(agent.id);
      try { await resolveDaemon().agents.ref(agent.id).archive(); }
      catch (error) { clearPluginArchive(agent.id); throw error; }
    },
  });

  /** `rotationState` as it sits in `project.json` — the typed field, absent folding to "normal". */
  const readRotationState = (slug: string): LeadRotationState => readProjectRegistration(deps.stateDir, slug)?.rotationState ?? "normal";

  /** Persists a rotation transition under the registry's merge-by-field law (the seats' precedent). */
  const writeRotationState = (slug: string, root: string, patch: { rotationState: LeadRotationState | null; handoffRequestedAt?: string | null }): void => {
    writeRegistration(slug, {
      root,
      rotationState: patch.rotationState,
      ...(patch.handoffRequestedAt === undefined ? {} : { handoffRequestedAt: patch.handoffRequestedAt }),
    });
  };

  const enqueueLeadMail = (
    slug: string,
    mail: { requestId?: string; to?: MailRecipient; from: LeadMailFrom; kind: LeadMailKind; task?: string; storeRelease?: boolean; text: string },
  ): Promise<{ mailId: string }> => {
    if (mail.to === "supervisor") {
      const product = supervisorProductOf(slug);
      if (product !== undefined) {
        return productLane(product.slug, async () => {
          const queued = queueProductMail(product.slug, { ...mail, fromProject: slug }, slug);
          return { mailId: queued.mailId };
        });
      }
    }
    return projectLane(slug, async () => {
      const queued = queueMail(slug, mail);
      return { mailId: queued.mailId };
    });
  };

  const notifySupervisorSetup = async (
    slug: string,
    requestId: string,
    text: string,
  ): Promise<{ mailId: string }> => {
    const queued = await enqueueLeadMail(slug, {
      requestId,
      to: "supervisor",
      from: "system",
      kind: "report",
      text,
    });
    await pumpProjectSupervisor(slug);
    return queued;
  };

  /**
   * The ADR 0017 §2 identity fallback: a seat spawned under its native role
   * provider (`factory-lead` / `factory-supervisor`) or bound in
   * `project.json` without labels — the native New Chat path — still answers
   * when the labels filter finds nothing. Only the registration's bound agent
   * id or a role-provider agent pinned to this Project by label or cwd is
   * accepted, so a neighbor Project's seat is never grabbed.
   */
  const liveLeadAgent = async (daemon: SurfaceDaemonApi, slug: string): Promise<SurfaceAgentSnapshot | undefined> =>
    (await liveSeatCandidates(daemon, deps.stateDir, "lead", slug))[0];
  const liveSupervisorAgent = async (daemon: SurfaceDaemonApi, slug: string): Promise<SurfaceAgentSnapshot | undefined> =>
    (await liveSeatCandidates(daemon, deps.stateDir, "supervisor", slug))[0];
  const liveProductSupervisorAgent = async (
    daemon: SurfaceDaemonApi,
    product: ProductRegistration,
  ): Promise<SurfaceAgentSnapshot | undefined> => {
    const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
    const agents = [...new Map(page.entries.map((entry) => [entry.agent.id, entry.agent])).values()];
    const releasedIds = new Set((product.releasedSupervisors ?? []).map((r) => r.agentId));
    const memberSlugs = new Set(product.members.map((m) => m.slug));
    const memberRoots = new Set(
      product.members
        .map((m) => readProjectRegistration(deps.stateDir, m.slug)?.root)
        .filter((root): root is string => typeof root === "string" && root !== ""),
    );
    const candidates = agents
      .filter((agent) => {
        if (agent.archivedAt !== null || releasedIds.has(agent.id)) return false;
        if (agent.id === product.supervisor) return true;
        const isSup = agent.labels?.seat === "supervisor" || inferRoleFromProviderId(agent.provider) === "supervisor";
        if (!isSup) return false;
        if (agent.labels?.product === product.slug) return true;
        if (typeof agent.labels?.project === "string" && memberSlugs.has(agent.labels.project)) return true;
        if (typeof agent.cwd === "string" && memberRoots.has(agent.cwd)) return true;
        return false;
      })
      .sort(
        (a, b) =>
          Number(b.id === product.supervisor) - Number(a.id === product.supervisor) ||
          Number(b.labels?.product === product.slug) - Number(a.labels?.product === product.slug) ||
          b.updatedAt.localeCompare(a.updatedAt),
      );
    if (candidates[0] !== undefined) return candidates[0];
    return (await liveSeatCandidates(daemon, deps.stateDir, "supervisor", product.primaryProject))[0];
  };

  const computeActiveDirectiveForProject = (slug: string): string | undefined => {
    const projectEvents = readMailboxEvents(mailboxPath(slug));
    const product = supervisorProductOf(slug);
    const productMailboxEvents =
      product !== undefined ? readMailboxEvents(productMailboxPath(deps.stateDir, product.slug)) : undefined;
    const directive = aggregateActiveDirective(projectEvents, {
      ...(productMailboxEvents !== undefined ? { productMailboxEvents } : {}),
      projectSlug: slug,
    });
    return directive ?? undefined;
  };

  const readPriorHandoverForLead = (slug: string, root: string, explicitPrior?: string): string | undefined => {
    const raw =
      (typeof explicitPrior === "string" && explicitPrior.trim() !== "" ? explicitPrior : undefined) ??
      readPriorHandoverExcerpt([
        join(projectStateDir(deps.stateDir, slug), "lead-handoff.md"),
        extractionPath(slug),
      ]);
    return raw !== undefined && raw.trim() !== "" ? normalizeHandoffPaths(raw, [root]) : undefined;
  };

  const fetchArchivedAgentSnapshot = async (agentId: string): Promise<RevivableFetchedAgent | undefined> => {
    if (deps.reviveBridge?.fetchAgent !== undefined) {
      try {
        const fetched = await deps.reviveBridge.fetchAgent(agentId);
        if (fetched !== null && fetched !== undefined) return fetched;
      } catch (err) {
        log(`lead-mailbox: fetchAgent(${agentId}) failed (${messageOf(err)}) — falling back to daemon list`);
      }
    }
    try {
      const page = await resolveDaemon().agents.list({ filter: { includeArchived: true, includeBackground: true } });
      const found = page.entries.find((e) => e.agent.id === agentId)?.agent;
      if (found === undefined) return undefined;
      const raw = found as SurfaceAgentSnapshot & {
        thinkingOptionId?: string | null;
        workspaceId?: string | null;
        persistence?: RevivablePersistenceHandle | null;
      };
      return {
        id: found.id,
        provider: found.provider,
        model: found.model ?? null,
        thinkingOptionId: raw.thinkingOptionId ?? null,
        status: found.status,
        title: found.title ?? null,
        cwd: found.cwd ?? "",
        workspaceId: raw.workspaceId ?? null,
        labels: found.labels ?? {},
        archivedAt: found.archivedAt,
        persistence: raw.persistence ?? null,
      };
    } catch (err) {
      log(`lead-mailbox: daemon agents.list fallback for ${agentId} failed (${messageOf(err)})`);
      return undefined;
    }
  };

  const resolveTargetLane = async (slug: string, seat: "lead" | "supervisor") => {
    const loaded = loadLanes(deps.stateDir, slug);
    let lane = loaded.ok ? loaded.lanes[seat] : "pi/zcode/glm-5.3";
    if (loaded.ok) {
      try {
        const normalized = await normalizeLanesWithDaemon(resolveDaemon(), loaded.lanes);
        lane = normalized[seat];
      } catch {
        // fallback to raw configured lane
      }
    }
    const parsed = parseLane(lane);
    const provider = parsed?.provider ?? lane;
    const model = parsed?.model ?? null;
    const thinkingOptionId = parsed?.thinking ?? null;
    const providerFamily = resolveEffectiveProviderFamily(provider, seat, deps.stateDir, slug);
    return { lane, provider, model, thinkingOptionId, providerFamily };
  };

  const buildRevivableRecordFromSnapshot = (input: {
    seatKind: "lead" | "supervisor" | "product-supervisor";
    projectSlug: string;
    productSlug?: string;
    root: string;
    agentId: string;
    snap: RevivableFetchedAgent | SurfaceAgentSnapshot | undefined;
    wasRunningAtArchive: boolean;
    handoverPath: string;
    workspaceIdFallback?: string | null;
    extraLabels?: Record<string, string>;
  }): RevivableSeatRecord => {
    const seatRole = input.seatKind === "product-supervisor" ? "supervisor" : input.seatKind;
    const loaded = loadLanes(deps.stateDir, input.projectSlug);
    const configuredLane = loaded.ok ? loaded.lanes[seatRole] : "pi/zcode/glm-5.3";
    const parsedConfigured = parseLane(configuredLane);
    const rawProvider = input.snap?.provider ?? parsedConfigured?.provider ?? "pi";
    const rawModel = input.snap?.model ?? parsedConfigured?.model ?? null;
    const rawThinking = (input.snap as { thinkingOptionId?: string | null } | undefined)?.thinkingOptionId ?? parsedConfigured?.thinking ?? null;
    const baseLane = rawModel && !rawProvider.includes("/") ? `${rawProvider}/${rawModel}` : rawProvider;
    const lane = rawThinking ? `${baseLane}:${rawThinking}` : baseLane;
    const providerFamily = resolveEffectiveProviderFamily(rawProvider, seatRole, deps.stateDir, input.projectSlug);
    const rawWorkspaceId = (input.snap as { workspaceId?: string | null } | undefined)?.workspaceId ?? input.workspaceIdFallback ?? null;
    const rawPersistence = (input.snap as { persistence?: RevivablePersistenceHandle | null } | undefined)?.persistence ?? null;
    return {
      version: 1,
      seatKind: input.seatKind,
      agentId: input.agentId,
      projectSlug: input.projectSlug,
      ...(input.productSlug !== undefined ? { productSlug: input.productSlug } : {}),
      provider: rawProvider,
      providerFamily,
      model: rawModel,
      thinkingOptionId: rawThinking,
      lane,
      cwd: input.snap?.cwd || input.root,
      workspaceId: rawWorkspaceId,
      title: input.snap?.title ?? null,
      labels: {
        ...(input.snap?.labels ?? {}),
        ...(input.extraLabels ?? {}),
        seat: seatRole,
        project: input.projectSlug,
        ...(input.productSlug !== undefined ? { product: input.productSlug } : {}),
      },
      persistence: rawPersistence,
      wasRunningAtArchive: input.wasRunningAtArchive,
      archivedAt: (input.snap as { archivedAt?: string | null } | undefined)?.archivedAt ?? new Date().toISOString(),
      reason: "outside-archive",
      handoverPath: input.handoverPath,
    };
  };

  const applySameProviderModelSwitch = async (
    agent: RevivableFetchedAgent,
    target: { model: string | null; thinkingOptionId: string | null },
  ): Promise<void> => {
    if (target.model !== null && target.model !== "" && agent.model !== target.model) {
      try {
        await (deps.setAgentModel ?? setAgentModelViaCli)(agent.id, target.model, deps.home);
      } catch (err) {
        log(`lead-mailbox: post-revive model switch failed for ${agent.id} (${messageOf(err)})`);
      }
    }
    if (target.thinkingOptionId !== null && (agent.thinkingOptionId ?? null) !== target.thinkingOptionId) {
      try {
        await (deps.setAgentThinking ?? setAgentThinkingViaCli)(agent.id, target.thinkingOptionId, deps.home);
      } catch (err) {
        log(`lead-mailbox: post-revive thinking switch failed for ${agent.id} (${messageOf(err)})`);
      }
    }
  };

  const attemptReviveRecord = async (input: {
    record: RevivableSeatRecord;
    projectSlug: string;
    productSlug?: string;
    seatKind: "lead" | "supervisor" | "product-supervisor";
    root: string;
    target: { lane: string; provider: string; model: string | null; thinkingOptionId: string | null; providerFamily: string };
    labels: Record<string, string>;
    afterRevive?: (revived: RevivableFetchedAgent) => Promise<void> | void;
  }): Promise<{ ok: true; agent: RevivableFetchedAgent } | { ok: false; reason: string }> => {
    const bridge = deps.reviveBridge;
    if (bridge === undefined) return { ok: false, reason: "revive-bridge-unavailable" };
    const seatRole = input.seatKind === "product-supervisor" ? "supervisor" : input.seatKind;
    const lockToken = beginInFlightRevive({
      stateDir: deps.stateDir,
      seat: input.seatKind,
      projectSlug: input.projectSlug,
      ...(input.productSlug !== undefined ? { productSlug: input.productSlug } : {}),
      agentId: input.record.agentId,
      ...(input.record.persistence?.sessionId ? { sessionId: input.record.persistence.sessionId } : {}),
    });
    try {
      const overrides: ReviveAgentOverrides = {
        cwd: input.record.cwd || input.root,
        ...(input.target.model ? { model: input.target.model } : input.record.model ? { model: input.record.model } : {}),
        ...(input.target.thinkingOptionId ? { thinkingOptionId: input.target.thinkingOptionId } : input.record.thinkingOptionId ? { thinkingOptionId: input.record.thinkingOptionId } : {}),
        ...(input.record.title ? { title: input.record.title } : {}),
      };
      let outcome: Awaited<ReturnType<NonNullable<ReviveDaemonBridge["resumeAgent"]>>> | undefined;
      if (bridge.resumeAgent !== undefined && input.record.persistence !== null) {
        outcome = await bridge.resumeAgent({ handle: input.record.persistence, overrides }).catch((err) => ({ ok: false as const, error: messageOf(err) }));
      }
      if ((outcome === undefined || !outcome.ok) && bridge.importAgent !== undefined && input.record.persistence?.sessionId) {
        const importOutcome = await bridge.importAgent({
          provider: input.target.provider,
          providerId: input.record.provider,
          sessionId: input.record.persistence.sessionId,
          ...(input.record.persistence.nativeHandle ? { providerHandleId: input.record.persistence.nativeHandle } : {}),
          cwd: overrides.cwd ?? input.record.cwd,
          ...(input.record.workspaceId ? { workspaceId: input.record.workspaceId } : {}),
          labels: input.labels,
        }).catch((err) => ({ ok: false as const, error: messageOf(err) }));
        if (importOutcome.ok || outcome === undefined) outcome = importOutcome;
      }
      if (outcome === undefined || !outcome.ok) {
        return { ok: false, reason: outcome?.error ?? "no-persistence-handle" };
      }
      const revived = outcome.agent;
      await applySameProviderModelSwitch(revived, input.target);
      const ref = resolveDaemon().agents.ref(revived.id) as { update?: (patch: { labels?: Record<string, string> }) => Promise<unknown> };
      if (typeof ref.update === "function") {
        try {
          await ref.update({ labels: input.labels });
        } catch (err) {
          log(`lead-mailbox: post-revive label update failed for ${revived.id} (${messageOf(err)})`);
        }
      }
      const usageWithRevive = deps.usage as (UsageRuntime & {
        registerRevivedSession?: (payload: {
          slug: string;
          seat: SessionUsageRecord["seat"];
          priorAgentId: string;
          revivedAgentId: string;
          sessionId: string;
          cwd?: string;
          title?: string | null;
          provider?: string;
          model?: string | null;
          agentSnapshot?: UsageAgentSnapshotLike;
        }) => Promise<ReviveLineageRecord | undefined>;
      }) | undefined;
      if (usageWithRevive?.registerRevivedSession !== undefined) {
        try {
          await usageWithRevive.registerRevivedSession({
            slug: input.projectSlug,
            seat: seatRole,
            priorAgentId: input.record.agentId,
            revivedAgentId: revived.id,
            sessionId: revived.persistence?.sessionId ?? input.record.persistence?.sessionId ?? revived.id,
            cwd: revived.cwd,
            title: revived.title,
            provider: revived.provider,
            model: revived.model,
            agentSnapshot: revived,
          });
        } catch (err) {
          log(`lead-mailbox: registerRevivedSession failed for ${revived.id} (${messageOf(err)})`);
        }
      }
      kickoffSentAgentIds.add(revived.id);
      inFlightKickoffAgentIds.delete(revived.id);
      failedFirstTurnAgentIds.delete(revived.id);
      if (input.afterRevive !== undefined) {
        await input.afterRevive(revived);
      }
      return { ok: true, agent: revived };
    } finally {
      endInFlightRevive(lockToken);
    }
  };

  const reopenOrReviveLeadIfNeededUnlocked = async (
    slug: string,
    options?: { bypassGuard?: boolean },
  ): Promise<{ ok: true; agentId: string; revived: boolean; created: boolean } | undefined> => {
    const reg = readProjectRegistration(deps.stateDir, slug);
    if (reg === undefined) return undefined;
    const live = await liveLeadAgent(resolveDaemon(), slug).catch(() => undefined);
    if (live !== undefined && live.status !== "error") {
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: slug });
      return { ok: true, agentId: live.id, revived: false, created: false };
    }
    const revivable = readRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: slug });
    if (revivable === undefined) return undefined;
    const rotation = readRotationState(slug);
    if (rotation !== "normal") {
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: slug });
      if (rotation === "rotation_pending") {
        writeRotationState(slug, reg.root, { rotationState: "normal", handoffRequestedAt: null });
      }
      return undefined;
    }
    const guard = readLeadAutoReviveGuard(deps.stateDir, slug);
    if (options?.bypassGuard !== true && (guard?.countSinceCompletedTurn ?? 0) >= 1) {
      log(`lead-mailbox: ${slug} anti-zombie guard blocked automatic Lead revive (countSinceCompletedTurn=${guard?.countSinceCompletedTurn}) — falling back to fresh 0% Lead`);
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: slug });
      return undefined;
    }
    const target = await resolveTargetLane(slug, "lead");
    if (target.providerFamily !== revivable.providerFamily) {
      log(`lead-mailbox: ${slug} Lead provider drifted (${revivable.providerFamily} -> ${target.providerFamily}) — clearing revivable-lead.json and falling back to fresh 0% Lead`);
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: slug });
      return undefined;
    }
    if (deps.reviveBridge === undefined || revivable.persistence === null) {
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: slug });
      return undefined;
    }
    if (options?.bypassGuard !== true) {
      writeLeadAutoReviveGuard(deps.stateDir, slug, {
        version: 1,
        countSinceCompletedTurn: (guard?.countSinceCompletedTurn ?? 0) + 1,
        lastAutoRevivedAt: new Date().toISOString(),
        lastRevivedAgentId: revivable.agentId,
        lastCompletedTurnAt: guard?.lastCompletedTurnAt ?? null,
      });
    }
    const labels: Record<string, string> = {
      ...revivable.labels,
      seat: "lead",
      project: slug,
    };
    const revived = await attemptReviveRecord({
      record: revivable,
      projectSlug: slug,
      seatKind: "lead",
      root: reg.root,
      target,
      labels,
      afterRevive: (agent) => {
        writeRegistration(slug, { root: reg.root, lead: agent.id });
        clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: slug });
      },
    });
    if (!revived.ok) {
      log(`lead-mailbox: Lead Seat revive failed for ${slug} (${revived.reason}) — clearing revivable-lead.json and falling back to fresh 0% Lead`);
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: slug });
      return undefined;
    }
    log(`lead-mailbox: revived Lead ${revived.agent.id} for ${slug} (prior=${revivable.agentId})`);
    return { ok: true, agentId: revived.agent.id, revived: true, created: false };
  };

  const reopenOrReviveLeadIfNeeded = async (slug: string): Promise<{ ok: true; agentId: string; revived: boolean; created: boolean } | undefined> =>
    projectLane(slug, () => reopenOrReviveLeadIfNeededUnlocked(slug));

  /**
   * The drain (ADR 0013 Decision 3's delivery rule): deliver the queued batch
   * only when the Lead is idle with no pending permissions, the mailbox is
   * unlocked (`rotationState === "normal"`), nothing is in flight, and mail
   * is actually waiting — otherwise the mail simply stays `queued` in the
   * file; holding is the safe state, losing is the bug. Sends first, appends
   * `mail_delivered` after: a failed send leaves the batch queued, never a
   * phantom delivery.
   */
  const hasSeatReceivedFirstTurn = (agent: { id: string; lastUserMessageAt?: string | null }): boolean => {
    if (failedFirstTurnAgentIds.has(agent.id)) return false;
    if (kickoffSentAgentIds.has(agent.id)) return true;
    if (typeof agent.lastUserMessageAt === "string" && agent.lastUserMessageAt.trim() !== "") {
      kickoffSentAgentIds.add(agent.id);
      return true;
    }
    return false;
  };

  const extractionPath = (slug: string) => join(projectStateDir(deps.stateDir, slug), "lead-handoff-extraction.json");
  const readExtraction = (slug: string) =>
    readOptionalJson(extractionPath(slug)) as { requestedAt?: string; prior?: string; stale?: boolean; sends?: number; kickoff?: string; leadLostAt?: string } | undefined;
  /**
   * The parsed on-disk handover (v0.6.1, ADR 0057 §11 hygiene): the body the
   * kickoff feeds, plus the file's own metadata header — the outgoing Lead id
   * and written-at timestamp — when the file carries one. A file without the
   * header parses with `meta: undefined`; an invalid body is `undefined`.
   */
  const readDiskHandoffFile = (slug: string): { meta: HandoffFileMetadata | undefined; body: string } | undefined => {
    try {
      const handoffPath = join(projectStateDir(deps.stateDir, slug), "lead-handoff.md");
      if (!existsSync(handoffPath)) return undefined;
      const parsed = parseHandoffFile(readFileSync(handoffPath, "utf8"));
      return parsed.body.startsWith("# Plugin-built handover") ||
        parsed.body === INTERRUPTED_HANDOFF_EXTRACTION_NOTE ||
        validHandoffText(parsed.body, { role: "lead" })
        ? parsed
        : undefined;
    } catch {
      return undefined;
    }
  };
  const readDiskHandoffText = (slug: string): string | undefined => readDiskHandoffFile(slug)?.body;

  const drainLeadMailbox = async (slug: string): Promise<void> => {
    const path = mailboxPath(slug);
    const state = readLeadMailbox(path);
    if (state.inFlight !== null) return; // a live delivery awaits its turn-end settle
    const registeredLead = readProjectRegistration(deps.stateDir, slug)?.lead;
    const diskHandoffText = readDiskHandoffText(slug);
    const hasPotentialHandoff =
      registeredLead !== undefined &&
      (pendingHandoffByAgentId.has(registeredLead) || (!kickoffSentAgentIds.has(registeredLead) && diskHandoffText !== undefined));
    if (state.queued.length === 0 && !hasPotentialHandoff) return;
    if ((readRotationState(slug) ?? "normal") !== "normal") return; // rotation_pending / handing_over hold the mailbox (ticket 07's machine)
    const daemon = resolveDaemon();
    let lead: SurfaceAgentSnapshot | undefined;
    try {
      lead = await liveLeadAgent(daemon, slug);
    } catch (err) {
      log(`lead-mailbox: cannot read the daemon's agents for ${slug} — holding ${state.queued.length} item(s) queued (${messageOf(err)})`);
      return;
    }
    if (!stillCurrent(slug, "mail drain")) return;
    if (lead === undefined || lead.status === "error") {
      const registration = readProjectRegistration(deps.stateDir, slug);
      if (registration?.root !== undefined) {
        const carriedHandoff =
          lead !== undefined ? (pendingHandoffByAgentId.get(lead.id) ?? inFlightHandoffByAgentId.get(lead.id)) : undefined;
        let ensuredAgentId: string | undefined;
        if (lead === undefined) {
          const revivedLead = await reopenOrReviveLeadIfNeededUnlocked(slug);
          if (!stillCurrent(slug, "mail drain")) return;
          if (revivedLead !== undefined) {
            ensuredAgentId = revivedLead.agentId;
          }
        }
        if (ensuredAgentId === undefined && deps.ensureLead !== undefined) {
          const ensured = await deps.ensureLead({ projectRoot: registration.root });
          if (!stillCurrent(slug, "mail drain")) {
            if (ensured.ok) await abandonSupersededLead(slug, registration.root);
            return;
          }
          if (!ensured.ok) {
            log(`lead-mailbox: cannot ensure lead for ${slug} (${ensured.code}: ${ensured.error}) — holding ${state.queued.length} item(s)`);
            return;
          }
          ensuredAgentId = ensured.agentId;
        }
        if (ensuredAgentId !== undefined && carriedHandoff !== undefined) {
          pendingHandoffByAgentId.set(ensuredAgentId, carriedHandoff);
        }
        if (ensuredAgentId !== undefined) {
          try {
            lead = await liveLeadAgent(daemon, slug);
          } catch (err) {
            log(`lead-mailbox: cannot read the daemon's agents for ${slug} — holding ${state.queued.length} item(s) queued (${messageOf(err)})`);
            return;
          }
          if (!stillCurrent(slug, "mail drain")) return;
        }
      }
    }
    if (lead === undefined) return; // no live Lead — the next dispatch ensures one and pumps again
    if (!isSeatReadyForMail(lead)) return; // a running or permission-waiting Lead is never interrupted (§User Story 12)
    let pendingHandoff = pendingHandoffByAgentId.get(lead.id);
    if (pendingHandoff === undefined && !hasSeatReceivedFirstTurn(lead) && diskHandoffText !== undefined) {
      const root = readProjectRegistration(deps.stateDir, slug)?.root ?? lead.cwd ?? "";
      const events = root !== "" ? projectEventsOf(slug, root) : [];
      const tasks = foldTasks(events);
      const live = await liveAgentsById();
      if (!stillCurrent(slug, "mail drain")) return;
      const roster = renderPeerRoster({
        stateDir: deps.stateDir,
        slug,
        tasks,
        agents: agentOfTask(events, { stateDir: deps.stateDir, slug, tasks, live }),
        live,
        events,
      });
      const digest = renderLedgerDigest(events);
      // v0.6.1 (ADR 0057 §11 hygiene, spec story 8): the successor dates the
      // on-disk handover by the file's own metadata. The staleness law:
      // - a file WITHOUT metadata is stale-unknown — never fresh (spec test
      //   plan: "a handover file without the new metadata is treated as
      //   stale-unknown, not fresh");
      // - a dated file is stale when it was written before the outgoing
      //   Lead's last activity — anchored to `leadLostAt`, the last moment
      //   the plugin observed the lost Lead (a plugin-written file always
      //   precedes the Lead's loss, so a loss after the write means the Lead
      //   worked on past it);
      // - with no loss marker (the restarted unstarted-successor path), a
      //   dated file is the plugin's own latest write — trusted fresh;
      // - an extraction record that already carries `stale: true` (the
      //   last-known-good rotation prior) keeps its verdict either way.
      const extractionSnapshot = readExtraction(slug);
      const lostLeadAt = typeof extractionSnapshot?.leadLostAt === "string" ? extractionSnapshot.leadLostAt : undefined;
      const diskFile = readDiskHandoffFile(slug);
      const pluginBuilt = diskHandoffText.startsWith("# Plugin-built handover");
      const undated = diskFile !== undefined && diskFile.meta === undefined;
      const writtenMs = diskFile?.meta !== undefined ? Date.parse(diskFile.meta.writtenAt) : Number.NaN;
      const lostMs = lostLeadAt !== undefined ? Date.parse(lostLeadAt) : Number.NaN;
      const datedOld = Number.isFinite(writtenMs) && Number.isFinite(lostMs) && writtenMs < lostMs;
      const extractionStale = extractionSnapshot?.stale === true;
      pendingHandoff = renderSuccessorKickoff({
        slug,
        roster,
        digest,
        handoffText: diskHandoffText,
        activeDirective: computeActiveDirectiveForProject(slug),
        stale: !pluginBuilt && (undated || datedOld || extractionStale),
        ...(datedOld
          ? { staleSource: "dated" as const }
          : undated || lostLeadAt !== undefined
            ? { staleSource: "lost-lead" as const }
            : extractionStale
              ? { staleSource: "extraction" as const }
              : {}),
      });
    }
    // v0.0.93 (ADR 0031 Quiet-Point Succession): a Successor Lead's Turn-1
    // kickoff delivers immediately — never held on `projectPeerInFlight`, the
    // v0.0.92 hold. The handoff only completes at a quiet point now (the Peer's
    // verdict is in the queued batch or already acked), so waking the successor
    // here can no longer race a running Peer into a double spawn.
    if (state.queued.length === 0 && pendingHandoff === undefined) return;
    const reg = readProjectRegistration(deps.stateDir, slug);
    const product = supervisorProductOf(slug);
    const baseMailPrompt = state.queued.length === 0 ? "" : renderMailPrompt(state.queued);
    const needsLeadStoreReminder =
      state.queued.length > 0 &&
      isPiSeat(lead.provider, "lead", deps.stateDir, slug) &&
      resolveStoreReleaseCapability({
        projectRoot: reg?.root ?? lead.cwd ?? "",
        stateDir: deps.stateDir,
        projectSlug: slug,
      }).leadEnabled &&
      state.queued.some((item) => item.storeRelease === true || isStoreReleaseRunnerWakeupText(item.text));
    const mailPrompt = needsLeadStoreReminder
      ? `${baseMailPrompt}\n\n${LEAD_COMPACTION_SAFE_STORE_RELEASE_REMINDER}`
      : baseMailPrompt;
    const isFirstTurn = !hasSeatReceivedFirstTurn(lead);
    const topologyDeltaHeader =
      !isFirstTurn && product !== undefined && product.topologyRevision > (reg?.deliveredTopologyRevision ?? 0)
        ? [
            `[Product Topology Update rev=${product.topologyRevision}] product=${product.slug} primary=${product.primaryProject}`,
            ...product.members.map(
              (m) =>
                `- ${m.slug}${m.role ? ` (${m.role})` : ""}: dependsOn=[${m.dependsOn.join(", ")}] contractPaths=[${m.contractPaths.join(", ")}]`,
            ),
          ].join("\n")
        : undefined;
    const rawBody = pendingHandoff !== undefined ? (mailPrompt === "" ? pendingHandoff : `${pendingHandoff}\n\n${mailPrompt}`) : mailPrompt;
    const body = topologyDeltaHeader !== undefined ? (rawBody === "" ? topologyDeltaHeader : `${topologyDeltaHeader}\n\n${rawBody}`) : rawBody;
    const prompt = await prependKickoffPacketIfFirstTurn("lead", slug, lead, body, daemon);
    await daemon.agents.ref(lead.id).send(deliveryIndex(mailboxPath(slug),slug) + prompt);
    if (product !== undefined && product.topologyRevision !== reg?.deliveredTopologyRevision) {
      inFlightTopologyRevisionByAgentId.set(lead.id, product.topologyRevision);
    }
    if (isFirstTurn) {
      failedFirstTurnAgentIds.delete(lead.id);
      kickoffSentAgentIds.add(lead.id);
      inFlightKickoffAgentIds.add(lead.id);
    }
    if (pendingHandoff !== undefined) {
      inFlightHandoffByAgentId.set(lead.id, pendingHandoff);
      pendingHandoffByAgentId.delete(lead.id);
    }
    if (state.queued.length > 0) deliverMail(slug, { mailIds: state.queued.map((item) => item.mailId), toAgentId: lead.id });
    log(`lead-mailbox: delivered ${state.queued.length} item(s) to the lead of ${slug} (${lead.id})`);
  };

  const prependKickoffPacketIfFirstTurn = async (
    role: "supervisor" | "lead",
    slug: string,
    agent: { id: string; provider?: string | null; cwd?: string | null; lastUserMessageAt?: string | null },
    prompt: string,
    daemon: SurfaceDaemonApi,
  ): Promise<string> => {
    if (hasSeatReceivedFirstTurn(agent)) return prompt;
    const reg = readProjectRegistration(deps.stateDir, slug);
    const loadedLanes = loadLanes(deps.stateDir, slug);
    const lanes = loadedLanes.ok ? await normalizeLanesWithDaemon(daemon, loadedLanes.lanes) : undefined;
    const includeDynamicStoreReleaseContract = isPiSeat(agent.provider, role, deps.stateDir, slug);
    const product = supervisorProductOf(slug);
    const productTopology = product !== undefined ? buildKickoffProductTopology(deps.stateDir, product.slug) : undefined;
    const kickoff = buildSeatKickoffPacket({
      role,
      projectSlug: slug,
      projectRoot: reg?.root ?? agent.cwd ?? "",
      ledgerEvents: projectOwnAndTaskEventsOf(slug, reg?.root ?? agent.cwd ?? undefined),
      helperMcps: resolveProjectHelperMcpRoster({
        stateDir: deps.stateDir,
        ...(deps.home ? { userHome: resolveVaultUserHome(deps.home) } : {}),
        projectSlug: slug,
        projectRoot: reg?.root ?? agent.cwd ?? "",
        includeApprovalRequiredRepoMcps: true,
      }),
      ...(lanes !== undefined ? { lanes } : {}),
      // v0.1.0 (ADR 0048 §3): every newly created or rotated Supervisor/Lead
      // Turn-1 packet carries the Project notebook's slug-dependent path and
      // bounded content so the seat never guesses <projectStateDir>/notebook.md.
      stateDir: deps.stateDir,
      ...(deps.home !== undefined && deps.home.trim() !== "" ? { paseoHome: deps.home } : {}),
      // v0.0.97 (ADR 0047 §1.2): the seat's config.systemPrompt already carries
      // buildRoleKickoffPrompt(role) — the Turn-1 user message keeps only the
      // dynamic repository preflight facts, never a second copy of the linked
      // design specification, helper MCP roster, or wave laws.
      omitSystemPromptDuplicates: true,
      ...(includeDynamicStoreReleaseContract ? { includeDynamicStoreReleaseContract: true } : {}),
      ...(productTopology !== undefined ? { productTopology } : {}),
    });
    return `${kickoff}\n${prompt}`;
  };

  /**
   * The Supervisor drain (v0.0.23, ADR 0015 §3; v0.6.1, ADR 0057 §5): when
   * `supervisorQueued` has waiting items and `supervisorInFlight === null`,
   * re-resolves the Project's live Supervisor at THIS send (the recipient is
   * never carried over from an earlier queue), waits if `Supervisor` is
   * `running` or `initializing` (or requires attention), and otherwise formats
   * the batch (`renderSupervisorMailBatch`), sends it to `Supervisor`, and
   * appends `mail_delivered` (`to: "supervisor"`).
   *
   * v0.6.1 (ADR 0057 §5): no Supervisor is ever created here. With no live
   * Supervisor the mail simply stays queued — holding is the safe state — and
   * the panel's Needs you says "No Supervisor · N reports waiting". The next
   * Supervisor chat the Owner opens (or adopts) receives the held batch after
   * its Seat kickoff packet.
   */
  const drainSupervisorMailbox = async (slug: string): Promise<void> => {
    if (supervisorHandoff.active(slug)) return;
    const path = mailboxPath(slug);
    const state = readLeadMailbox(path);
    if (state.supervisorInFlight !== null || state.supervisorQueued.length === 0) return;
    const daemon = resolveDaemon();
    let supervisor: SurfaceAgentSnapshot | undefined;
    try {
      supervisor = await liveSupervisorAgent(daemon, slug);
    } catch (err) {
      log(`lead-mailbox: cannot read the daemon's supervisor for ${slug} — holding ${state.supervisorQueued.length} item(s) queued (${messageOf(err)})`);
      return;
    }
    if (supervisor === undefined) {
      log(`lead-mailbox: no live Supervisor for ${slug} — holding ${state.supervisorQueued.length} item(s) queued for the next Supervisor (never creating one)`);
      return;
    }
    if (!isSeatReadyForMail(supervisor)) return;
    const isFirstTurn = !hasSeatReceivedFirstTurn(supervisor);
    const reg = readProjectRegistration(deps.stateDir, slug);
    const baseBatch = renderSupervisorMailBatch(state.supervisorQueued);
    const capability = resolveStoreReleaseCapability({
      projectRoot: reg?.root ?? supervisor.cwd ?? "",
      stateDir: deps.stateDir,
      projectSlug: slug,
    });
    const hasLeadReport = state.supervisorQueued.some((item) => item.from === "lead");
    const hasHoleReport =
      capability.supervisorTier === "full" &&
      (state.supervisorQueued.some((item) => item.from === "lead" && isStoreReleaseHoleReportText(item.text)) ||
        (hasLeadReport &&
          (summarizeActiveStoreRelease(projectOwnAndTaskEventsOf(slug, reg?.root ?? supervisor.cwd ?? undefined))?.includes("status=paused") ??
            false)));
    const hasStoreReleaseSignal =
      capability.supervisorTier === "full" &&
      !hasHoleReport &&
      state.supervisorQueued.some(
        (item) =>
          item.storeRelease === true ||
          isStoreReleaseRunnerWakeupText(item.text) ||
          (item.from === "system" && typeof item.requestId === "string" && item.requestId.startsWith("setup-proposal:")),
      );
    const batch = hasHoleReport
      ? `${baseBatch}\n\n${SUPERVISOR_COMPACTION_SAFE_HOLE_REMINDER}`
      : hasStoreReleaseSignal
        ? `${baseBatch}\n\n${SUPERVISOR_COMPACTION_SAFE_STORE_RELEASE_REMINDER}`
        : baseBatch;
    const prompt = await prependKickoffPacketIfFirstTurn("supervisor", slug, supervisor, batch, daemon);
    await daemon.agents.ref(supervisor.id).send(deliveryIndex(mailboxPath(slug),slug,true) + prompt);
    if (isFirstTurn) {
      failedFirstTurnAgentIds.delete(supervisor.id);
      kickoffSentAgentIds.add(supervisor.id);
      inFlightKickoffAgentIds.add(supervisor.id);
    }
    deliverMail(slug, {
      to: "supervisor",
      mailIds: state.supervisorQueued.map((item) => item.mailId),
      toAgentId: supervisor.id,
    });
    log(`lead-mailbox: delivered ${state.supervisorQueued.length} item(s) to the supervisor of ${slug} (${supervisor.id})`);
  };

  const drainProductSupervisorMailbox = async (productSlug: string): Promise<void> => {
    const product = readProductRegistration(deps.stateDir, productSlug);
    if (product === undefined) return;
    if (supervisorHandoff.active(product.slug)) return;
    const path = productMailboxPath(deps.stateDir, product.slug);
    const state = readLeadMailbox(path);
    if (state.supervisorInFlight !== null || state.supervisorQueued.length === 0) return;
    const daemon = resolveDaemon();
    let supervisor: SurfaceAgentSnapshot | undefined;
    try {
      supervisor = await liveProductSupervisorAgent(daemon, product);
    } catch (err) {
      log(`lead-mailbox: cannot read the daemon's supervisor for Product ${product.slug} — holding ${state.supervisorQueued.length} item(s) queued (${messageOf(err)})`);
      return;
    }
    if (supervisor === undefined) {
      log(`lead-mailbox: no live Supervisor for Product ${product.slug} — holding ${state.supervisorQueued.length} item(s) queued for the next Supervisor (never creating one)`);
      return;
    }
    if (!isSeatReadyForMail(supervisor)) return;
    const isFirstTurn = !hasSeatReceivedFirstTurn(supervisor);
    const primaryReg = readProjectRegistration(deps.stateDir, product.primaryProject);
    const baseBatch = renderSupervisorMailBatch(state.supervisorQueued);
    const capability = resolveEffectiveSupervisorStoreReleaseCapability(
      deps.stateDir,
      product.primaryProject,
      primaryReg?.root ?? supervisor.cwd ?? "",
    );
    const hasLeadReport = state.supervisorQueued.some((item) => item.from === "lead");
    const productEvents = product.members.flatMap((m) => {
      const mReg = readProjectRegistration(deps.stateDir, m.slug);
      return projectOwnAndTaskEventsOf(m.slug, mReg?.root);
    });
    const hasHoleReport =
      capability.supervisorTier === "full" &&
      (state.supervisorQueued.some((item) => item.from === "lead" && isStoreReleaseHoleReportText(item.text)) ||
        (hasLeadReport && (summarizeActiveStoreRelease(productEvents)?.includes("status=paused") ?? false)));
    const hasStoreReleaseSignal =
      capability.supervisorTier === "full" &&
      !hasHoleReport &&
      state.supervisorQueued.some(
        (item) =>
          item.storeRelease === true ||
          isStoreReleaseRunnerWakeupText(item.text) ||
          (item.from === "system" && typeof item.requestId === "string" && item.requestId.startsWith("setup-proposal:")),
      );
    const batch = hasHoleReport
      ? `${baseBatch}\n\n${SUPERVISOR_COMPACTION_SAFE_HOLE_REMINDER}`
      : hasStoreReleaseSignal
        ? `${baseBatch}\n\n${SUPERVISOR_COMPACTION_SAFE_STORE_RELEASE_REMINDER}`
        : baseBatch;
    const prompt = await prependKickoffPacketIfFirstTurn("supervisor", product.primaryProject, supervisor, batch, daemon);
    await daemon.agents.ref(supervisor.id).send(supervisorIndex(deps.stateDir,product.primaryProject,product) + prompt);
    if (isFirstTurn) {
      failedFirstTurnAgentIds.delete(supervisor.id);
      kickoffSentAgentIds.add(supervisor.id);
      inFlightKickoffAgentIds.add(supervisor.id);
    }
    appendMailDelivered(path, {
      to: "supervisor",
      mailIds: state.supervisorQueued.map((item) => item.mailId),
      toAgentId: supervisor.id,
    });
    emitStateChange(product.primaryProject, "mail_delivered");
    log(`lead-mailbox: delivered ${state.supervisorQueued.length} item(s) to the supervisor of Product ${product.slug} (${supervisor.id})`);
  };

  /**
   * The mid-turn rotation observation (ADR 0013 §5): while the Project's Lead
   * is `running`, a context reading at or over `LEAD_ROTATE_TOKENS` persists
   * `rotation_pending` — the deferred boundary. The running turn is NEVER
   * interrupted; the state machine waits for `agent.turn_ended`. A sensor
   * miss (no live Lead, no readable usage, an unreadable daemon) observes
   * nothing — holding `normal` is safe, guessing is the bug.
   */
  const observeRotation = async (slug: string): Promise<void> => {
    if (readRotationState(slug) !== "normal") return; // already pending or locked — nothing to observe
    const registration = readProjectRegistration(deps.stateDir, slug);
    if (registration === undefined) return; // no root binding — nothing to persist against
    const daemon = resolveDaemon();
    const lead = await liveLeadAgent(daemon, slug);
    if (!stillCurrent(slug, "rotation observation")) return;
    if (lead === undefined || lead.status !== "running") return;
    const tokens = readLeadContextTokens(lead, deps.usagePaths);
    const mark = handoffMarkTokens("lead", tokens.maxTokens);
    if (tokens.usedTokens === null || tokens.usedTokens < mark) return;
    writeRotationState(slug, registration.root, { rotationState: "rotation_pending" });
    updateProgress(slug, { state: "scheduled" });
    log(`lead-mailbox: ${slug}'s lead crossed ${mark} tokens (${tokens.usedTokens}, ${tokens.source}) — rotation pending, the turn runs on`);
  };

  /**
   * v0.0.93 / v0.0.99 (ADR 0031 Quiet-Point Succession): transition a held
   * `rotation_pending` into `beginHandoff` the moment no Task Peer remains in
   * flight (`projectPeerInFlight(slug) === false`) and the outgoing Lead seat
   * is ready for mail (or absent/errored). Shared by `pumpProjectLead` (the
   * `notifyPeer`, `dispatchLead`, and `pumpAll` doors) and `observePeers` (the
   * non-Lead/non-Supervisor `agent.turn_ended` and `sweepPeers` doors).
   */
  const tryBeginPendingHandoff = async (slug: string): Promise<boolean> => {
    if (readRotationState(slug) !== "rotation_pending") return false;
    const holding = await projectPeerInFlight(slug);
    if (!stillCurrent(slug, "pending handoff")) return false;
    if (holding) {
      const events = projectStreamOf(slug); const live = await liveAgentsById();
      if (!stillCurrent(slug, "pending handoff")) return false;
      updateProgress(slug, { state: "scheduled", waitingPeers: countWaitingPeers(slug, events, live) });
      return false;
    }
    const reg = readProjectRegistration(deps.stateDir, slug);
    if (reg?.root === undefined) return false;
    const lead = await liveLeadAgent(resolveDaemon(), slug).catch(() => undefined);
    if (!stillCurrent(slug, "pending handoff")) return false;
    if (lead !== undefined && lead.status !== "error" && !isSeatReadyForMail(lead)) return false;
    try {
      await beginHandoff(slug, reg.root);
      return true;
    } catch (err) {
      log(`lead-mailbox: pending rotation of ${slug} could not begin its handoff — the state stands (${messageOf(err)})`);
      return false;
    }
  };

  /** Runs the lane — the one door delivery and rotation observation go through. */
  const pumpProjectLead = async (slug: string): Promise<void> => {
    await projectLane(slug, async () => {
      const project = readProjectRegistration(deps.stateDir, slug);
      if (project) {
        try { await peerHandoff.observeProject(slug, project.root); }
        catch (error) { log(`Peer handoff observation deferred: ${messageOf(error)}`); }
      }
      try {
        await observeRotation(slug);
      } catch (err) {
        log(`lead-mailbox: rotation observation of ${slug} failed — the state stands (${messageOf(err)})`);
      }
      if (await tryBeginPendingHandoff(slug)) return;
      if (readRotationState(slug) === "handing_over") {
        const reg = readProjectRegistration(deps.stateDir, slug);
        if (reg?.root !== undefined) {
          try {
            await resolveHandingOverEpisode(slug, reg.root);
          } catch (err) {
            log(`lead-mailbox: handoff fuse of ${slug} failed — the state stands (${messageOf(err)})`);
          }
        }
      }
      try {
        await drainLeadMailbox(slug);
      } catch (err) {
        // A pump failure is a delivery failure, never a mail failure — the
        // batch stays queued and the next pump retries it.
        log(`lead-mailbox: pump of ${slug} failed — the mail stays queued (${messageOf(err)})`);
      }
    });
  };

  /** Runs the lane for a Product's Supervisor mailbox (`to: "supervisor"`). */
  const pumpProductSupervisor = async (productSlug: string): Promise<void> => {
    await productLane(productSlug, async () => {
      try {
        await supervisorHandoff.pump(productSlug);
        await drainProductSupervisorMailbox(productSlug);
      } catch (err) {
        log(`lead-mailbox: supervisor pump of Product ${productSlug} failed — the mail stays queued (${messageOf(err)})`);
      }
    });
  };

  /** Runs the lane for the Project's Supervisor mailbox (`to: "supervisor"`). */
  const pumpProjectSupervisor = async (slug: string): Promise<void> => {
    const product = supervisorProductOf(slug);
    if (product !== undefined) {
      await pumpProductSupervisor(product.slug);
      return;
    }
    await projectLane(slug, async () => {
      try {
        await supervisorHandoff.pump(slug);
        await drainSupervisorMailbox(slug);
      } catch (err) {
        log(`lead-mailbox: supervisor pump of ${slug} failed — the mail stays queued (${messageOf(err)})`);
      }
    });
  };

  const clearRetriedFailedBatch = (slug: string, seat: MailRecipient, mailIds: readonly string[]): void => {
    for (const id of mailIds) retriedFailedMailIds.delete(`${slug}:${seat}:${id}`);
  };

  const claimFailedBatchRetry = (
    slug: string,
    seat: MailRecipient,
    mailIds: readonly string[],
    outcomeKind: string,
  ): boolean => {
    log(`lead-mailbox: ${slug}'s ${seat} turn ${outcomeKind} — ${mailIds.length} item(s) requeued`);
    const shouldRetry = mailIds.some((id) => !retriedFailedMailIds.has(`${slug}:${seat}:${id}`));
    if (!shouldRetry) {
      warn(
        `lead-mailbox: ${slug}'s ${seat} turn ${outcomeKind} after retry — holding ${mailIds.length} item(s) queued without re-pumping`,
      );
      return false;
    }
    for (const id of mailIds) retriedFailedMailIds.add(`${slug}:${seat}:${id}`);
    return true;
  };

  /**
   * The turn-boundary state machine (ticket 07, ADR 0013 §5; v0.0.23, ADR 0015
   * §3) — serialized on the Project's lane like every other mailbox act.
   * Handles both registered `Lead` and registered `Supervisor` turn-end events.
   * Never rejects: a failed step logs and holds (holding is the safe state,
   * losing is the bug).
   */
  const observePeers = async (project: { slug: string; root: string }, input?: LeadTurnEndedInput): Promise<void> => {
    await projectLane(project.slug, async () => {
      try {
        if (input !== undefined) {
          const turnRes = await peerWatchdog.onPeerTurnEnded(project, input);
          if (turnRes.leadMailQueued) {
            await drainLeadMailbox(project.slug);
          }
        } else {
          const sweepRes = await peerWatchdog.sweepProject(project);
          if (sweepRes.leadMailQueued) {
            await drainLeadMailbox(project.slug);
          }
        }
        const observed = await peerHandoff.observeProject(project.slug, project.root, input);
        if (
          input !== undefined &&
          !observed.notifiedAgentIds.has(input.agentId) &&
          (await answerUnclaimedPeerTurn(project.slug, project.root, input))
        ) {
          await drainLeadMailbox(project.slug);
        }
        if (await tryBeginPendingHandoff(project.slug)) {
          if (peerBlockersQueued.delete(project.slug)) {
            if (supervisorProductOf(project.slug) === undefined) {
              await drainSupervisorMailbox(project.slug);
            }
          }
          return;
        }
        if (peerBlockersQueued.delete(project.slug)) {
          // A context-ceiling blocker lives on the Lead slice alone (ADR 0053
          // Decision 2) — there is no Supervisor batch to drain anymore.
          await drainLeadMailbox(project.slug);
        }
      } catch (error) { log(`Peer handoff observation deferred: ${messageOf(error)}`); }
    });
  };
  const sweepPeers = async (): Promise<void> => {
    await Promise.allSettled(listProjectRegistrations(deps.stateDir).map((project) => observePeers(project)));
  };
  const onLeadTurnEnded = async (input: LeadTurnEndedInput): Promise<void> => {
    const products = listProductRegistrations(deps.stateDir);
    const projects = listProjectRegistrations(deps.stateDir);
    // Check registered Product Supervisors first.
    let ownedProductSupervisor: ProductRegistration | undefined;
    for (const product of products) {
      if (product.supervisor === input.agentId) {
        ownedProductSupervisor = product;
        break;
      }
      try {
        const state = readLeadMailbox(productMailboxPath(deps.stateDir, product.slug));
        if (state.supervisorInFlight?.toAgentId === input.agentId) {
          ownedProductSupervisor = product;
          break;
        }
      } catch {
        // ignore unreadable product mailbox during lookup
      }
    }
    // Which Project's Lead or Supervisor ended a turn: the registry's durable binding names it.
    let ownedLead: { slug: string; root: string } | undefined;
    let ownedSupervisor: { slug: string; root: string } | undefined;
    for (const registration of projects) {
      if (registration.lead === input.agentId) {
        ownedLead = { slug: registration.slug, root: registration.root };
      } else {
        try {
          const state = readLeadMailbox(mailboxPath(registration.slug));
          if (state.inFlight?.toAgentId === input.agentId) {
            ownedLead = { slug: registration.slug, root: registration.root };
          }
        } catch {
          // ignore unreadable mailbox during lookup
        }
      }
      if (ownedProductSupervisor === undefined) {
        if (registration.supervisor === input.agentId) {
          ownedSupervisor = { slug: registration.slug, root: registration.root };
        } else {
          try {
            const state = readLeadMailbox(mailboxPath(registration.slug));
            if (state.supervisorInFlight?.toAgentId === input.agentId) {
              ownedSupervisor = { slug: registration.slug, root: registration.root };
            }
          } catch {
            // ignore unreadable mailbox during lookup
          }
        }
      }
    }
    if (ownedProductSupervisor === undefined && ownedSupervisor === undefined && ownedLead === undefined) {
      await Promise.allSettled(projects.map((project) => observePeers(project, input)));
    }
    if (ownedProductSupervisor !== undefined) {
      const product = ownedProductSupervisor;
      await productLane(product.slug, async () => {
        try {
          if (await supervisorHandoff.turnEnded(product.slug, input.agentId, lastAssistantText(input.timeline, "supervisor"), input.outcome.kind, input.turnId ?? null)) return;
          const path = productMailboxPath(deps.stateDir, product.slug);
          const state = readLeadMailbox(path);
          let retryingFailedSupervisorBatch = false;
          if (input.outcome.kind === "completed") {
            inFlightKickoffAgentIds.delete(input.agentId);
            failedFirstTurnAgentIds.delete(input.agentId);
          } else if (inFlightKickoffAgentIds.delete(input.agentId)) {
            kickoffSentAgentIds.delete(input.agentId);
            failedFirstTurnAgentIds.add(input.agentId);
          }
          if (state.supervisorInFlight !== null && state.supervisorInFlight.toAgentId === input.agentId) {
            const mailIds = state.supervisorInFlight.items.map((item) => item.mailId);
            if (input.outcome.kind === "completed") {
              appendMailAcked(path, {
                to: "supervisor",
                deliveryId: state.supervisorInFlight.deliveryId,
                mailIds,
                byAgentId: input.agentId,
              });
              emitStateChange(product.primaryProject, "mail_acked");
              clearRetriedFailedBatch(product.slug, "supervisor", mailIds);
            } else {
              appendMailRequeued(path, {
                to: "supervisor",
                deliveryId: state.supervisorInFlight.deliveryId,
                mailIds,
                reason: input.outcome.kind,
              });
              emitStateChange(product.primaryProject, "mail_requeued");
              if (input.suppressFailedBatchRetry === true || !claimFailedBatchRetry(product.slug, "supervisor", mailIds, input.outcome.kind)) {
                return;
              }
              retryingFailedSupervisorBatch = true;
            }
          }
          if (input.outcome.kind !== "completed" && !retryingFailedSupervisorBatch) {
            return;
          }
          await drainProductSupervisorMailbox(product.slug);
        } catch (err) {
          log(`lead-mailbox: turn boundary of Product ${product.slug}'s supervisor failed — the state stands, mail is held (${messageOf(err)})`);
        }
      });
    }
    if (ownedSupervisor !== undefined) {
      const { slug } = ownedSupervisor;
      await projectLane(slug, async () => {
        try {
          if (await supervisorHandoff.turnEnded(slug, input.agentId, lastAssistantText(input.timeline, "supervisor"), input.outcome.kind, input.turnId ?? null)) return;
          const path = mailboxPath(slug);
          const state = readLeadMailbox(path);
          let retryingFailedSupervisorBatch = false;
          if (input.outcome.kind === "completed") {
            inFlightKickoffAgentIds.delete(input.agentId);
            failedFirstTurnAgentIds.delete(input.agentId);
          } else if (inFlightKickoffAgentIds.delete(input.agentId)) {
            kickoffSentAgentIds.delete(input.agentId);
            failedFirstTurnAgentIds.add(input.agentId);
          }
          if (state.supervisorInFlight !== null && state.supervisorInFlight.toAgentId === input.agentId) {
            const mailIds = state.supervisorInFlight.items.map((item) => item.mailId);
            if (input.outcome.kind === "completed") {
              ackMail(slug, {
                to: "supervisor",
                deliveryId: state.supervisorInFlight.deliveryId,
                mailIds,
                byAgentId: input.agentId,
              });
              clearRetriedFailedBatch(slug, "supervisor", mailIds);
            } else {
              requeueMail(slug, {
                to: "supervisor",
                deliveryId: state.supervisorInFlight.deliveryId,
                mailIds,
                reason: input.outcome.kind,
              });
              if (input.suppressFailedBatchRetry === true || !claimFailedBatchRetry(slug, "supervisor", mailIds, input.outcome.kind)) {
                return;
              }
              retryingFailedSupervisorBatch = true;
            }
          }
          if (input.outcome.kind !== "completed" && !retryingFailedSupervisorBatch) {
            return;
          }
          // v0.6.1 (ADR 0057 §5): a failed Supervisor turn requeues and retries
          // the batch against the re-resolved live Supervisor — it never
          // creates a replacement seat; with none live the mail holds queued.
          await drainSupervisorMailbox(slug);
        } catch (err) {
          log(`lead-mailbox: turn boundary of ${slug}'s supervisor failed — the state stands, mail is held (${messageOf(err)})`);
        }
      });
    }
    if (ownedLead === undefined) return; // not a registered Lead's turn — none of this machine's business
    const { slug, root } = ownedLead;
    await projectLane(slug, async () => {
      try {
        await settleTurnAndRotate(slug, root, input);
      } catch (err) {
        log(`lead-mailbox: turn boundary of ${slug}'s lead failed — the state stands, mail is held (${messageOf(err)})`);
      }
    });
  };

  /** The machine's own body — runs inside the lane. */
  const settleTurnAndRotate = async (slug: string, root: string, input: LeadTurnEndedInput): Promise<void> => {
    const path = mailboxPath(slug);
    const pendingTopologyRevision = inFlightTopologyRevisionByAgentId.get(input.agentId);
    inFlightTopologyRevisionByAgentId.delete(input.agentId);
    // (1) Settle the in-flight batch first: `mail_acked` on completed,
    // `mail_requeued` (reason = the outcome kind) otherwise — zero mail lost.
    const state = readLeadMailbox(path);
    let retryingFailedLeadBatch = false;
    if (state.inFlight !== null && state.inFlight.toAgentId === input.agentId) {
      const mailIds = state.inFlight.items.map((item) => item.mailId);
      if (input.outcome.kind === "completed") {
        ackMail(slug, { deliveryId: state.inFlight.deliveryId, mailIds, byAgentId: input.agentId });
        clearRetriedFailedBatch(slug, "lead", mailIds);
      } else {
        requeueMail(slug, { deliveryId: state.inFlight.deliveryId, mailIds, reason: input.outcome.kind });
        if (input.suppressFailedBatchRetry === true || !claimFailedBatchRetry(slug, "lead", mailIds, input.outcome.kind)) {
          const failedHandoff = inFlightHandoffByAgentId.get(input.agentId);
          if (failedHandoff !== undefined) {
            inFlightHandoffByAgentId.delete(input.agentId);
            pendingHandoffByAgentId.set(input.agentId, failedHandoff);
          }
          if (inFlightKickoffAgentIds.delete(input.agentId)) {
            kickoffSentAgentIds.delete(input.agentId);
            failedFirstTurnAgentIds.add(input.agentId);
          }
          return;
        }
        retryingFailedLeadBatch = true;
      }
    }
    if (input.outcome.kind === "completed" && pendingTopologyRevision !== undefined) {
      const latestReg = readProjectRegistration(deps.stateDir, slug);
      const delivered = latestReg?.deliveredTopologyRevision ?? 0;
      if (pendingTopologyRevision > delivered) {
        writeRegistration(slug, {
          root: latestReg?.root ?? root,
          deliveredTopologyRevision: pendingTopologyRevision,
        });
      }
    }
    lastLeadTurnAt.set(input.agentId, new Date().toISOString());
    const rotation = readRotationState(slug);
    if (rotation === "handing_over") {
      // (2) The outgoing Lead just finished its Handoff Extraction turn. Only
      // a `completed` turn completes the handoff (v0.2.2, ADR 0050 Decision 2):
      // a `failed`/`canceled` extraction (user stop, provider drop) keeps the
      // lock, keeps every mail item queued, and clears the outstanding-send
      // marker so the next pump re-sends the fixed extraction prompt to the
      // seat-ready Lead within the episode's send cap.
      if (input.outcome.kind === "failed" && progressOf(slug)?.reason !== "context-mark" && progressOf(slug) !== null) {
        await completeHandoff(slug, root, { ...input, fuseReason: "extraction-send-failed" }); return;
      }
      if (input.outcome.kind !== "completed") {
        extractionOutstandingBySlug.delete(slug);
        log(`lead-mailbox: ${slug}'s handoff extraction turn ${input.outcome.kind} — handing_over holds and the extraction prompt re-sends on the next pump`);
        return;
      }
      await completeHandoff(slug, root, input);
      return;
    }
    if (input.outcome.kind === "completed") {
      inFlightHandoffByAgentId.delete(input.agentId);
      inFlightKickoffAgentIds.delete(input.agentId);
      failedFirstTurnAgentIds.delete(input.agentId);
      if (readProjectRegistration(deps.stateDir, slug)?.lead === input.agentId) {
        const existingGuard = readLeadAutoReviveGuard(deps.stateDir, slug);
        writeLeadAutoReviveGuard(deps.stateDir, slug, {
          version: 1,
          countSinceCompletedTurn: 0,
          lastAutoRevivedAt: existingGuard?.lastAutoRevivedAt ?? null,
          lastRevivedAgentId: existingGuard?.lastRevivedAgentId ?? null,
          lastCompletedTurnAt: new Date().toISOString(),
        });
      }
    } else {
      const failedHandoff = inFlightHandoffByAgentId.get(input.agentId);
      if (failedHandoff !== undefined) {
        inFlightHandoffByAgentId.delete(input.agentId);
        pendingHandoffByAgentId.set(input.agentId, failedHandoff);
      }
      if (inFlightKickoffAgentIds.delete(input.agentId)) {
        kickoffSentAgentIds.delete(input.agentId);
        failedFirstTurnAgentIds.add(input.agentId);
      }
    }
    // The boundary sensor reading — best effort; the pending state alone also arms.
    let usedTokens: number | null = null;
    let mark = handoffMarkTokens("lead");
    try {
      const lead = await liveLeadAgent(resolveDaemon(), slug);
      if (lead !== undefined) {
        const reading = readLeadContextTokens(lead, deps.usagePaths);
        usedTokens = reading.usedTokens;
        mark = handoffMarkTokens("lead", reading.maxTokens);
      }
    } catch {
      // a sensor miss never blocks the machine
    }
    if (!stillCurrent(slug, "turn settle")) return;
    if ((usedTokens !== null && usedTokens >= mark) || rotation === "rotation_pending") {
      // (3) Over threshold at the boundary (v0.0.93, ADR 0031 Quiet-Point
      // Succession): durably mark `rotation_pending` first, then begin the
      // handoff only at a quiet point. While any unaccepted Task's Peer is
      // running (`projectPeerInFlight`), the outgoing Lead stays the live,
      // visible seat and every incoming mail item stays `mail_queued` — the
      // Peer's own terminal `notifyPeer` pump starts the handoff the moment
      // the wave settles.
      writeRotationState(slug, root, { rotationState: "rotation_pending" });
      updateProgress(slug, { state: "scheduled" });
      const peersHolding = await projectPeerInFlight(slug);
      if (!stillCurrent(slug, "turn settle")) return;
      if (peersHolding) {
        log(`lead-mailbox: ${slug}'s lead rotation held in rotation_pending — a Task Peer is still running, the outgoing Lead stays live`);
        return;
      }
      await beginHandoff(slug, root);
      return;
    }
    if (input.outcome.kind !== "completed" && !retryingFailedLeadBatch) {
      return;
    }
    // (4) Normal and under threshold: self-heal on 1-shot retry, then drain.
    if (retryingFailedLeadBatch && root) {
      const carriedHandoff = pendingHandoffByAgentId.get(input.agentId);
      const ensured = await deps.ensureLead({ projectRoot: root });
      if (!stillCurrent(slug, "failed-batch retry")) {
        if (ensured.ok) await abandonSupersededLead(slug, root);
        return;
      }
      if (ensured.ok && carriedHandoff !== undefined && ensured.agentId !== input.agentId) {
        pendingHandoffByAgentId.delete(input.agentId);
        pendingHandoffByAgentId.set(ensured.agentId, carriedHandoff);
      }
    }
    await drainLeadMailbox(slug);
  };

  /** Arm 3 — lock the mailbox (holding all mail), then steer the one bounded Handoff Extraction prompt (with Fuse 1 immediate bypass). */
  const beginHandoff = async (slug: string, root: string): Promise<void> => {
    if (!stillCurrent(slug, "handoff start")) return;
    updateProgress(slug, { state: "handing-over", waitingPeers: undefined });
    const handoffRequestedAt = new Date().toISOString();
    // Persist the snapshot before the outgoing seat can overwrite its previous handoff.
    const prior = readDiskHandoffText(slug);
    atomicJson(extractionPath(slug), { requestedAt: handoffRequestedAt, prior: prior?.startsWith("# Plugin-built handover") || validHandoffText(prior, { role: "lead" }) ? prior : undefined, stale: false, sends: 1 });
    handingOverBySlug.add(slug);
    writeRotationState(slug, root, { rotationState: "handing_over", handoffRequestedAt });
    let lead: SurfaceAgentSnapshot | undefined;
    try {
      lead = await liveLeadAgent(resolveDaemon(), slug);
    } catch {
      lead = undefined;
    }
    if (!stillCurrent(slug, "handoff start")) return;
    if (lead === undefined || lead.status === "error") {
      log(
        `lead-mailbox: ${slug} handoff extraction bypassed (${lead === undefined ? "no live lead" : "lead in error state"}) — completing handoff immediately`,
      );
      await completeHandoff(slug, root, {
        agentId: lead?.id ?? "",
        outcome: { kind: "failed" },
        timeline: [],
        fuseReason: "extraction-send-failed",
        handoffRequestedAt,
      });
      return;
    }
    try {
      await resolveDaemon().agents.ref(lead.id).send(renderHandoffExtractionPrompt(slug, progressOf(slug)?.reason));
    } catch (err) {
      log(`lead-mailbox: ${slug} handoff extraction send failed (${messageOf(err)}) — completing handoff immediately`);
      await completeHandoff(slug, root, {
        agentId: lead.id,
        outcome: { kind: "failed" },
        timeline: [],
        fuseReason: "extraction-send-failed",
        handoffRequestedAt,
      });
      return;
    }
    if (!stillCurrent(slug, "handoff start")) return;
    log(`lead-mailbox: ${slug} locked for handoff — extraction prompt sent to ${lead.id}`);
    extractionOutstandingBySlug.add(slug);
    armHandoffTimer(slug, root);
  };

  /**
   * Arm 2 — the outgoing Lead finished its extraction turn (or a Dual-Fuse
   * safeguard tripped): read (or write, from the turn's assistant text)
   * `lead-handoff.md`, build the machine-verified roster + digest, archive the
   * outgoing Lead, spawn the successor with the three-layer kickoff, reset
   * `normal`, and drain every held mail into it. Any failure holds the lock —
   * mail waits, never drops. A completion that did not come from a `completed`
   * extraction turn (v0.2.2, ADR 0050 Decision 4) additionally appends one
   * `needs_human` mail to the Supervisor slice after the rotation finished —
   * loud about the degradation, yet blocking nothing.
   */
  const completeHandoff = async (
    slug: string,
    root: string,
    input: LeadTurnEndedInput & { fuseReason?: "extraction-send-failed" | "extraction-timeout" | "extraction-send-cap"; handoffRequestedAt?: string },
  ): Promise<void> => {
    if (!stillCurrent(slug, "handoff completion")) return;
    clearHandoffTimer(slug);
    extractionOutstandingBySlug.delete(slug);
    const statePath = projectStateDir(deps.stateDir, slug);
    const handoffPath = join(statePath, "lead-handoff.md");
    const requestedAt = input.handoffRequestedAt ?? readProjectRegistration(deps.stateDir, slug)?.handoffRequestedAt;
    const requestedMs = requestedAt !== undefined ? Date.parse(requestedAt) : Number.NaN;
    const snapshot = readExtraction(slug);
    let handoffText: string | null = null;
    if (input.outcome.kind === "completed" && input.fuseReason === undefined) {
      handoffText = lastAssistantText(input.timeline, "lead");
      if (handoffText === null && input.agentId !== "") {
        try {
          const entries = await refetchTurnTimeline(resolveDaemon().agents.ref(input.agentId).timeline, input.turnId ?? null);
          const timeline = entries.flatMap(entry => {
            const item = entry.item ?? entry as { type?: string; text?: string };
            return typeof item.type === "string" ? [{ type: item.type, text: item.text }] : [];
          });
          handoffText = lastAssistantText(timeline, "lead");
        } catch { /* Native timelines are best effort. */ }
        if (!stillCurrent(slug, "handoff completion")) return;
      }
    }
    if (!validHandoffText(handoffText, { role: "lead" }) && input.fuseReason !== "extraction-send-failed") {
      try {
        const stat = statSync(handoffPath);
        // v0.6.1: the disk fallback reads the BODY — the file's metadata
        // header is storage, never handover prose.
        const disk = parseHandoffFile(readFileSync(handoffPath, "utf8")).body;
        if ((!Number.isFinite(requestedMs) || stat.mtimeMs + 1 >= requestedMs) &&
            !(snapshot !== undefined && snapshot.requestedAt === requestedAt && disk === snapshot.prior)) handoffText = disk;
      } catch { /* A fresh file remains a secondary fallback. */ }
    }
    let prior = snapshot !== undefined && snapshot.requestedAt === requestedAt && validHandoffText(snapshot.prior, { role: "lead" }) ? snapshot.prior : undefined;
    if (prior === undefined) {
      try {
        if (Number.isFinite(requestedMs) && statSync(handoffPath).mtimeMs < requestedMs) {
          const disk = readDiskHandoffText(slug);
          if (validHandoffText(disk, { role: "lead" })) prior = disk;
        }
      } catch { /* No earlier disk handoff. */ }
    }
    const substitute = !validHandoffText(handoffText, { role: "lead" });
    const stale = false;
    const activeDirective = computeActiveDirectiveForProject(slug);
    if (substitute) {
      updateProgress(slug, { state: "substitute", handover: "substitute" });
      let timeline = extractCleanTimelineText(input.timeline ?? [], { maxEntries: DEFAULT_TIMELINE_ENTRIES });
      if (!timeline && input.agentId) try {
        const entries = await refetchTurnTimeline(resolveDaemon().agents.ref(input.agentId).timeline, input.turnId ?? null);
        timeline = extractCleanTimelineText(entries, { maxEntries: DEFAULT_TIMELINE_ENTRIES });
      } catch { /* timeline is best effort */ }
      if (!stillCurrent(slug, "handoff completion")) return;
      const events = projectOwnAndTaskEventsOf(slug, root);
      const digestEvents = events.filter(evt => !(evt.event === "git_blocked" && (!("task" in evt) || typeof evt.task !== "string")));
      const priorHandover = readPriorHandoverForLead(slug, root, prior);
      handoffText = buildSubstituteHandover({
        digest: renderLedgerDigest(digestEvents),
        notebook: readNotebook(projectNotebookPath(deps.stateDir, slug)),
        git: readHandoverGit(root),
        tasks: renderOpenTaskEvidence(foldTasks(events)),
        timeline,
        ...(activeDirective !== undefined ? { activeDirective } : {}),
        ...(priorHandover !== undefined ? { priorHandover } : {}),
        maxBytes: LEAD_HANDOFF_MAX_BYTES,
        omitKickoffDuplicates: true,
      });
    } else handoffText = capHandoffText(normalizeHandoffPaths(handoffText!, [root]), LEAD_HANDOFF_MAX_BYTES);
    updateProgress(slug, { handover: substitute ? "substitute" : "extracted" });
    atomicJson(extractionPath(slug), { requestedAt, prior, stale, ...(snapshot?.sends === undefined ? {} : { sends: snapshot.sends }) });
    try {
      mkdirSync(statePath, { recursive: true });
      // v0.6.1 (ADR 0057 §11 hygiene, spec story 8): the handover file records
      // the outgoing Lead id and the written-at timestamp in a metadata header,
      // so a later successor kickoff can date it against the Lead's last
      // activity. The header is storage — every reader parses it back out and
      // only the body ever reaches a seat.
      const outgoingLeadId = readProjectRegistration(deps.stateDir, slug)?.lead ?? input.agentId;
      writeFileSync(handoffPath, renderHandoffFile(handoffText, { leadId: outgoingLeadId, writtenAt: new Date().toISOString() }));
    } catch { /* Best-effort persistence of resolved handoff text. */ }
    const events = projectEventsOf(slug, root);
    const tasks = foldTasks(events);
    const live = await liveAgentsById();
    if (!stillCurrent(slug, "handoff completion")) return;
    const roster = renderPeerRoster({
      stateDir: deps.stateDir,
      slug,
      tasks,
      agents: agentOfTask(events, { stateDir: deps.stateDir, slug, tasks, live }),
      live,
      events,
    });
    const digest = renderLedgerDigest(events);
    const handoffBundle = renderSuccessorKickoff({
      slug,
      roster,
      digest,
      handoffText,
      ...(substitute && activeDirective !== undefined ? { activeDirective } : {}),
      stale,
      reason: progressOf(slug)?.reason,
    });
    atomicJson(extractionPath(slug), { ...readExtraction(slug), kickoff: handoffBundle });
    // The outgoing Lead's final cumulative usage is flushed BEFORE the seat
    // archives (ADR 0043 §3) — the rotated session's tokens land in the
    // Project's rollup, never lost to the archive boundary.
    if (deps.usage !== undefined) {
      const outgoingId = readProjectRegistration(deps.stateDir, slug)?.lead ?? input.agentId;
      const outgoingLead = live.get(outgoingId) ?? (await liveLeadAgent(resolveDaemon(), slug).catch(() => undefined));
      if (outgoingLead !== undefined) await deps.usage.flushAgent(outgoingLead, { slug });
      if (!stillCurrent(slug, "handoff completion")) return;
    }
    const retired = await deps.retireLead({ projectRoot: root });
    if (!stillCurrent(slug, "handoff completion")) return;
    if (!retired.ok && retired.code !== "no-lead") {
      log(`lead-mailbox: handoff of ${slug} could not archive the outgoing lead (${retired.code}: ${retired.error}) — the mailbox stays locked, mail holds queued`);
      return;
    }
    if (!retired.ok && retired.code === "no-lead") {
      settleLeadRotation(slug);
    }
    clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: slug });
    clearLeadAutoReviveGuard(deps.stateDir, slug);
    updateProgress(slug, { state: "creating-successor", failure: undefined });
    let ensured: EnsureLeadResult;
    const progressBeforeEnsure = progressOf(slug);
    const targetAccountSlot = progressBeforeEnsure?.toLane?.accountSlot;
    const targetLaneOverride =
      progressBeforeEnsure?.reason === "quota-limit" && progressBeforeEnsure.toLane.model !== ""
        ? `${progressBeforeEnsure.toLane.provider}/${progressBeforeEnsure.toLane.model}${progressBeforeEnsure.toLane.thinking ? `:${progressBeforeEnsure.toLane.thinking}` : ""}`
        : undefined;
    try {
      ensured = await deps.ensureLead({
        projectRoot: root,
        ...(targetAccountSlot !== undefined && targetAccountSlot !== "" ? { accountSlot: targetAccountSlot } : {}),
        ...(targetLaneOverride !== undefined ? { laneOverride: targetLaneOverride } : {}),
      });
    } catch (error) { ensured = { ok: false, code: "successor-create-failed", error: messageOf(error) }; }
    if (!stillCurrent(slug, "handoff completion")) {
      if (ensured.ok) await abandonSupersededLead(slug, root);
      return;
    }
    if (!ensured.ok) {
      updateProgress(slug, { state: "failed", failure: ensured.error });
      log(`lead-mailbox: handoff of ${slug} could not spawn the successor (${ensured.code}: ${ensured.error}) — the mailbox stays locked, mail holds queued`);
      return;
    }
    pendingHandoffByAgentId.set(ensured.agentId, handoffBundle);
    handingOverBySlug.delete(slug);
    writeRotationState(slug, root, { rotationState: "normal", handoffRequestedAt: null });
    updateProgress(slug, { state: "done", waitingPeers: undefined, failure: undefined });
    await drainLeadMailbox(slug);
    if (!stillCurrent(slug, "handoff completion")) return;
    const retiredLabel = retired.ok ? retired.agentId : (input.agentId || "absent-lead");
    // Loud degraded completion (v0.2.2, ADR 0050 Decision 4, amending ADR 0018
    // §3's "without paging Supervisor"): a completion that did not come from a
    // `completed` extraction turn appends exactly one `needs_human` item to the
    // Supervisor slice AFTER the rotation finished — the mail blocks nothing
    // (the successor is already kicked off and the mailbox already drained),
    // and its `requestId` keeps re-pumps from ever minting a second one.
    if (input.fuseReason !== undefined) {
      try {
        const noticeMail = {
          requestId: `lead-handoff-degraded:${slug}:${ensured.agentId}`,
          to: "supervisor" as const,
          from: "system" as const,
          kind: "needs_human" as const,
          text: [
            `Degraded Lead handoff of ${slug} completed — reason: ${input.fuseReason} (${DEGRADED_HANDOFF_COMPLETION_REASONS[input.fuseReason]}).`,
            substitute ? "The successor received a Plugin-built handover assembled from current Project evidence." : "The successor received the handover recovered from this extraction window.",
            `The rotation itself completed autonomously: ${retiredLabel} archived, successor ${ensured.agentId} spawned, held mail drained.`,
          ].join(" "),
        };
        const product = supervisorProductOf(slug);
        if (product !== undefined) {
          const queue = deferredProductNotices.get(slug) ?? [];
          queue.push({
            productSlug: product.slug,
            stateChangeSlug: slug,
            mail: { ...noticeMail, fromProject: slug },
          });
          deferredProductNotices.set(slug, queue);
        } else {
          queueMail(slug, noticeMail);
          await drainSupervisorMailbox(slug);
        }
      } catch (err) {
        log(`lead-mailbox: degraded-completion notice of ${slug}'s handoff could not be queued (${messageOf(err)}) — the completed rotation stands`);
      }
    }
    log(`lead-mailbox: handoff of ${slug} complete — ${retiredLabel} archived, successor ${ensured.agentId} kickoff ${pendingHandoffByAgentId.has(ensured.agentId) ? "held for the next pump" : "delivered"}, rotation reset to normal`);
  };

  /**
   * Arms (or re-arms) the one `handing_over` fuse timer for `slug` (ADR 0018
   * §3, pause-aware since v0.2.2 / ADR 0050 Decision 3): when the window
   * elapses, the resolver — not a blind completion — decides between tripping
   * (a dead or still-`running` Lead) and re-sending (an alive `idle`/`closed`
   * Lead) within the episode's send cap.
   */
  const armHandoffTimer = (slug: string, root: string): void => {
    clearHandoffTimer(slug);
    const timer = setTimeout(() => {
      handoffTimers.delete(slug);
      void projectLane(slug, async () => {
        try {
          if (readRotationState(slug) !== "handing_over") return;
          const effectiveRoot = readProjectRegistration(deps.stateDir, slug)?.root ?? root;
          log(`lead-mailbox: ${slug} handoff extraction window elapsed after ${handoffTimeoutMs}ms — resolving the fuse`);
          await resolveHandingOverEpisode(slug, effectiveRoot);
        } catch (err) {
          log(`lead-mailbox: handoff timeout fuse of ${slug} failed — the state stands (${messageOf(err)})`);
        }
      });
    }, extractionTimeout(slug));
    timer.unref?.();
    handoffTimers.set(slug, timer);
  };

  /**
   * The pause-aware `handing_over` resolver (v0.2.2, ADR 0050 Decisions 2–3) —
   * the shared logic behind the pump's fuse arm and the scheduled timer. A
   * dead Lead (absent or `error`) or a throwing extraction send trips the
   * fuse immediately; an elapsed window that finds the Lead still `running`
   * (a genuinely hung stream) trips too — but an alive `idle`/`closed` Lead
   * (the paused-mid-extraction shape) is re-sent the fixed extraction prompt
   * within the episode's `HANDOFF_EXTRACTION_MAX_SENDS` cap, the fuse timer
   * resetting so each attempt gets its full window. At the ceiling the
   * episode completes via the degraded path — never an unbounded re-send
   * loop. A daemon read that throws holds the state (never guess a trip).
   */
  const resolveHandingOverEpisode = async (slug: string, root: string): Promise<void> => {
    const reg = readProjectRegistration(deps.stateDir, slug);
    if (reg === undefined || readRotationState(slug) !== "handing_over") return;
    const requestedAt = reg.handoffRequestedAt;
    const requestedMs = requestedAt !== undefined ? Date.parse(requestedAt) : Number.NaN;
    const elapsed = Number.isFinite(requestedMs) ? Date.now() - requestedMs : Number.POSITIVE_INFINITY;
    let lead: SurfaceAgentSnapshot | undefined;
    try {
      lead = await liveLeadAgent(resolveDaemon(), slug);
    } catch (err) {
      log(`lead-mailbox: cannot read the daemon's agents for ${slug}'s handoff fuse — the state stands (${messageOf(err)})`);
      return;
    }
    if (!stillCurrent(slug, "handoff fuse")) return;
    const complete = (fuseReason: "extraction-send-failed" | "extraction-timeout" | "extraction-send-cap"): Promise<void> =>
      completeHandoff(slug, reg.root ?? root, {
        agentId: reg.lead ?? lead?.id ?? "",
        outcome: { kind: "failed" },
        timeline: [],
        fuseReason,
        ...(requestedAt === undefined ? {} : { handoffRequestedAt: requestedAt }),
      });
    if (progressOf(slug)?.state === "failed") return;
    if (progressOf(slug)?.reason !== "context-mark" && progressOf(slug) !== null && elapsed >= extractionTimeout(slug)) { await complete("extraction-timeout"); return; }
    if (lead === undefined || lead.status === "error") {
      log(`lead-mailbox: ${slug} handoff extraction fuse tripped (${lead === undefined ? "no live lead" : "lead in error state"}) — completing the handoff`);
      await complete("extraction-send-failed");
      return;
    }
    if (isSeatReadyForMail(lead)) {
      // An outstanding send still inside its window is left alone — the Lead
      // may simply not have flipped to `running` on the daemon yet.
      if (extractionOutstandingBySlug.has(slug) && elapsed < extractionTimeout(slug)) return;
      const snapshot = readExtraction(slug);
      const sends = snapshot?.sends ?? 1; // a pre-v0.2.2 snapshot implies the original send
      if (sends >= HANDOFF_EXTRACTION_MAX_SENDS) {
        log(`lead-mailbox: ${slug} handoff extraction re-send cap reached (${sends} sends) — completing via the degraded path`);
        await complete("extraction-send-cap");
        return;
      }
      try {
        await resolveDaemon().agents.ref(lead.id).send(renderHandoffExtractionPrompt(slug, progressOf(slug)?.reason));
      } catch (err) {
        log(`lead-mailbox: ${slug} handoff extraction re-send failed (${messageOf(err)}) — completing handoff immediately`);
        await complete("extraction-send-failed");
        return;
      }
      if (!stillCurrent(slug, "handoff fuse")) return;
      const sentAt = new Date().toISOString();
      atomicJson(extractionPath(slug), { ...(snapshot ?? {}), requestedAt: sentAt, stale: false, sends: sends + 1 });
      writeRotationState(slug, reg.root ?? root, { rotationState: "handing_over", handoffRequestedAt: sentAt });
      extractionOutstandingBySlug.add(slug);
      armHandoffTimer(slug, reg.root ?? root);
      log(`lead-mailbox: ${slug} handoff extraction re-sent to ${lead.id} (send ${sends + 1} of ${HANDOFF_EXTRACTION_MAX_SENDS}) — fuse timer reset`);
      return;
    }
    if (elapsed >= extractionTimeout(slug)) {
      log(`lead-mailbox: ${slug} handoff extraction timed out (${elapsed}ms >= ${handoffTimeoutMs}ms) with the Lead still ${lead.status} — tripping fuse`);
      await complete("extraction-timeout");
    }
  };

  /** The Project's ledger slice — every event whose task's contract workspace sits inside the root (the snapshot's own scoping law; v0.0.89 per-Project isolation over the bridged stream). */
  const projectEventsOf = (slug: string, root: string): readonly LedgerEvent[] =>
    sharedProjectEventsOf(ledgerSource, deps.stateDir, slug, root);

  /** Live daemon agents by id — best effort; a daemon miss renders "(not live)" statuses, never blocks the handoff. */
  const liveAgentsById = async (): Promise<Map<string, SurfaceAgentSnapshot>> => {
    const live = new Map<string, SurfaceAgentSnapshot>();
    try {
      const page = await resolveDaemon().agents.list({ filter: { includeArchived: false, includeBackground: true } });
      for (const entry of page.entries) live.set(entry.agent.id, entry.agent);
    } catch {
      // the roster renders without live statuses — the ledger half still carries it
    }
    return live;
  };

  const projectHasPeerWork = (slug: string, events: readonly LedgerEvent[], live: readonly SurfaceAgentSnapshot[]): boolean =>
    driverWavesInFlight(events, live, slug).length > 0 || foldTasks(events).some(task => !task.accepted &&
      boundTaskPeers({ stateDir: deps.stateDir, slug, task: task.task, events, live }).some(peerIsRunning));

  /**
   * The quiet-point predicate for `rotation_pending` (v0.0.99/v0.0.93, ADR
   * 0031 §3). v0.2.2 (ADR 0050 §1) adds the durable in-flight arm: a Task
   * whose spawn round is still open and whose bound Peer is live on the
   * daemon and not `error` (`running`, `initializing`, `idle`, `closed`
   * alike) holds the rotation — the judgment reads only the ledger,
   * `mailbox.jsonl`, and the live daemon snapshot, so daemon restarts,
   * plugin updates, and reboots cannot dissolve the hold. Tasks whose
   * folded status is Peer-terminal or that carry queued `from: "peer"` mail
   * (verdict or blocker — the work is back in the Lead's court) never hold.
   * v0.8.5: the second arm holds on any live, non-`error` bound Peer of an
   * unsettled Task — the in-process `interruptedPeerIds` marker is gone.
   */
  const projectPeerInFlight = async (slug: string): Promise<boolean> => {
    const reg = readProjectRegistration(deps.stateDir, slug);
    if (reg?.root === undefined) return false;
    const live = [...(await liveAgentsById()).values()];
    return projectPeersInFlight({ stateDir: deps.stateDir, slug, root: reg.root, source: ledgerSource, live, law: "quiet-point" }).length > 0;
  };

  /**
   * v0.8.5 — a Peer turn that ended `completed` (never `canceled`: that is
   * the Owner's Esc) while its Task is still open and unclaimed. The first
   * such turn per ledger state gets one nudge back into the Peer: continue and
   * claim, or escalate. A second one with no new ledger fact goes to the Lead
   * as one report — the Peer is idle and still holds the Task (and the Lead's
   * quiet point), so the Lead must rule, respawn, re-contract or close.
   * Skipped while a gate runs, after a permit denial (the driver's re-poke
   * owns that), and while a Peer escalation newer than the Task's last ledger
   * fact waits for the Lead. Returns true when Lead mail was queued.
   */
  const nudgedPeerTurns = new Set<string>();
  const answerUnclaimedPeerTurn = async (slug: string, root: string, input: LeadTurnEndedInput): Promise<boolean> => {
    if (input.outcome.kind !== "completed") return false;
    const live = [...(await liveAgentsById()).values()];
    if (!live.some((agent) => agent.id === input.agentId)) return false;
    const events = projectEventsOf(slug, root);
    let queuedPeerBlockerTasks: Set<string> | undefined;
    try {
      const mailbox = readLeadMailbox(mailboxPath(slug));
      queuedPeerBlockerTasks = new Set(mailbox.queued.filter((item) => item.from === "peer" && typeof item.task === "string").map((item) => item.task!));
    } catch {
      queuedPeerBlockerTasks = undefined;
    }
    const view = foldTasks(events).find(
      (task) =>
        (task.status === "running" || task.status === "red") &&
        !taskHasSettledPeerOutcome(task, queuedPeerBlockerTasks) &&
        boundTaskPeers({ stateDir: deps.stateDir, slug, task: task.task, events, live }).some((peer) => peer.id === input.agentId),
    );
    if (view === undefined) return false;
    const task = view.task;
    if (peerWatchdog.isSuppressed(slug, task)) return false;
    // A Peer context handoff owns this turn boundary (its extraction prompt or successor).
    const peerHandoffState = readHandoffProgress(deps.stateDir, slug, `peer:${task}`)?.state;
    if (peerHandoffState !== undefined && peerHandoffState !== "done" && peerHandoffState !== "failed") return false;
    // ADR 0069 + ADR 0058: preserve quiet hold while an unanswered peer_asked awaits ruling,
    // unless a newer spawn_dispatched in this epoch dispatched a replacement Peer.
    if (hasUnansweredPeerAsk(events, task)) {
      const taskEpoch = projectTask(events, task).epoch;
      const latestAsk = taskEpoch.findLast((evt) => evt.event === "peer_asked");
      const hasNewerSpawn =
        latestAsk !== undefined &&
        taskEpoch.some((evt) => evt.event === "spawn_dispatched" && evt.seq > latestAsk.seq);
      if (!hasNewerSpawn) return false;
    }
    const last = events.findLast((evt) => "task" in evt && evt.task === task);
    if (last === undefined || last.event === "permit_denied" || tasksWithOpenGate(events).has(task)) return false;
    let escalated = false;
    try {
      escalated = readMailboxEvents(mailboxPath(slug)).some(
        (evt) => evt.type === "mail_queued" && evt.from === "peer" && evt.task === task && evt.ts >= last.ts,
      );
    } catch {
      escalated = false;
    }
    if (escalated) return false;
    const key = `${input.agentId}|${task}|${last.seq}`;
    if (!nudgedPeerTurns.has(key)) {
      nudgedPeerTurns.add(key);
      const text = [
        `Your turn on task ${task} ended without a Claim, and the task is still yours.`,
        last.event === "gate_finished" && last.verdict === "red"
          ? "Your last gate was red — fix what it reported, then finish with `agent_claim`."
          : "Continue the work and finish with `agent_claim`.",
        "If the brief, verification command, or task scope conflicts with reality, call `agent_ask` before continuing.",
      ].join(" ");
      try {
        await resolveDaemon().agents.ref(input.agentId).send(text);
        log(`lead-mailbox: ${slug} Peer ${input.agentId.slice(0, 12)} ended a turn on ${task} without a Claim — nudged once`);
      } catch (error) {
        log(`lead-mailbox: ${slug} nudge to Peer ${input.agentId.slice(0, 12)} on ${task} failed — ${messageOf(error)}`);
      }
      return false;
    }
    queueMail(slug, {
      requestId: `peer-unclaimed:${key}`,
      to: "lead",
      from: "system",
      kind: "report",
      task,
      text: `Peer ${input.agentId} ended its turn on task ${task} again without a Claim after a nudge. It is idle and still holds the task (and your handoff quiet point). Rule it (lead repoke with a message), respawn, re-contract, or close the task.`,
    });
    log(`lead-mailbox: ${slug} Peer ${input.agentId.slice(0, 12)} on ${task} stayed unclaimed after a nudge — reported to the Lead`);
    return true;
  };

  /** Resolves `--workspace` or `--project` to `{ root, slug }` or a structured `unknown-project` refusal. */
  const resolveTargetProject = (
    request: { id: string; workspace?: string; project?: string },
    verb: string,
  ): { ok: true; root: string; slug: string } | Extract<SpoolReply, { ok: false }> => {
    if (request.workspace !== undefined) {
      const resolved = resolveProject(request.workspace);
      if (!resolved.ok) {
        return {
          id: request.id,
          ok: false,
          code: "unknown-project",
          message: `workspace ${request.workspace} does not resolve to a git repository — ${resolved.reason}`,
        };
      }
      return { ok: true, root: resolved.root, slug: resolved.slug };
    }
    if (request.project !== undefined) {
      const registration: ProjectRegistration | undefined = readProjectRegistration(deps.stateDir, request.project);
      if (registration === undefined) {
        return {
          id: request.id,
          ok: false,
          code: "unknown-project",
          message: `no project registered under slug ${request.project} — pass --workspace <dir>, or seat the project first`,
        };
      }
      return { ok: true, root: registration.root, slug: registration.slug };
    }
    return {
      id: request.id,
      ok: false,
      code: "unknown-project",
      message: `${verb} needs a target — pass --project <slug> or --workspace <dir>`,
    };
  };

  /** The spool's `lead_dispatch` handler (ADR 0013 Decision 4, bullet 3). */
  const dispatchLead = async (request: SpoolLeadDispatchRequest, options?: { existingDesignSnapshot: true }): Promise<SpoolReply> => {
    const target = resolveTargetProject(request, "lead dispatch");
    if (!target.ok) return target;
    const { root, slug } = target;
    if (request.storeRelease && request.from === "supervisor" && readStoreReleaseSettings(deps.stateDir, slug).mode !== "off") {
      const message = screenshotDecision(root, request.storeRelease);
      if (message) return { id: request.id, ok: false, code: "screenshot-plan-required", message };
    }
    const ext = request as SpoolLeadDispatchRequest & { dispatchId?: string; waitFor?: string[] };
    const product = supervisorProductOf(slug);
    let gatedDispatchId: string | undefined = ext.dispatchId;
    let effectiveMessage = request.message;
    if (
      product !== undefined &&
      deps.productService !== undefined &&
      (request.from === "supervisor" || ext.dispatchId !== undefined || (ext.waitFor !== undefined && ext.waitFor.length > 0))
    ) {
      let gate: Awaited<ReturnType<ProductService["queueOrReadyLeadDispatch"]>>;
      try {
        gate = await deps.productService.queueOrReadyLeadDispatch({
          productSlug: product.slug,
          targetProject: slug,
          targetRoot: root,
          message: request.message,
          ...(ext.dispatchId !== undefined ? { dispatchId: ext.dispatchId } : {}),
          ...(ext.waitFor !== undefined ? { waitFor: ext.waitFor } : {}),
          ...(request.release !== undefined ? { release: request.release } : {}),
          ...(request.storeRelease !== undefined ? { storeRelease: request.storeRelease } : {}),
        });
      } catch (err) {
        if (err instanceof FactoryError) {
          return { id: request.id, ok: false, code: err.code, message: err.message };
        }
        throw err;
      }
      if (gate.status === "waiting") {
        return {
          id: request.id,
          ok: true,
          summary: `dispatch ${gate.node.dispatchId} held in Product "${product.slug}" waiting on upstream (${gate.blockedOn.join(", ")})`,
          project: slug,
        };
      }
      gatedDispatchId = gate.node.dispatchId;
      if (gate.idempotent && gate.node.mailId !== undefined) {
        return {
          id: request.id,
          ok: true,
          summary: `dispatch ${gate.node.dispatchId} already dispatched to ${slug} (mail=${gate.node.mailId})`,
          project: slug,
          mailId: gate.node.mailId,
        };
      }
      if (gate.digestHeader !== "") {
        effectiveMessage = `${gate.digestHeader}\n\n${request.message}`;
      }
    }
    if (request.from !== "peer" && !options?.existingDesignSnapshot) await prepareOpenDesignDispatch({ state: deps.stateDir, slug, root, requestId: request.id, userHome: deps.home ? resolveVaultUserHome(deps.home) : undefined });
    const beforePump = readBeforeLeadPumpHook(request);
    // The auto-ensure and the queue land as ONE lane job — the single-writer
    // law this module's header claims: two concurrent dispatches serialize,
    // so the second sees the first's Lead and never double-creates the seat,
    // and a dispatch racing a handoff completion queues behind it (the
    // machine's own ensure calls already run inside their lane).
    const laneOutcome = await projectLane(
      slug,
      async (): Promise<{ ok: true; agentId: string; mailId: string } | { ok: false; code: string; error: string }> => {
        if (request.from === "supervisor") {
          commitSeatMemoryOnRoot(root);
        }
        // The blocker's task is the caller's own (correlation first, the
        // field second).
        const blockerTask =
          request.task ??
          readCorrelations(deps.stateDir).find((r) => r.correlationId === request.submitter || r.agentId === request.submitter)?.task;
        let ensured: EnsureLeadResult;
        const revived = await reopenOrReviveLeadIfNeededUnlocked(slug);
        if (!stillCurrent(slug, "lead dispatch")) {
          if (revived !== undefined) await abandonSupersededLead(slug, root);
          return { ok: false, code: "project-rotated", error: "the Project's seats were rotated while this dispatch was in flight — send it again" };
        }
        if (revived !== undefined) {
          ensured = { ok: true, agentId: revived.agentId, created: false, projectRoot: root, slug };
        } else {
          ensured = await deps.ensureLead({ projectRoot: root });
          if (!stillCurrent(slug, "lead dispatch")) {
            if (ensured.ok) await abandonSupersededLead(slug, root);
            return { ok: false, code: "project-rotated", error: "the Project's seats were rotated while this dispatch was in flight — send it again" };
          }
        }
        if (!ensured.ok) return ensured;
        if (beforePump !== undefined) {
          await beforePump();
          if (!stillCurrent(slug, "lead dispatch"))
            return {ok:false,code:"project-rotated",error:"Seats rotated during dispatch"};
        }
        const from = request.from ?? "owner";
        if (request.release !== undefined && from !== "peer") {
          if (readReleaseSettings(deps.stateDir, slug).mode !== "off") {
            setReleaseRequest(deps.stateDir, slug, {
              ...(request.release.version !== undefined ? { version: request.release.version } : {}),
              requestedBy: from === "supervisor" ? "supervisor" : "owner",
              directive: request.message,
            });
          }
        }
        const isStoreReleaseDispatch = request.storeRelease !== undefined && from !== "peer";
        if (isStoreReleaseDispatch && request.storeRelease !== undefined) {
          if (readStoreReleaseSettings(deps.stateDir, slug).mode !== "off") {
            setStoreReleaseRequest(deps.stateDir, slug, {
              target: request.storeRelease.target,
              ...(request.storeRelease.platforms !== undefined ? { platforms: request.storeRelease.platforms } : {}),
              ...(request.storeRelease.executionTarget !== undefined ? { executionTarget: request.storeRelease.executionTarget } : {}),
              ...(request.storeRelease.screenshots !== undefined ? { screenshots: request.storeRelease.screenshots } : {}),
              ...(request.storeRelease.resumeRunId !== undefined ? { resumeRunId: request.storeRelease.resumeRunId } : {}),
              ...(request.storeRelease.resolution !== undefined ? { resolution: request.storeRelease.resolution } : {}),
              requestedBy: from === "supervisor" ? "supervisor" : "owner",
              directive: request.message,
            });
          }
        }
        // ADR 0053 Decision 2 / spec Decision 6: a Peer challenge
        // (`REOPEN_REQUEST` / `DEPENDENCY_REQUEST` / `BLOCKED` via
        // `agent_escalate_blocker`) is a technical reconciliation turn between
        // Peer and Lead — queued `to: "lead"` as `peer_challenge`, never
        // mislabeled `needs_human` (that Ledger fact is the Lead's alone to
        // record through `lead_needs_human`).
        const kind = from === "peer" ? "peer_challenge" : "directive";
        const queued = queueMail(slug, {
          ...(from === "peer" ? { to: "lead" as const } : {}),
          ...(gatedDispatchId !== undefined ? { requestId: `product-dispatch:${gatedDispatchId}`, dispatchId: gatedDispatchId } : {requestId: "dispatch:"+request.id}),
          from,
          kind,
          ...(from === "peer" && blockerTask !== undefined ? { task: blockerTask } : {}),
          ...(isStoreReleaseDispatch ? { storeRelease: true } : {}),
          ...(effectiveMessage !== request.message ? {directiveText: request.message} : {}),
          text: effectiveMessage,
        });
        return { ok: true, agentId: ensured.agentId, mailId: queued.mailId };
      },
    );
    if (!laneOutcome.ok) return { id: request.id, ok: false, code: laneOutcome.code, message: laneOutcome.error };
    const { agentId, mailId } = laneOutcome;
    if (product !== undefined && gatedDispatchId !== undefined) {
      await productLane(product.slug, async () => {
        attachDispatchMailId(deps.stateDir, product.slug, gatedDispatchId, mailId);
      });
    }
    // The directive is queued — the lane pumps it.
    await pumpProjectLead(slug);
    const rotationState = readRotationState(slug);
    const finalAgentId = readProjectRegistration(deps.stateDir, slug)?.lead ?? agentId;
    return {
      id: request.id,
      ok: true,
      summary: `dispatched to the lead of ${slug} — agent=${finalAgentId} mail=${mailId} rotation=${rotationState}`,
      project: slug,
      leadAgentId: finalAgentId,
      mailId,
      rotationState,
    };
  };

  /**
   * The spool's `supervisor_dispatch` handler (v0.0.23, ADR 0015 §5; v0.6.1,
   * ADR 0057 §5):
   * - If `request.seat === "supervisor"`, routes transparently to `dispatchLead`
   *   (`to: "lead"`, `from: "supervisor"`) and tells `Supervisor` to end its
   *   turn immediately and wait for `Lead`'s report.
   * - Otherwise enqueues `to: "supervisor"` (`from: "owner"`, `kind:
   *   "directive"`), pumps `Supervisor`, and tells the normal chat caller to
   *   stop its turn immediately without editing files. The plugin never
   *   creates a Supervisor here (v0.6.1, ADR 0057 §5): with no live Supervisor
   *   the directive is held for the next one, and the reply says so.
   */
  const dispatchSupervisor = async (request: SpoolSupervisorDispatchRequest): Promise<SpoolReply> => {
    const ext = request as SpoolSupervisorDispatchRequest & { dispatchId?: string; waitFor?: string[] };
    if (request.seat === "supervisor") {
      const leadReply = await dispatchLead({
        id: request.id,
        kind: "lead_dispatch",
        ...(request.project === undefined ? {} : { project: request.project }),
        ...(request.workspace === undefined ? {} : { workspace: request.workspace }),
        from: "supervisor",
        message: request.message,
        ...(request.release === undefined ? {} : { release: request.release }),
        ...(request.storeRelease === undefined ? {} : { storeRelease: request.storeRelease }),
        ...(ext.dispatchId === undefined ? {} : { dispatchId: ext.dispatchId }),
        ...(ext.waitFor === undefined ? {} : { waitFor: ext.waitFor }),
        seat: "supervisor",
      } as SpoolLeadDispatchRequest);
      if (!leadReply.ok) return leadReply;
      if (leadReply.leadAgentId === undefined) return leadReply;
      return {
        ...leadReply,
        summary: `directive dispatched to Lead (${leadReply.leadAgentId}) — end your turn now and wait for Lead's report`,
      };
    }
    const target = resolveTargetProject(request, "supervisor dispatch");
    if (!target.ok) return target;
    const { root, slug } = target;
    if (readProjectRegistration(deps.stateDir, slug) === undefined && request.allowUnregistered !== true) {
      return {
        id: request.id,
        ok: false,
        code: "unregistered-project",
        message:
          `${root} (slug ${slug}) is not a registered Project — nothing was queued; a directive for it would sit in a mailbox no Supervisor reads. ` +
          `Register it first (\`factory project register --workspace "${root}"\`) or pick a registered Project (\`factory project list\`). ` +
          `Pass \`allowUnregistered: true\` (--allow-unregistered) only to hold a directive for a Supervisor seated later.`,
      };
    }
    await prepareOpenDesignDispatch({ state: deps.stateDir, slug, root, requestId: request.id, userHome: deps.home ? resolveVaultUserHome(deps.home) : undefined });
    const product = supervisorProductOf(slug);
    if (product !== undefined) {
      const laneOutcome = await productLane(product.slug, async (): Promise<{ ok: true; mailId: string }> => {
        const queued = queueProductMail(
          product.slug,
          {
            to: "supervisor",
            from: "owner",
            kind: "directive",
            fromProject: slug,
            text: request.message,
            requestId:"owner:"+slug+":"+request.id,
          },
          slug,
        );
        return { ok: true, mailId: queued.mailId };
      });
      const { mailId } = laneOutcome;
      await pumpProductSupervisor(product.slug);
      const routed = await liveProductSupervisorAgent(resolveDaemon(), product).catch(() => undefined);
      const primaryRoot = readProjectRegistration(deps.stateDir, product.primaryProject)?.root ?? root;
      return routed === undefined
        ? {
            id: request.id,
            ok: true,
            summary: `directive held for Product Supervisor — none is live for Product ${product.slug}; it delivers to the next Supervisor. To seat one: open a New Chat in Paseo Desktop and select the \`Supervisor (Factory)\` profile at the Primary root: ${primaryRoot} — stop this turn immediately without editing files`,
            project: slug,
            mailId,
          }
        : {
            id: request.id,
            ok: true,
            summary: `directive routed to Product Supervisor (${routed.id}) — stop this turn immediately without editing files and open the Supervisor session`,
            project: slug,
            supervisorAgentId: routed.id,
            mailId,
          };
    }
    const laneOutcome = await projectLane(slug, async (): Promise<{ ok: true; mailId: string } | { ok: false; code: string; error: string }> => {
      // v0.6.1 (ADR 0057 §5): resolve-only. An absent Supervisor holds the mail;
      // the queue-time resolution below is informational — every send re-resolves.
      let live: SurfaceAgentSnapshot | undefined;
      try {
        live = await liveSupervisorAgent(resolveDaemon(), slug);
      } catch {
        live = undefined;
      }
      const submitter = typeof request.submitter === "string" ? request.submitter.trim() : "";
      if (
        submitter !== "" &&
        submitter !== "owner" &&
        submitter !== "supervisor" &&
        submitter !== "lead" &&
        submitter !== "agent" &&
        submitter !== "ui"
      ) {
        const reg = readProjectRegistration(deps.stateDir, slug);
        if (submitter !== live?.id && submitter !== reg?.supervisor && submitter !== reg?.lead) {
          writeRegistration(slug, {
            root: reg?.root ?? root,
            dispatchers: [submitter],
          });
        }
      }
      const queued = queueMail(slug, {
        to: "supervisor",
        from: "owner",
        kind: "directive",
        requestId:"owner:"+request.id,
        text: request.message,
      });
      return { ok: true, mailId: queued.mailId };
    });
    if (!laneOutcome.ok) return { id: request.id, ok: false, code: laneOutcome.code, message: laneOutcome.error };
    const { mailId } = laneOutcome;
    await pumpProjectSupervisor(slug);
    // The recipient is re-resolved after the pump — the id that holds the
    // batch now, never a stale binding (ADR 0057 §5, "re-resolved at every send").
    const routed = await liveSupervisorAgent(resolveDaemon(), slug).catch(() => undefined);
    return routed === undefined
      ? {
          id: request.id,
          ok: true,
          summary: `directive held for Supervisor — none is live for ${slug}; it delivers to the next Supervisor (the Factory panel's Needs you says so). To seat one: open a New Chat in Paseo Desktop and select the \`Supervisor (Factory)\` profile at the Project root: ${root} — stop this turn immediately without editing files`,
          project: slug,
          mailId,
        }
      : {
          id: request.id,
          ok: true,
          summary: `directive routed to Supervisor (${routed.id}) — stop this turn immediately without editing files and open the Supervisor session`,
          project: slug,
          supervisorAgentId: routed.id,
          mailId,
        };
  };

  /**
   * The spool's `supervisor_report` handler (v0.0.23, ADR 0015 §3; v0.6.1,
   * ADR 0057 §5): enqueues `to: "supervisor"` (`from: "lead"`, `kind:
   * "report"`), pumps `Supervisor`, and returns `supervisorAgentId` + `mailId`.
   * The plugin never creates a Supervisor from a Lead report (v0.6.1, ADR
   * 0057 §5): with no live Supervisor the report is held for the next one and
   * the reply says so — the Lead's report never vanishes and never spawns a
   * hidden seat.
   */
  const reportSupervisor = async (request: SpoolSupervisorReportRequest): Promise<SpoolReply> => {
    const target = resolveTargetProject(request, "supervisor report");
    if (!target.ok) return target;
    const { root, slug } = target;
    const product = supervisorProductOf(slug);
    const refuse = (error:unknown) => ({id:request.id,ok:false as const,code:"requirements-not-ready",message:messageOf(error)});
    const authorize = () => {
      const reg=readProjectRegistration(deps.stateDir,slug);
      const sender=request.submitter;
      const link=sender ? readCorrelations(deps.stateDir).findLast(r=>r.correlationId===sender || r.agentId===sender) : undefined;
      const agent=link?.agentId ?? sender;
      const supervisor=request.requirements!==undefined && request.seat==="supervisor";
      const registered=supervisor ? product?.supervisor ?? reg?.supervisor : reg?.lead;
      if(!agent || (!supervisor && request.seat!=="lead") ||
         (registered ? agent!==registered : !link || link.role!==request.seat || link.projectSlug!==slug) ||
         (!supervisor && (request.projectSlug && request.projectSlug!==slug || link && link.projectSlug!==slug)))
        throw Error("Current Project seat required");
    };
    const verifyCompletion = () => {
      authorize();
      reviewRequirements({stateDir:deps.stateDir,slug,root,events:projectOwnAndTaskEventsOf(slug,root)},
        request.dispatchId,request.revision,request.proofs,request.outcome==="complete");
    };
    try {
      if(request.requirements!==undefined) {
        authorize();
        if(request.requirements.shadowPair!==undefined){
          if(request.seat!=="lead") return refuse(Error("Only the Lead may propose a pair"));
          return {id:request.id,ok:true,summary:JSON.stringify(recordShadowPair(
            {stateDir:deps.stateDir,slug,root,events:projectOwnAndTaskEventsOf(slug,root)},request.requirements.shadowPair))};
        }
        return {id:request.id,ok:true,summary:JSON.stringify(requirementPage(mailboxPath(slug),request.requirements))};
      }
      if(request.outcome==="complete" || request.proofs!==undefined || request.outcome==="blocked" || request.outcome==="needs_human") authorize();
      if(request.proofs!==undefined && request.outcome!=="complete"){
        if(product){
          const node=readDispatchDeps(deps.stateDir,product.slug).dispatches[request.dispatchId??""];
          if(node?.targetProject!==slug || node.status!=="dispatched" || node.mailId!==request.revision) throw Error("No matching active Product dispatch");
        }
        verifyCompletion();
      }
    } catch(e) {return refuse(e);}
    if (product !== undefined) {
      const depsFile = readDispatchDeps(deps.stateDir, product.slug);
      const matchingActive = Object.values(depsFile.dispatches).filter((node) => {
        if (node.status !== "dispatched") return false;
        if (request.dispatchId !== undefined) return node.targetProject===slug && node.dispatchId === request.dispatchId;
        return node.targetProject === slug;
      });
      const sinceTs = matchingActive.reduce<string | undefined>((earliest, node) => {
        if (earliest === undefined || node.createdAt < earliest) return node.createdAt;
        return earliest;
      }, undefined);
      const events = projectOwnAndTaskEventsOf(slug, root);
      const touchedTasks = new Set<string>();
      if (sinceTs !== undefined) {
        for (const evt of events) {
          if (evt.ts >= sinceTs && "task" in evt && typeof evt.task === "string") {
            touchedTasks.add(evt.task);
          }
        }
      }
      const folded = foldTasks(events);
      const hasUnresolvedNeedsHuman = folded.some((t) => {
        if (t.status !== "needs-human") return false;
        if (sinceTs === undefined) return false;
        return touchedTasks.has(t.task);
      });

      if(request.dispatchId && !matchingActive.length && request.outcome && request.outcome!=="progress")
        return refuse(Error("No matching active Product dispatch"));
      try {
        if (deps.productService !== undefined) {
          const result=await deps.productService.handleSupervisorReport({
            verifyCompletion,
            productSlug: product.slug,
            projectSlug: slug,
            projectRoot: root,
            message: request.message,
            ...(request.dispatchId !== undefined ? { dispatchId: request.dispatchId } : {}),
            ...(request.outcome !== undefined ? { outcome: request.outcome } : {}),
            ...(request.contractDigest !== undefined ? { contractDigest: request.contractDigest } : {}),
            hasUnresolvedNeedsHuman,
          });
          if(request.outcome==="complete" && !result.settledIds.includes(request.dispatchId??""))
            return refuse(Error("Product dispatch was not settled"));
        } else if(request.outcome==="complete") return refuse(Error("Product service unavailable"));
      } catch(e) { return refuse(e); }
      const laneOutcome = await productLane(product.slug, async (): Promise<{ ok: true; mailId: string }> => {
        const queued = queueProductMail(
          product.slug,
          {
            to: "supervisor",
            from: "lead",
            kind: "report",
            fromProject: slug,
            ...(request.dispatchId !== undefined ? { dispatchId: request.dispatchId } : {}),
            text: request.message,
            requestId:"report:"+slug+":"+request.id,
            reportOutcome:request.outcome??"progress",reportRevision:request.revision,
          },
          slug,
        );
        return { ok: true, mailId: queued.mailId };
      });
      const { mailId } = laneOutcome;
      await pumpProductSupervisor(product.slug);
      const routed = await liveProductSupervisorAgent(resolveDaemon(), product).catch(() => undefined);
      return routed === undefined
        ? {
            id: request.id,
            ok: true,
            summary: `report held for Product Supervisor — none is live for Product ${product.slug}; it delivers to the next Supervisor after its kickoff — end your turn`,
            project: slug,
            mailId,
          }
        : {
            id: request.id,
            ok: true,
            summary: `report queued for Product Supervisor (${routed.id}) — end your turn`,
            project: slug,
            supervisorAgentId: routed.id,
            mailId,
          };
    }
    const laneOutcome = await projectLane(slug, async (): Promise<{ ok: true; mailId: string } | { ok: false; code: string; error: string }> => {
      if(request.outcome==="complete") {
        try { verifyCompletion(); }
        catch(e) { return {ok:false,code:"requirements-not-ready",error:messageOf(e)}; }
      }
      const queued = queueMail(slug, {
        to: "supervisor",
        from: "lead",
        kind: "report",
        requestId:"report:"+request.id,
        reportOutcome:request.outcome??"progress",reportRevision:request.revision,dispatchId:request.dispatchId,
        text: request.message,
      });
      return { ok: true, mailId: queued.mailId };
    });
    if (!laneOutcome.ok) return { id: request.id, ok: false, code: laneOutcome.code, message: laneOutcome.error };
    const { mailId } = laneOutcome;
    await pumpProjectSupervisor(slug);
    // Re-resolved after the pump — the seat that holds the report now.
    const routed = await liveSupervisorAgent(resolveDaemon(), slug).catch(() => undefined);
    return routed === undefined
      ? {
          id: request.id,
          ok: true,
          summary: `report held for Supervisor — none is live for ${slug}; it delivers to the next Supervisor after its kickoff — end your turn`,
          project: slug,
          mailId,
        }
      : {
          id: request.id,
          ok: true,
          summary: `report queued for Supervisor (${routed.id}) — end your turn`,
          project: slug,
          supervisorAgentId: routed.id,
          mailId,
        };
  };

  /**
   * The spool's peer hook: a Task's terminal outcome lands as `from: "peer"`
   * mail on the owning Project's lane — appended durably BEFORE any delivery
   * decision, so no regime (driver-held or not) can lose it. ADR 0053
   * Decision 2 / spec Decision 6: verdicts and `needs_human` stalls route
   * exclusively to the Lead mailbox — no `to: "supervisor"` duplicate is ever
   * enqueued and `Supervisor` is never pumped by Peer-originated mail (it
   * hears through `lead_report_to_supervisor` alone). The Lead pump is
   * suppressed while a synchronous CLI Driver wave is in flight; the wave's
   * last terminal outcome clears the predicate and its own hook pumps the
   * whole held batch as one consolidated delivery. Never rejects.
   */
  const notifyPeer = async (input: { task: string; kind: "verdict" | "needs_human" | "peer_challenge"; text: string; projectSlug?: string }): Promise<void> => {
    try {
      // The task-owning stream (v0.0.89): when an explicit projectSlug is supplied
      // and owns this task, check it first so identically named Task IDs across
      // Projects never wake the wrong Project's Lead. Otherwise check the wired
      // Factory (legacy root bridge) then scan registered Projects.
      let owning: readonly LedgerEvent[] | undefined;
      if (input.projectSlug !== undefined) {
        try {
          const factory = registry.factoryForProject(input.projectSlug);
          if (factory.contractFor(input.task) !== undefined) owning = factory.ledger.events;
        } catch {
          // fall through to wired Factory / registry scan
        }
      }
      if (owning === undefined && deps.factory.contractFor(input.task) !== undefined) {
        owning = deps.factory.ledger.events;
      }
      if (owning === undefined) {
        for (const slug of registry.slugs()) {
          try {
            const factory = registry.factoryForProject(slug);
            if (factory.contractFor(input.task) !== undefined) {
              owning = factory.ledger.events;
              break;
            }
          } catch {
            // an unopenable Project Ledger is skipped — the search continues
          }
        }
      }
      const workspace = contractWorkspaceOf(owning ?? deps.factory.ledger.events, input.task);
      if (workspace === undefined) return; // no contract on record — no owning Project to notify
      const resolved = ensureProjectRegistered(deps.stateDir, workspace);
      if (!resolved.ok) return;
      await enqueueLeadMail(resolved.slug, { from: "peer", kind: input.kind, task: input.task, text: input.text });
      let liveAgents: SurfaceAgentSnapshot[] | undefined;
      try {
        const listed = await resolveDaemon().agents.list({ filter: { includeArchived: false, includeBackground: true } });
        liveAgents = listed.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
      } catch {
        // best-effort live agent inspection for dead/orphaned worktree spawn rounds
      }
      if (driverWavesInFlight(projectEventsOf(resolved.slug, resolved.root), liveAgents, resolved.slug).length > 0) {
        if (input.kind === "needs_human") {
          const product = supervisorProductOf(resolved.slug);
          if (product !== undefined && deps.productService !== undefined) {
            await deps.productService.onUpstreamBlocked(product.slug, resolved.slug, `peer needs_human on task ${input.task}: ${input.text}`);
          }
        }
        return; // held in mailbox.jsonl — the wave's last outcome pumps it
      }
      await pumpProjectLead(resolved.slug);
      if (input.kind === "needs_human") {
        const product = supervisorProductOf(resolved.slug);
        if (product !== undefined && deps.productService !== undefined) {
          await deps.productService.onUpstreamBlocked(product.slug, resolved.slug, `peer needs_human on task ${input.task}: ${input.text}`);
        }
      }
    } catch (err) {
      log(`lead-mailbox: peer notification for ${input.task} failed — the outcome stays in the ledger (${messageOf(err)})`);
    }
  };

  /**
   * Startup recovery (ADR 0013 Decision 3's restart rule): every registered
   * Project's mailbox gets its un-acked delivery requeued with reason
   * `"daemon-restart"`. Idempotent by the core's own law — a settled mailbox
   * appends nothing.
   */
  const startupRecovery = (): void => {
    for (const registration of listProjectRegistrations(deps.stateDir)) {
      try {
        if (registration.rotationState && registration.rotationState !== "normal" && progressOf(registration.slug) === null) updateProgress(registration.slug, { reason: "context-mark", state: registration.rotationState === "rotation_pending" ? "scheduled" : "handing-over" });
        const settled = recoverMailbox(registration.slug, "daemon-restart");
        for (const event of settled) {
          log(`lead-mailbox: recovered ${event.mailIds.length} item(s) of ${registration.slug} — requeued (daemon-restart)`);
        }
      } catch (err) {
        log(`lead-mailbox: recovery of ${registration.slug} failed — ${messageOf(err)}`);
      }
    }
    for (const product of listProductRegistrations(deps.stateDir)) {
      try {
        const settled = recoverLeadMailbox(productMailboxPath(deps.stateDir, product.slug), "daemon-restart", "supervisor");
        if (settled.length > 0) emitStateChange(product.primaryProject, "mailbox_recovered");
        for (const event of settled) {
          log(`lead-mailbox: recovered ${event.mailIds.length} item(s) of Product ${product.slug} — requeued (daemon-restart)`);
        }
      } catch (err) {
        log(`lead-mailbox: recovery of Product ${product.slug} failed — ${messageOf(err)}`);
      }
    }
  };

  /**
   * Pump all registered Projects' Lead and Supervisor lanes once the daemon
   * API is captured at boot (`onPaseoCaptured`), so mail requeued by `startupRecovery()` or queued
   * by an early spool drain (before `paseoApi` arrived) delivers immediately.
   */
  const pumpAll = async (): Promise<void> => {
    const projectPumps = listProjectRegistrations(deps.stateDir).map(async (registration) => {
      try { await pumpProjectLead(registration.slug); } catch (error) { log(`lead mailbox of ${registration.slug} deferred: ${messageOf(error)}`); }
      if (supervisorProductOf(registration.slug) === undefined) {
        try { await pumpProjectSupervisor(registration.slug); } catch (error) { log(`supervisor mailbox of ${registration.slug} deferred: ${messageOf(error)}`); }
      }
    });
    const productPumps = listProductRegistrations(deps.stateDir).map(async (product) => {
      try { await pumpProductSupervisor(product.slug); } catch (error) { log(`supervisor mailbox of Product ${product.slug} deferred: ${messageOf(error)}`); }
    });
    await Promise.allSettled([...projectPumps, ...productPumps]);
  };

  /**
   * The rotation settle (ADR 0013 Decision 3's last arm, wired through the
   * surface's `onLeadRetired` door): a Lead retired while a delivery is live
   * can never receive its turn-end ack, so any un-acked `inFlight` batch
   * returns to `queued` as one `mail_requeued` (`reason: "lead-rotated"`).
   * Synchronous by the core's own read-then-append law — every append is one
   * atomic read-then-write on the single JS thread, so the settle is safe
   * from any caller (the surface's off-lane rotate doors and the handoff's
   * in-lane retireLead alike; the handoff arm is a no-op by construction —
   * `settleTurnAndRotate` settles before `completeHandoff` retires).
   * Idempotent: a settled mailbox appends nothing.
   */
  const settleLeadRotation = (slug: string): void => {
    const reg = readProjectRegistration(deps.stateDir, slug);
    if (reg?.lead !== undefined) {
      kickoffSentAgentIds.delete(reg.lead);
      inFlightKickoffAgentIds.delete(reg.lead);
      failedFirstTurnAgentIds.delete(reg.lead);
      pendingHandoffByAgentId.delete(reg.lead);
      inFlightHandoffByAgentId.delete(reg.lead);
      inFlightTopologyRevisionByAgentId.delete(reg.lead);
    }
    const settled = recoverMailbox(slug, "lead-rotated", "lead");
    for (const event of settled) {
      log(`lead-mailbox: rotation of ${slug} requeued ${event.mailIds.length} item(s) — the un-acked delivery returns to queued (lead-rotated)`);
    }
  };

  /**
   * The plugin's own archive markers (v0.6.1, ADR 0057 §4) — see
   * `markPluginArchive`. v0.6.1 review fix: the set PERSISTS at
   * `<stateDir>/plugin-archive-markers.json`, because the daemon can deliver
   * its `agent.archive.after` after a plugin restart — an in-memory set would
   * misread the plugin's own archive as a lost Lead. A marker whose archive
   * call FAILS is cleared (`clearPluginArchive`), so it can never swallow a
   * later genuine outside archive of the same id.
   */
  const pluginArchivedAgentIds = readPluginArchiveMarkers(deps.stateDir);
  const markPluginArchive = (agentId: string): void => {
    const trimmed = typeof agentId === "string" ? agentId.trim() : "";
    if (trimmed === "") return;
    pluginArchivedAgentIds.add(trimmed);
    try {
      markPluginArchiveMarker(deps.stateDir, trimmed);
    } catch (err) {
      log(`lead-mailbox: persisting archive marker failed (${messageOf(err)}) — the in-memory set stands for this lifetime`);
    }
  };
  const clearPluginArchive = (agentId: string): void => {
    const trimmed = typeof agentId === "string" ? agentId.trim() : "";
    if (trimmed === "") return;
    pluginArchivedAgentIds.delete(trimmed);
    try {
      clearPluginArchiveMarker(deps.stateDir, trimmed);
    } catch (err) {
      log(`lead-mailbox: clearing archive marker failed (${messageOf(err)})`);
    }
  };
  const isPluginArchived = (agentId: string): boolean => {
    const trimmed = typeof agentId === "string" ? agentId.trim() : "";
    if (trimmed === "") return false;
    return pluginArchivedAgentIds.has(trimmed) || hasPluginArchiveMarker(deps.stateDir, trimmed);
  };
  const consumePluginArchive = (agentId: string): boolean => {
    const trimmed = typeof agentId === "string" ? agentId.trim() : "";
    if (trimmed === "") return false;
    const inMemory = pluginArchivedAgentIds.delete(trimmed);
    let onDisk = false;
    try {
      onDisk = consumePluginArchiveMarker(deps.stateDir, trimmed);
    } catch (err) {
      log(`lead-mailbox: consuming archive marker failed (${messageOf(err)})`);
    }
    return inMemory || onDisk;
  };

  const refetchBoundedTimeline = async (agentId: string, limit = DEFAULT_TIMELINE_ENTRIES): Promise<readonly unknown[]> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const page = await Promise.race([
        resolveDaemon().agents.ref(agentId).timeline.refetch({ direction: "tail", limit }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Archived seat timeline timed out")), 1000);
        }),
      ]);
      return page.entries ?? [];
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * The lost-Seat door (v0.6.1, ADR 0057 §4; extended ADR 0090):
   * the body behind the shell's `agent.archive.after` registration.
   * Plugin archives (marked beforehand via memory + `plugin-archive-markers.json`)
   * are consumed and skipped. Outside archives classify and snapshot each
   * seat (`product-supervisor`, `lead`, standalone `supervisor`, or `peer`)
   * without auto-popping Supervisors.
   */
  const onAgentArchived = async (input: { agentId: string; wasRunningAtArchive?: boolean }): Promise<void> => {
    const agentId = typeof input.agentId === "string" ? input.agentId.trim() : "";
    if (agentId === "") return;
    if (consumePluginArchive(agentId)) {
      return; // the plugin's own archive — never an Outside archive
    }
    let handledAsSeat = false;

    // 1. Product Supervisor Outside archive
    for (const product of listProductRegistrations(deps.stateDir)) {
      if (product.supervisor !== agentId) continue;
      handledAsSeat = true;
      await productLane(product.slug, async () => {
        try {
          const currentProduct = readProductRegistration(deps.stateDir, product.slug);
          if (currentProduct?.supervisor !== agentId) return;
          kickoffSentAgentIds.delete(agentId);
          inFlightKickoffAgentIds.delete(agentId);
          failedFirstTurnAgentIds.delete(agentId);

          const pMailboxPath = productMailboxPath(deps.stateDir, currentProduct.slug);
          const settled = recoverLeadMailbox(pMailboxPath, "supervisor_lost", "supervisor");
          if (settled.length > 0) {
            emitStateChange(currentProduct.primaryProject, "mailbox_recovered");
            for (const evt of settled) {
              log(`lead-mailbox: Product ${currentProduct.slug}'s supervisor ${agentId} was archived outside the plugin — requeued ${evt.mailIds.length} item(s) (supervisor_lost)`);
            }
          }

          const snap = await fetchArchivedAgentSnapshot(agentId);
          if (deps.usage !== undefined && snap !== undefined) {
            try {
              await deps.usage.flushAgent(snap, { slug: currentProduct.primaryProject });
            } catch (err) {
              log(`lead-mailbox: Product Supervisor usage flush for ${currentProduct.slug} failed (${messageOf(err)})`);
            }
          }

          const timelineEntries = await refetchBoundedTimeline(agentId, DEFAULT_TIMELINE_ENTRIES);
          const primaryReg = readProjectRegistration(deps.stateDir, currentProduct.primaryProject);
          const primaryRoot = primaryReg?.root ?? snap?.cwd ?? "";
          const memberRoots = currentProduct.members
            .map((m) => readProjectRegistration(deps.stateDir, m.slug)?.root)
            .filter((r): r is string => typeof r === "string" && r !== "");
          const productEvents = currentProduct.members.flatMap((m) => {
            const mReg = readProjectRegistration(deps.stateDir, m.slug);
            return projectOwnAndTaskEventsOf(m.slug, mReg?.root);
          });
          const digestEvents = productEvents.filter((evt) => !(evt.event === "git_blocked" && (!("task" in evt) || typeof evt.task !== "string")));
          snapshotSupervisorSubstituteHandover({
            stateDir: deps.stateDir,
            projectSlug: currentProduct.primaryProject,
            root: primaryRoot,
            productSlug: currentProduct.slug,
            digest: renderLedgerDigest(digestEvents),
            tasks: renderOpenTaskEvidence(foldTasks(productEvents)),
            ...(primaryReg !== undefined ? { notebook: readNotebook(projectNotebookPath(deps.stateDir, primaryReg.slug)) } : {}),
            timelineEntries,
            timelineFallback: "(outgoing Product Supervisor was archived)",
            normalizeRoots: memberRoots.length > 0 ? memberRoots : primaryRoot ? [primaryRoot] : [],
            maxBytes: SUPERVISOR_HANDOFF_MAX_BYTES,
          });

          const wasRunning = input.wasRunningAtArchive === true || snap?.status === "running" || snap?.status === "initializing" || settled.length > 0;
          const record = buildRevivableRecordFromSnapshot({
            seatKind: "product-supervisor",
            projectSlug: currentProduct.primaryProject,
            productSlug: currentProduct.slug,
            root: primaryRoot,
            agentId,
            snap,
            wasRunningAtArchive: wasRunning,
            handoverPath: "supervisor-handoff.md",
            workspaceIdFallback: currentProduct.workspaceId ?? primaryReg?.workspaceId ?? null,
          });
          writeRevivableSeat(deps.stateDir, record);

          const { supervisor: _cleared, ...withoutSupervisor } = currentProduct;
          const clearedProduct = writeProductRegistration(deps.stateDir, {
            ...withoutSupervisor,
            updatedAt: new Date().toISOString(),
          });
          clearProductMemberSupervisors(deps.stateDir, clearedProduct, { onLog: log });
          emitStateChange(currentProduct.primaryProject, "registration_written");
        } catch (err) {
          log(`lead-mailbox: Product Supervisor outside-archive recovery of ${product.slug} failed (${messageOf(err)})`);
        }
      });
    }

    // 2. Project Lead Outside archive
    for (const registration of listProjectRegistrations(deps.stateDir)) {
      if (registration.lead !== agentId) continue;
      handledAsSeat = true;
      await projectLane(registration.slug, async () => {
        try {
          const currentReg = readProjectRegistration(deps.stateDir, registration.slug);
          if (currentReg?.lead !== agentId) return;
          const rotation = readRotationState(currentReg.slug);

          kickoffSentAgentIds.delete(agentId);
          inFlightKickoffAgentIds.delete(agentId);
          failedFirstTurnAgentIds.delete(agentId);
          pendingHandoffByAgentId.delete(agentId);
          inFlightHandoffByAgentId.delete(agentId);
          inFlightTopologyRevisionByAgentId.delete(agentId);

          const snap = await fetchArchivedAgentSnapshot(agentId);
          if (deps.usage !== undefined && snap !== undefined) {
            try {
              await deps.usage.flushAgent(snap, { slug: currentReg.slug });
            } catch (err) {
              log(`lead-mailbox: Lead usage flush for ${currentReg.slug} failed (${messageOf(err)})`);
            }
          }
          if (!stillCurrent(currentReg.slug, "lost-Lead recovery")) return;

          // (1) Clear binding immediately so mailbox never routes to dead Lead.
          writeRegistration(currentReg.slug, { root: currentReg.root, lead: null, deliveredTopologyRevision: null });
          // (2) Requeue delivered-but-unacked mail immediately.
          const settled = recoverMailbox(currentReg.slug, "lead_lost", "lead");
          for (const event of settled) {
            log(
              `lead-mailbox: ${currentReg.slug}'s lead ${agentId} was archived outside the plugin — requeued ${event.mailIds.length} item(s) (lead_lost)`,
            );
          }

          if (rotation === "handing_over") {
            clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: currentReg.slug });
            clearLeadAutoReviveGuard(deps.stateDir, currentReg.slug);
            try {
              await deps.settleReleasedSupervisor?.({ slug: currentReg.slug, leadAgentId: agentId });
            } catch (err) {
              log(`lead-mailbox: released-supervisor settle of ${currentReg.slug} deferred (${messageOf(err)}) — the record stands`);
            }
            if (!stillCurrent(currentReg.slug, "lost-Lead handoff completion")) return;
            await completeHandoff(currentReg.slug, currentReg.root, {
              agentId,
              outcome: { kind: "failed" },
              timeline: [],
              fuseReason: "extraction-send-failed",
            });
            return;
          }

          // ("normal" or "rotation_pending")
          const disk = readDiskHandoffFile(currentReg.slug);
          const lastTurnAt = lastLeadTurnAt.get(agentId);
          const fresh = disk?.meta !== undefined && lastTurnAt !== undefined && Date.parse(disk.meta.writtenAt) >= Date.parse(lastTurnAt);
          if (!fresh) {
            const events = projectOwnAndTaskEventsOf(currentReg.slug, currentReg.root);
            const digestEvents = events.filter((evt) => !(evt.event === "git_blocked" && (!("task" in evt) || typeof evt.task !== "string")));
            const entries = await refetchBoundedTimeline(agentId, DEFAULT_TIMELINE_ENTRIES);
            const timeline = extractCleanTimelineText(entries, { maxEntries: DEFAULT_TIMELINE_ENTRIES }) || "(outgoing Lead was archived)";
            if (!stillCurrent(currentReg.slug, "lost-Lead recovery")) return;
            const activeDirective = computeActiveDirectiveForProject(currentReg.slug);
            const priorHandover = readPriorHandoverForLead(currentReg.slug, currentReg.root);
            const body = buildSubstituteHandover({
              digest: renderLedgerDigest(digestEvents),
              notebook: readNotebook(projectNotebookPath(deps.stateDir, currentReg.slug)),
              git: readHandoverGit(currentReg.root),
              tasks: renderOpenTaskEvidence(foldTasks(events)),
              timeline,
              ...(activeDirective !== undefined ? { activeDirective } : {}),
              ...(priorHandover !== undefined ? { priorHandover } : {}),
              maxBytes: LEAD_HANDOFF_MAX_BYTES,
              omitKickoffDuplicates: true,
            });
            mkdirSync(projectStateDir(deps.stateDir, currentReg.slug), { recursive: true });
            writeFileSync(
              join(projectStateDir(deps.stateDir, currentReg.slug), "lead-handoff.md"),
              renderHandoffFile(body, { leadId: agentId, writtenAt: new Date().toISOString() }),
            );
          }
          const priorExtraction = readExtraction(currentReg.slug);
          atomicJson(extractionPath(currentReg.slug), {
            ...(priorExtraction ?? {}),
            leadLostAt: lastTurnAt ?? new Date().toISOString(),
          });

          if (rotation === "normal") {
            const wasRunning = input.wasRunningAtArchive === true || snap?.status === "running" || snap?.status === "initializing" || settled.length > 0;
            const record = buildRevivableRecordFromSnapshot({
              seatKind: "lead",
              projectSlug: currentReg.slug,
              root: currentReg.root,
              agentId,
              snap,
              wasRunningAtArchive: wasRunning,
              handoverPath: "lead-handoff.md",
              workspaceIdFallback: currentReg.workspaceId ?? null,
            });
            writeRevivableSeat(deps.stateDir, record);
          }

          try {
            await deps.settleReleasedSupervisor?.({ slug: currentReg.slug, leadAgentId: agentId });
          } catch (err) {
            log(`lead-mailbox: released-supervisor settle of ${currentReg.slug} deferred (${messageOf(err)}) — the record stands`);
          }
          if (!stillCurrent(currentReg.slug, "lost-Lead recovery")) return;
          emitStateChange(currentReg.slug, "registration_written");

          const queuedLeadCount = readLeadMailbox(mailboxPath(currentReg.slug)).queued.length;
          if (queuedLeadCount === 0) {
            return; // Closed · Revivable — stays closed until Lead mail arrives or Owner clicks Reopen
          }
          if (rotation === "rotation_pending") {
            if (!(await tryBeginPendingHandoff(currentReg.slug))) {
              if (!(await projectPeerInFlight(currentReg.slug))) {
                writeRotationState(currentReg.slug, currentReg.root, { rotationState: "normal", handoffRequestedAt: null });
                await drainLeadMailbox(currentReg.slug);
              }
            }
            return;
          }
          await drainLeadMailbox(currentReg.slug);
        } catch (err) {
          log(`lead-mailbox: lost-lead recovery of ${registration.slug} failed — mail holds queued (${messageOf(err)})`);
        }
      });
    }

    // 3. Standalone Supervisor Outside archive
    if (!handledAsSeat) {
      for (const registration of listProjectRegistrations(deps.stateDir)) {
        if (registration.supervisor !== agentId || supervisorProductOf(registration.slug) !== undefined) continue;
        handledAsSeat = true;
        await projectLane(registration.slug, async () => {
          try {
            const currentReg = readProjectRegistration(deps.stateDir, registration.slug);
            if (currentReg?.supervisor !== agentId) return;
            kickoffSentAgentIds.delete(agentId);
            inFlightKickoffAgentIds.delete(agentId);
            failedFirstTurnAgentIds.delete(agentId);

            const settled = recoverMailbox(currentReg.slug, "supervisor_lost", "supervisor");
            for (const event of settled) {
              log(`lead-mailbox: ${currentReg.slug}'s supervisor ${agentId} was archived outside the plugin — requeued ${event.mailIds.length} item(s) (supervisor_lost)`);
            }

            const snap = await fetchArchivedAgentSnapshot(agentId);
            if (deps.usage !== undefined && snap !== undefined) {
              try {
                await deps.usage.flushAgent(snap, { slug: currentReg.slug });
              } catch (err) {
                log(`lead-mailbox: Supervisor usage flush for ${currentReg.slug} failed (${messageOf(err)})`);
              }
            }

            const timelineEntries = await refetchBoundedTimeline(agentId, DEFAULT_TIMELINE_ENTRIES);
            const events = projectOwnAndTaskEventsOf(currentReg.slug, currentReg.root);
            const digestEvents = events.filter((evt) => !(evt.event === "git_blocked" && (!("task" in evt) || typeof evt.task !== "string")));
            snapshotSupervisorSubstituteHandover({
              stateDir: deps.stateDir,
              projectSlug: currentReg.slug,
              root: currentReg.root,
              digest: renderLedgerDigest(digestEvents),
              tasks: renderOpenTaskEvidence(foldTasks(events)),
              notebook: readNotebook(projectNotebookPath(deps.stateDir, currentReg.slug)),
              timelineEntries,
              timelineFallback: "(outgoing Supervisor was archived)",
              normalizeRoots: [currentReg.root],
              maxBytes: SUPERVISOR_HANDOFF_MAX_BYTES,
            });

            const wasRunning = input.wasRunningAtArchive === true || snap?.status === "running" || snap?.status === "initializing" || settled.length > 0;
            const record = buildRevivableRecordFromSnapshot({
              seatKind: "supervisor",
              projectSlug: currentReg.slug,
              root: currentReg.root,
              agentId,
              snap,
              wasRunningAtArchive: wasRunning,
              handoverPath: "supervisor-handoff.md",
              workspaceIdFallback: currentReg.workspaceId ?? null,
            });
            writeRevivableSeat(deps.stateDir, record);

            writeRegistration(currentReg.slug, { root: currentReg.root, supervisor: null });
          } catch (err) {
            log(`lead-mailbox: Supervisor outside-archive recovery of ${registration.slug} failed (${messageOf(err)})`);
          }
        });
      }
    }

    // 4. Peer Outside archive (serialized inside projectLane; drainLeadMailbox only when leadMailQueued === true)
    if (!handledAsSeat) {
      let peerSlug: string | undefined;
      for (const registration of listProjectRegistrations(deps.stateDir)) {
        const states = readAllPeerWatchdogStates(deps.stateDir, registration.slug);
        if (Object.values(states).some((s) => s.agentId === agentId)) {
          peerSlug = registration.slug;
          break;
        }
      }
      if (peerSlug === undefined) {
        const snap = await fetchArchivedAgentSnapshot(agentId).catch(() => undefined);
        if (typeof snap?.labels?.project === "string" && readProjectRegistration(deps.stateDir, snap.labels.project) !== undefined) {
          peerSlug = snap.labels.project;
        }
      }
      const archivedPeer = peerSlug !== undefined
        ? await projectLane(peerSlug, () => peerWatchdog.onAgentArchived(agentId, { wasRunningAtArchive: input.wasRunningAtArchive }))
        : await peerWatchdog.onAgentArchived(agentId, { wasRunningAtArchive: input.wasRunningAtArchive });
      if (archivedPeer.handled && archivedPeer.slug !== undefined && archivedPeer.leadMailQueued === true) {
        await projectLane(archivedPeer.slug, async () => {
          await drainLeadMailbox(archivedPeer.slug!);
        });
      }
    }
  };

  /**
   * The seat state both a Project reset and Rotate seats drop (ADR 0060): the
   * handoff timers and progress, the in-memory kickoff/handoff flags of the
   * bound Lead and Supervisor, and the persisted rotation fields. Peer handoff
   * state is NOT in it — a reset cancels Peers itself, Rotate never touches
   * them.
   */
  const clearSeatRuntime = (slug: string): void => {
    seatEpochs.set(slug, seatEpochOf(slug) + 1);
    const inProduct = supervisorProductOf(slug) !== undefined;
    if (!inProduct) {
      supervisorHandoff.reset(slug);
      clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: slug });
    }
    clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: slug });
    clearLeadAutoReviveGuard(deps.stateDir, slug);
    writeHandoffProgress(deps.stateDir, slug, null);
    clearHandoffTimer(slug);
    handingOverBySlug.delete(slug);
    extractionOutstandingBySlug.delete(slug);
    const prefix = `${slug}:`;
    for (const key of [...retriedFailedMailIds]) {
      if (key.startsWith(prefix)) retriedFailedMailIds.delete(key);
    }
    const reg = readProjectRegistration(deps.stateDir, slug);
    if (reg?.lead !== undefined) {
      kickoffSentAgentIds.delete(reg.lead);
      inFlightKickoffAgentIds.delete(reg.lead);
      failedFirstTurnAgentIds.delete(reg.lead);
      pendingHandoffByAgentId.delete(reg.lead);
      inFlightHandoffByAgentId.delete(reg.lead);
      inFlightTopologyRevisionByAgentId.delete(reg.lead);
    }
    if (!inProduct && reg?.supervisor !== undefined) {
      kickoffSentAgentIds.delete(reg.supervisor);
      inFlightKickoffAgentIds.delete(reg.supervisor);
      failedFirstTurnAgentIds.delete(reg.supervisor);
    }
    if (reg !== undefined && (reg.rotationState !== undefined || reg.handoffRequestedAt !== undefined || reg.deliveredTopologyRevision !== undefined)) {
      writeRegistration(slug, {
        root: reg.root,
        rotationState: null,
        handoffRequestedAt: null,
        deliveredTopologyRevision: null,
      });
    }
  };

  const resetProjectMailbox = (slug: string): void => {
    clearSeatRuntime(slug);
    peerHandoff.reset(slug);
    emitStateChange(slug, "mailbox_reset");
  };

  /**
   * Rotate seats (ADR 0060): supersedes every in-flight job of the Project
   * (the epoch moves), clears the seat runtime and drops the files that carry
   * the old seats' context — held and un-acked mail, the Lead's handover and
   * extraction record. The Supervisor's records go with `supervisorHandoff.reset`
   * and the Lead's progress with `clearSeatRuntime`. Safe to call again after
   * the retires: the Lead's retire requeues its un-acked batch into the file.
   */
  const rotateProjectMailbox = (slug: string): void => {
    clearSeatRuntime(slug);
    for (const path of [requirementDir(mailboxPath(slug)), mailboxPath(slug), join(projectStateDir(deps.stateDir, slug), "lead-handoff.md"), extractionPath(slug)]) {
      try {
        rmSync(path, { force: true, recursive: path===requirementDir(mailboxPath(slug)) });
      } catch (err) {
        log(`lead-mailbox: could not drop ${path} on rotate (${messageOf(err)})`);
      }
    }
    emitStateChange(slug, "mailbox_rotated");
  };

  const rotateProductSupervisorMailbox = (productSlug: string): void => {
    supervisorHandoff.reset(productSlug);
    clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug });
    const product = readProductRegistration(deps.stateDir, productSlug);
    if (product?.supervisor !== undefined) {
      kickoffSentAgentIds.delete(product.supervisor);
      inFlightKickoffAgentIds.delete(product.supervisor);
      failedFirstTurnAgentIds.delete(product.supervisor);
    }
    for (const path of [
      productMailboxPath(deps.stateDir, productSlug),
      productHandoffPath(deps.stateDir, productSlug),
      productHandoffExtractionPath(deps.stateDir, productSlug),
    ]) {
      try {
        rmSync(path, { force: true });
      } catch (err) {
        log(`lead-mailbox: could not drop ${path} on Product rotate (${messageOf(err)})`);
      }
    }
    if (product !== undefined) {
      emitStateChange(product.primaryProject, "mailbox_rotated");
    }
  };

  const markKickoffSent = (agentId: string): void => {
    if (typeof agentId === "string" && agentId.trim() !== "") {
      kickoffSentAgentIds.add(agentId.trim());
    }
  };

  const hasActiveWork = async (): Promise<boolean> => {
    // Gate work remains active even after its Peer has finished its turn —
    // across EVERY Project's Ledger (v0.0.89), never the root stream alone.
    if (eventStreamsOf().some((events) => tasksWithOpenGate(events).size > 0) || handingOverBySlug.size > 0) return true;
    const projects = listProjectRegistrations(deps.stateDir);
    if (projects.some(project => supervisorHandoff.active(project.slug))) return true;
    if (projects.some(project => { const mailbox = readLeadMailbox(mailboxPath(project.slug)); return mailbox.inFlight !== null || mailbox.supervisorInFlight !== null; })) return true;
    const products = listProductRegistrations(deps.stateDir);
    if (products.some((product) => supervisorHandoff.active(product.slug) || readLeadMailbox(productMailboxPath(deps.stateDir, product.slug)).supervisorInFlight !== null)) return true;
    const live = [...(await liveAgentsById()).values()];
    return projects.some(project => {
      const events = projectEventsOf(project.slug, project.root);
      return projectHasPeerWork(project.slug, events, live);
    });
  };

  const handoff = async (input: HandoffRequest): Promise<HandoffReply> => {
    if (input.seat === "supervisor") {
      const product = supervisorProductOf(input.slug) ?? readProductRegistration(deps.stateDir, input.slug);
      if (product !== undefined) {
        return productLane(product.slug, () => {
          if (input.action !== "cancel" && input.action !== "handover") {
            clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: product.slug });
          }
          return supervisorHandoff.request({ ...input, slug: product.slug });
        });
      }
      return projectLane(input.slug, () => {
        if (input.action !== "cancel" && input.action !== "handover") {
          clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: input.slug });
        }
        return supervisorHandoff.request(input);
      });
    }
    if (input.seat?.startsWith("peer:")) return projectLane(input.slug, async () => { const reg = readProjectRegistration(deps.stateDir, input.slug); if (!reg) return { ok: false, code: "unknown-project", error: "Project not registered" }; const reply = await peerHandoff.handoff(input); if (peerBlockersQueued.delete(input.slug)) await drainLeadMailbox(input.slug); return reply; });
    if ((input.seat ?? "lead") !== "lead") return { ok: false, code: "handoff-seat-unavailable", error: "This seat handoff is not available yet" };
    if (input.action === "handover") {
      const current = progressOf(input.slug); const text = readDiskHandoffText(input.slug) ?? "";
      return { ok: true, progress: current, text, source: current?.handover ?? (text.startsWith("# Plugin-built handover") ? "substitute" : "extracted") };
    }
    return projectLane(input.slug, async () => {
      const reg = readProjectRegistration(deps.stateDir, input.slug);
      if (!reg) return { ok: false, code: "unknown-project", error: "Project not registered" };
      const current = progressOf(input.slug);
      if (input.action === "cancel") {
        // A failed handoff failed at successor creation, after the outgoing Lead was retired — cancelling it
        // abandons the rotation and returns the mailbox to normal; the next delivery ensures a Lead on the
        // restored lane. An in-flight extraction or retire step is never cancellable.
        const failed = current?.state === "failed";
        if (!failed && readRotationState(input.slug) !== "rotation_pending") return { ok: false, code: "handoff-not-scheduled", error: "Only a scheduled or failed handoff can be canceled" };
        if (current?.reason === "provider-change") saveLanes(deps.stateDir, { lead: laneValue(current.fromLane) }, input.slug);
        clearHandoffTimer(input.slug); extractionOutstandingBySlug.delete(input.slug); handingOverBySlug.delete(input.slug);
        writeRotationState(input.slug, reg.root, { rotationState: "normal", handoffRequestedAt: null });
        writeHandoffProgress(deps.stateDir, input.slug, null);
        await drainLeadMailbox(input.slug);
        return { ok: true, progress: null };
      }
      if (input.action === "retry" || (input.action === "replaceNow" && current?.state === "failed")) {
        if (current?.state !== "failed") return { ok: false, code: "handoff-not-failed", error: "Only a failed handoff can be retried" };
        updateProgress(input.slug, { state: "creating-successor", failure: undefined });
        const ensured = await deps.ensureLead({ projectRoot: reg.root }).catch(error => ({ ok: false as const, code: "successor-create-failed", error: messageOf(error) }));
        if (!stillCurrent(input.slug, "handoff retry")) {
          if (ensured.ok) await abandonSupersededLead(input.slug, reg.root);
          return { ok: false, code: "project-rotated", error: "The Project's seats were rotated while this handoff retry was in flight" };
        }
        if (!ensured.ok) updateProgress(input.slug, { state: "failed", failure: ensured.error });
        else {
          clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: input.slug });
          clearLeadAutoReviveGuard(deps.stateDir, input.slug);
          const events = projectEventsOf(input.slug, reg.root);
          pendingHandoffByAgentId.set(ensured.agentId, readExtraction(input.slug)?.kickoff ?? renderSuccessorKickoff({ slug: input.slug, roster: "(no live roster available)", digest: renderLedgerDigest(events), handoffText: readDiskHandoffText(input.slug) ?? "", activeDirective: computeActiveDirectiveForProject(input.slug), stale: false, reason: current.reason }));
          handingOverBySlug.delete(input.slug); writeRotationState(input.slug, reg.root, { rotationState: "normal", handoffRequestedAt: null });
          await drainLeadMailbox(input.slug); updateProgress(input.slug, { state: "done" });
        }
        return { ok: true, progress: progressOf(input.slug) };
      }
      if (input.reason === "provider-change" && current && current.state !== "done") return { ok: false, code: "handoff-in-progress", error: "A handoff is already active; cancel it before choosing a different provider" };
      if (current && !["done", "scheduled"].includes(current.state) && !(input.action === "replaceNow" && current.state === "handing-over")) return { ok: false, code: "handoff-in-progress", error: "A handoff is already active" };
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: input.slug });
      clearLeadAutoReviveGuard(deps.stateDir, input.slug);
      if (!current || current.state === "done") {
        const loaded = loadLanes(deps.stateDir, input.slug); const lane = loaded.ok ? loaded.lanes.lead : "pi/zcode/glm-5.3";
        const toRef = laneRef(input.toLane ?? lane);
        if (input.toAccountSlot) toRef.accountSlot = input.toAccountSlot;
        writeHandoffProgress(deps.stateDir, input.slug, null);
        updateProgress(input.slug, { reason: input.reason ?? "owner", state: "scheduled", fromLane: laneRef(input.fromLane ?? lane), toLane: toRef });
      }
      writeRotationState(input.slug, reg.root, { rotationState: "rotation_pending" });
      if (input.action === "replaceNow") await completeHandoff(input.slug, reg.root, { agentId: reg.lead ?? "", outcome: { kind: "failed" }, timeline: [], fuseReason: "extraction-send-failed" });
      else if (input.quietPoint === true) {
        const peersHolding = await projectPeerInFlight(input.slug);
        const lead = await liveLeadAgent(resolveDaemon(), input.slug).catch(() => undefined);
        if (peersHolding || (lead !== undefined && lead.status !== "error" && !isSeatReadyForMail(lead))) {
          if (peersHolding) {
            const live = await liveAgentsById();
            updateProgress(input.slug, { state: "scheduled", waitingPeers: countWaitingPeers(input.slug, projectStreamOf(input.slug), live) });
          } else {
            updateProgress(input.slug, { state: "scheduled", waitingPeers: undefined });
          }
        } else {
          await beginHandoff(input.slug, reg.root);
        }
      } else if (input.reason === "provider-change" && await projectPeerInFlight(input.slug)) {
        const live = await liveAgentsById(); updateProgress(input.slug, { waitingPeers: countWaitingPeers(input.slug, projectStreamOf(input.slug), live) });
      } else await beginHandoff(input.slug, reg.root);
      return { ok: true, progress: progressOf(input.slug) };
    });
  };

  const createFreshSupervisorFallback = async (input: {
    product?: ProductRegistration;
    projectSlug: string;
    root: string;
    target: { lane: string; provider: string; model: string | null; thinkingOptionId: string | null; providerFamily: string };
    workspaceId?: string;
  }): Promise<{ ok: true; seat: "supervisor"; agentId: string; revived: false; summary: string } | { ok: false; code: string; error: string }> => {
    const daemon = resolveDaemon();
    const lockToken = beginInFlightRevive({
      stateDir: deps.stateDir,
      seat: input.product !== undefined ? "product-supervisor" : "supervisor",
      projectSlug: input.projectSlug,
      ...(input.product !== undefined ? { productSlug: input.product.slug } : {}),
    });
    try {
      const parsed = parseLane(input.target.lane);
      const config = {
        provider: parsed ? `${parsed.provider}/${parsed.model}` : input.target.provider,
        ...(input.target.thinkingOptionId ? { thinkingOptionId: input.target.thinkingOptionId } : {}),
      };
      const labels: Record<string, string> = {
        seat: "supervisor",
        project: input.projectSlug,
        ...(input.product !== undefined ? { product: input.product.slug } : {}),
      };
      const createInput = { config, title: "Supervisor", labels };
      const handle =
        input.workspaceId && daemon.workspaces
          ? await daemon.workspaces.ref(input.workspaceId).agents.create(createInput)
          : await daemon.agents.create({ ...createInput, cwd: input.root });

      if (input.product !== undefined) {
        const latestProduct = readProductRegistration(deps.stateDir, input.product.slug) ?? input.product;
        const written = writeProductRegistration(deps.stateDir, {
          ...latestProduct,
          supervisor: handle.id,
          updatedAt: new Date().toISOString(),
        });
        clearProductMemberSupervisors(deps.stateDir, written, { onLog: log });
        clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: input.product.slug });
      } else {
        writeRegistration(input.projectSlug, { root: input.root, supervisor: handle.id });
        clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: input.projectSlug });
      }
      emitStateChange(input.projectSlug, "registration_written");

      const handoffPath =
        input.product !== undefined
          ? productHandoffPath(deps.stateDir, input.product.slug)
          : join(projectStateDir(deps.stateDir, input.projectSlug), "supervisor-handoff.md");
      let handoverText = "";
      try {
        if (existsSync(handoffPath)) {
          handoverText = parseHandoffFile(readFileSync(handoffPath, "utf8")).body.trim();
        }
      } catch {
        handoverText = "";
      }

      const mbPath =
        input.product !== undefined
          ? productMailboxPath(deps.stateDir, input.product.slug)
          : mailboxPath(input.projectSlug);
      const mail = readLeadMailbox(mbPath);
      const loadedLanes = loadLanes(deps.stateDir, input.projectSlug);
      const normalizedLanes = loadedLanes.ok ? await normalizeLanesWithDaemon(daemon, loadedLanes.lanes).catch(() => loadedLanes.lanes) : undefined;
      const supervisorCap = resolveEffectiveSupervisorStoreReleaseCapability(deps.stateDir, input.projectSlug, input.root);
      const includeDynamicStoreReleaseContract =
        isPiSeat(config.provider, "supervisor", deps.stateDir, input.projectSlug) &&
        supervisorCap.supervisorTier === "full";
      const productTopology = input.product !== undefined ? buildKickoffProductTopology(deps.stateDir, input.product.slug) : undefined;
      const events = projectOwnAndTaskEventsOf(input.projectSlug, input.root);
      const kickoff = buildSeatKickoffPacket({
        role: "supervisor",
        projectSlug: input.projectSlug,
        projectRoot: input.root,
        ledgerEvents: events,
        helperMcps: resolveProjectHelperMcpRoster({
          stateDir: deps.stateDir,
          ...(deps.home ? { userHome: resolveVaultUserHome(deps.home) } : {}),
          projectSlug: input.projectSlug,
          projectRoot: input.root,
          includeApprovalRequiredRepoMcps: true,
        }),
        ...(normalizedLanes !== undefined ? { lanes: normalizedLanes } : {}),
        stateDir: deps.stateDir,
        ...(deps.home !== undefined && deps.home.trim() !== "" ? { paseoHome: deps.home } : {}),
        omitSystemPromptDuplicates: true,
        ...(includeDynamicStoreReleaseContract ? { includeDynamicStoreReleaseContract: true } : {}),
        ...(productTopology !== undefined ? { productTopology } : {}),
      });
      const queuedBatch = mail.supervisorQueued.length > 0 ? renderSupervisorMailBatch(mail.supervisorQueued) : "";
      const sections = [
        kickoff,
        ...(handoverText !== "" ? [`# Supervisor handover\n${handoverText}`] : []),
        ...(queuedBatch !== "" ? [queuedBatch] : []),
      ];
      await daemon.agents.ref(handle.id).send(sections.join("\n\n"));
      kickoffSentAgentIds.add(handle.id);
      failedFirstTurnAgentIds.delete(handle.id);
      inFlightKickoffAgentIds.add(handle.id);
      if (mail.supervisorQueued.length > 0) {
        if (input.product !== undefined) {
          appendMailDelivered(mbPath, {
            to: "supervisor",
            mailIds: mail.supervisorQueued.map((item) => item.mailId),
            toAgentId: handle.id,
          });
          emitStateChange(input.projectSlug, "mail_delivered");
        } else {
          deliverMail(input.projectSlug, {
            to: "supervisor",
            mailIds: mail.supervisorQueued.map((item) => item.mailId),
            toAgentId: handle.id,
          });
        }
      }
      return {
        ok: true,
        seat: "supervisor",
        agentId: handle.id,
        revived: false,
        summary: `Started fresh Supervisor (${handle.id}) with preserved handover.`,
      };
    } catch (err) {
      return { ok: false, code: "supervisor-reopen-failed", error: messageOf(err) };
    } finally {
      endInFlightRevive(lockToken);
    }
  };

  const reopenSeat = async (input: {
    projectRoot?: string;
    project?: string;
    product?: string;
    seat: "supervisor" | "lead";
  }): Promise<
    | { ok: true; seat: "supervisor" | "lead"; agentId: string; revived: boolean; summary: string }
    | { ok: false; code: string; error: string }
  > => {
    const resolveReg = (): ProjectRegistration | undefined => {
      if (typeof input.project === "string" && input.project.trim() !== "") {
        return readProjectRegistration(deps.stateDir, input.project.trim());
      }
      if (typeof input.projectRoot === "string" && input.projectRoot.trim() !== "") {
        const targetRoot = resolve(input.projectRoot.trim());
        const byRoot = listProjectRegistrations(deps.stateDir).find((r) => resolve(r.root) === targetRoot);
        if (byRoot !== undefined) return byRoot;
        const resolved = resolveProject(targetRoot);
        if (resolved.ok) return readProjectRegistration(deps.stateDir, resolved.slug);
      }
      return undefined;
    };

    if (input.seat === "lead") {
      const reg = resolveReg();
      if (reg === undefined) return { ok: false, code: "unknown-project", error: "Project not registered" };
      return projectLane(reg.slug, async () => {
        const currentReg = readProjectRegistration(deps.stateDir, reg.slug);
        if (currentReg === undefined) return { ok: false, code: "unknown-project", error: "Project not registered" };
        const live = await liveLeadAgent(resolveDaemon(), currentReg.slug).catch(() => undefined);
        if (live !== undefined && live.status !== "error") {
          clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: currentReg.slug });
          if (readLeadMailbox(mailboxPath(currentReg.slug)).queued.length > 0) {
            await drainLeadMailbox(currentReg.slug);
          }
          return {
            ok: true,
            seat: "lead",
            agentId: live.id,
            revived: false,
            summary: `Lead ${live.id} is already open for ${currentReg.slug}.`,
          };
        }
        const revivable = readRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: currentReg.slug });
        if (revivable === undefined) {
          return { ok: false, code: "not-revivable", error: `No revivable Lead seat found for project ${currentReg.slug}` };
        }
        const revived = await reopenOrReviveLeadIfNeededUnlocked(currentReg.slug, { bypassGuard: true });
        if (revived !== undefined) {
          if (readLeadMailbox(mailboxPath(currentReg.slug)).queued.length > 0) {
            await drainLeadMailbox(currentReg.slug);
          }
          return {
            ok: true,
            seat: "lead",
            agentId: revived.agentId,
            revived: revived.revived,
            summary: `Reopened Lead (${revived.agentId}) for project ${currentReg.slug}.`,
          };
        }
        if (deps.ensureLead === undefined) {
          return { ok: false, code: "lead-reopen-failed", error: `Unable to revive or recreate Lead for project ${currentReg.slug}` };
        }
        const ensured = await deps.ensureLead({ projectRoot: currentReg.root });
        if (!ensured.ok) return ensured;
        if (readLeadMailbox(mailboxPath(currentReg.slug)).queued.length > 0 || readDiskHandoffText(currentReg.slug) !== undefined) {
          await drainLeadMailbox(currentReg.slug);
        }
        return {
          ok: true,
          seat: "lead",
          agentId: ensured.agentId,
          revived: false,
          summary: `Started fresh Lead (${ensured.agentId}) for project ${currentReg.slug} with preserved handover.`,
        };
      });
    }

    // seat === "supervisor"
    let product =
      typeof input.product === "string" && input.product.trim() !== ""
        ? resolveProductRegistration(deps.stateDir, input.product.trim())
        : undefined;
    let project: ProjectRegistration | undefined;
    if (product === undefined) {
      project = resolveReg();
      if (project !== undefined) {
        product = supervisorProductOf(project.slug);
      } else if (typeof input.product === "string" && input.product.trim() !== "") {
        return { ok: false, code: "unknown-product", error: `Product ${input.product.trim()} is not registered` };
      } else {
        return { ok: false, code: "unknown-project", error: "Project not registered" };
      }
    }

    if (product !== undefined) {
      const targetProduct = product;
      return productLane(targetProduct.slug, async () => {
        const currentProduct = readProductRegistration(deps.stateDir, targetProduct.slug);
        if (currentProduct === undefined) {
          return { ok: false, code: "unknown-product", error: `Product ${targetProduct.slug} is not registered` };
        }
        const primaryReg = readProjectRegistration(deps.stateDir, currentProduct.primaryProject);
        const primaryRoot = primaryReg?.root ?? project?.root ?? "";
        const live = await liveProductSupervisorAgent(resolveDaemon(), currentProduct).catch(() => undefined);
        if (live !== undefined && live.status !== "error") {
          clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: currentProduct.slug });
          await drainProductSupervisorMailbox(currentProduct.slug);
          return {
            ok: true,
            seat: "supervisor",
            agentId: live.id,
            revived: false,
            summary: `Product Supervisor ${live.id} is already open for ${currentProduct.slug}.`,
          };
        }
        const revivable = readRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: currentProduct.slug });
        if (revivable === undefined) {
          return { ok: false, code: "not-revivable", error: `No revivable Product Supervisor found for ${currentProduct.slug}` };
        }
        const target = await resolveTargetLane(currentProduct.primaryProject, "supervisor");
        if (
          target.providerFamily === revivable.providerFamily &&
          deps.reviveBridge !== undefined &&
          revivable.persistence !== null
        ) {
          const labels: Record<string, string> = {
            ...revivable.labels,
            seat: "supervisor",
            project: currentProduct.primaryProject,
            product: currentProduct.slug,
          };
          const attempt = await attemptReviveRecord({
            record: revivable,
            projectSlug: currentProduct.primaryProject,
            productSlug: currentProduct.slug,
            seatKind: "product-supervisor",
            root: primaryRoot || revivable.cwd,
            target,
            labels,
            afterRevive: (agent) => {
              const latestProduct = readProductRegistration(deps.stateDir, currentProduct.slug) ?? currentProduct;
              const writtenProduct = writeProductRegistration(deps.stateDir, {
                ...latestProduct,
                supervisor: agent.id,
                updatedAt: new Date().toISOString(),
              });
              clearProductMemberSupervisors(deps.stateDir, writtenProduct, { onLog: log });
              clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: currentProduct.slug });
              emitStateChange(currentProduct.primaryProject, "registration_written");
            },
          });
          if (attempt.ok) {
            await drainProductSupervisorMailbox(currentProduct.slug);
            return {
              ok: true,
              seat: "supervisor",
              agentId: attempt.agent.id,
              revived: true,
              summary: `Reopened Product Supervisor (${attempt.agent.id}) for ${currentProduct.slug}.`,
            };
          }
          log(`lead-mailbox: Product Supervisor Seat revive failed for ${currentProduct.slug} (${attempt.reason}) — falling back to fresh Supervisor`);
        }
        clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: currentProduct.slug });
        return createFreshSupervisorFallback({
          product: currentProduct,
          projectSlug: currentProduct.primaryProject,
          root: primaryRoot || revivable.cwd,
          target,
          ...((currentProduct.workspaceId ?? primaryReg?.workspaceId ?? revivable.workspaceId) ? { workspaceId: currentProduct.workspaceId ?? primaryReg?.workspaceId ?? revivable.workspaceId ?? undefined } : {}),
        });
      });
    }

    const standaloneProject = project!;
    return projectLane(standaloneProject.slug, async () => {
      const currentReg = readProjectRegistration(deps.stateDir, standaloneProject.slug);
      if (currentReg === undefined) return { ok: false, code: "unknown-project", error: "Project not registered" };
      const live = await liveSupervisorAgent(resolveDaemon(), currentReg.slug).catch(() => undefined);
      if (live !== undefined && live.status !== "error") {
        clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: currentReg.slug });
        await drainSupervisorMailbox(currentReg.slug);
        return {
          ok: true,
          seat: "supervisor",
          agentId: live.id,
          revived: false,
          summary: `Supervisor ${live.id} is already open for ${currentReg.slug}.`,
        };
      }
      const revivable = readRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: currentReg.slug });
      if (revivable === undefined) {
        return { ok: false, code: "not-revivable", error: `No revivable Supervisor found for project ${currentReg.slug}` };
      }
      const target = await resolveTargetLane(currentReg.slug, "supervisor");
      if (
        target.providerFamily === revivable.providerFamily &&
        deps.reviveBridge !== undefined &&
        revivable.persistence !== null
      ) {
        const labels: Record<string, string> = {
          ...revivable.labels,
          seat: "supervisor",
          project: currentReg.slug,
        };
        const attempt = await attemptReviveRecord({
          record: revivable,
          projectSlug: currentReg.slug,
          seatKind: "supervisor",
          root: currentReg.root,
          target,
          labels,
          afterRevive: (agent) => {
            writeRegistration(currentReg.slug, { root: currentReg.root, supervisor: agent.id });
            clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: currentReg.slug });
          },
        });
        if (attempt.ok) {
          await drainSupervisorMailbox(currentReg.slug);
          return {
            ok: true,
            seat: "supervisor",
            agentId: attempt.agent.id,
            revived: true,
            summary: `Reopened Supervisor (${attempt.agent.id}) for ${currentReg.slug}.`,
          };
        }
        log(`lead-mailbox: Supervisor Seat revive failed for ${currentReg.slug} (${attempt.reason}) — falling back to fresh Supervisor`);
      }
      clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: currentReg.slug });
      return createFreshSupervisorFallback({
        projectSlug: currentReg.slug,
        root: currentReg.root,
        target,
        ...((currentReg.workspaceId ?? revivable.workspaceId) ? { workspaceId: currentReg.workspaceId ?? revivable.workspaceId ?? undefined } : {}),
      });
    });
  };

  const runtime: LeadMailRuntime = {
    handoff,
    hasActiveWork,
    hasPendingHandoff: slug => { const id = readProjectRegistration(deps.stateDir, slug)?.lead; return id !== undefined && pendingHandoffByAgentId.has(id); },
    dispatchLead,
    dispatchSupervisor,
    reportSupervisor,
    notifyPeer,
    enqueueLeadMail,
    notifySupervisorSetup,
    pumpProjectLead,
    pumpProjectSupervisor,
    pumpProductSupervisor,
    onLeadTurnEnded,
    startupRecovery,
    pumpAll,
    sweepPeers,
    settleLeadRotation,
    onAgentArchived,
    markPluginArchive,
    clearPluginArchive,
    isPluginArchived,
    checkLeadQuietYieldHint: async (slug: string): Promise<string | null> => {
      try {
        if (readRotationState(slug) === "normal") {
          try {
            await observeRotation(slug);
          } catch {
            // best-effort rotation check never breaks a Spool request
          }
        }
        if (readRotationState(slug) !== "rotation_pending") return null;
        if (await projectPeerInFlight(slug)) return null;
        let mark = handoffMarkTokens("lead");
        try {
          const lead = await liveLeadAgent(resolveDaemon(), slug);
          if (lead !== undefined) {
            const reading = readLeadContextTokens(lead, deps.usagePaths);
            mark = handoffMarkTokens("lead", reading.maxTokens);
          }
        } catch {
          // fall back to LEAD_ROTATE_TOKENS
        }
        return `Note: Lead context crossed the ${mark.toLocaleString("en-US")}-token handoff mark (rotation pending, no Peer in flight). End this turn now without spawning the next Peer — handoff will run immediately while cache is warm and your successor will dispatch the next wave.`;
      } catch {
        return null;
      }
    },
    reopenOrReviveLeadIfNeeded,
    reopenSeat,
    resetProjectMailbox,
    rotateProjectMailbox,
    rotateProductSupervisorMailbox,
    markKickoffSent,
    isSeatStarted: hasSeatReceivedFirstTurn,
    watchdog: peerWatchdog,
    onPeerSessionOpen: (input) => peerWatchdog.onSessionOpen(input),
    stop,
  };
  // v0.6.1 review fix: the archive markers run SYNCHRONOUSLY — the surface
  // sets a marker right before its archive call flies and clears it inside a
  // failure path nobody awaits, so both effects must land before control
  // returns (the markKickoffSent precedent).
  const sync = new Set(["startupRecovery", "settleLeadRotation", "resetProjectMailbox", "rotateProjectMailbox", "rotateProductSupervisorMailbox", "markKickoffSent", "isSeatStarted", "markPluginArchive", "clearPluginArchive", "isPluginArchived", "hasPendingHandoff", "onPeerSessionOpen"]);
  return new Proxy(runtime, { get(target, key, receiver) {
    const value = Reflect.get(target, key, receiver);
    if (typeof value !== "function" || key === "stop") return value;
    if (!sync.has(String(key))) return value.bind(receiver);
    return (...args: unknown[]) => deps.factory.history.runSync(() => value.apply(receiver, args));
  } });
}

// ---- the handoff renderers (ADR 0013 §5 — fixed prose, machine-verified payload) ------------

/**
 * The one bounded Handoff Extraction prompt — fixed sections, fixed ceiling, no
 * new work.
 */
export function renderHandoffExtractionPrompt(slug: string, reason: HandoffProgress["reason"] = "context-mark"): string {
  return [
    `# Lead handoff extraction — project ${slug}`,
    "",
    reason === "context-mark"
      ? `Your context window has crossed the ${LEAD_ROTATE_TOKENS.toLocaleString("en-US")}-token rotation threshold, so this standing Lead seat is rotating: you are being retired, and ${EXTRACTION_LEAD_CLAUSES.freshSuccessorContinues}`
      : `This standing Lead seat is handing off (${reason}). A fresh successor Lead continues the project from your handoff.`,
    "",
    `${EXTRACTION_SHARED_CLAUSES.deliverInFinalMessage} ${EXTRACTION_SHARED_CLAUSES.deliverInOnePiece} The plugin server reads your reply and persists it automatically, capping it at 8 KB. ${EXTRACTION_LEAD_CLAUSES.keepLeanBaton} ${EXTRACTION_LEAD_CLAUSES.neverCopyContractDesc} ${EXTRACTION_LEAD_CLAUSES.recordedInLedger} ${EXTRACTION_LEAD_CLAUSES.neverWritePostMortems} ${EXTRACTION_LEAD_CLAUSES.recordProjectFacts} — ${EXTRACTION_LEAD_CLAUSES.neverCiteMcpTools} ${EXTRACTION_LEAD_CLAUSES.harnessInjectsState} ${EXTRACTION_SHARED_CLAUSES.fiveSectionsIntro}`,
    "",
    "1. Current Wave & In-Flight State",
    "2. Open Questions & Owner Decisions",
    "3. Dead Ends & Failed Approaches",
    "4. Read-First Files — repo-relative path:line only (never file:// URLs)",
    "5. Key Technical Findings & Next Wave Plan",
    "",
    renderExtractionTaggingParagraph(EXTRACTION_LEAD_CLAUSES.taggingSource, EXTRACTION_LEAD_CLAUSES.taggingUnverified),
    "",
    `${EXTRACTION_LEAD_CLAUSES.startNoNewLeadTasks} — ${EXTRACTION_LEAD_CLAUSES.replyOnlyDeliverable} ${EXTRACTION_SHARED_CLAUSES.endTurnDocument}`,
  ].join("\n");
}

/**
 * The successor's three-layer kickoff — roster, digest, and the outgoing
 * Lead's handoff text. `stale` rides one of three notices: the
 * last-known-good notice of an interrupted extraction (ADR 0050); the
 * stale-unknown notice an undated on-disk handover — or a lost Lead's file —
 * carries while its age cannot be read (v0.6.1, ADR 0057 §4); or, since the
 * v0.6.1 hygiene fixes (ADR 0057 §11, spec story 8), the dated notice for a
 * handover the file's own metadata places before the outgoing Lead's last
 * activity.
 */
function renderSuccessorKickoff(input: {
  slug: string;
  roster: string;
  digest: string;
  handoffText: string | null;
  activeDirective?: string | null;
  stale?: boolean;
  staleSource?: "extraction" | "lost-lead" | "dated";
  reason?: HandoffProgress["reason"];
}): string {
  const activeDirective = typeof input.activeDirective === "string" ? input.activeDirective.trim() : "";
  const hasDirectiveInHandoff = (input.handoffText ?? "").includes("## Active Directive");
  return [
    `# Lead handoff — project ${input.slug}`,
    ...(input.stale
      ? [
          input.staleSource === "dated"
            ? "Staleness notice: this handover was written before the outgoing Lead's last activity. Re-read the Ledger and the repository before relying on it; the roster and digest above are the machine-verified truth."
            : input.staleSource === "lost-lead"
              ? "Staleness notice: this handover may predate the lost Lead's last activity — its age is unknown. Re-read the Ledger and the repository before relying on it; the roster and digest above are the machine-verified truth."
              : "Staleness notice: the latest extraction did not complete; the last-known-good handoff is shown below the authoritative live Machine-Verified Active Peer Roster and Ledger State Digest.",
        ]
      : []),
    "",
    `You are the fresh successor Lead of this project, spawned at 0% context after the outgoing Lead handed off (${input.reason ?? "context-mark"}). Three layers of continuity follow — the first two are machine-verified, built by the plugin from the live daemon and the ledger, never from prose:`,
    "",
    "Successor Turn-1 Discipline: Where the Outgoing Lead handoff prose below conflicts with the Machine-Verified Active Peer Roster, Ledger State Digest, or Project notebook above, the machine-verified layers win immediately — do NOT `grep` or `cat` raw `<projectStateDir>/ledger.jsonl` to re-audit settled waves; call `lead_read_ledger({})` if needed, read at most the `Read-First Files` (<= 3 files), and dispatch a read-only `disposition: \"scout\"` Peer when codebase state since the handoff is unclear.",
    "",
    "## Machine-Verified Active Peer Roster",
    "",
    input.roster,
    "",
    "## Ledger State Digest",
    "",
    input.digest,
    ...(activeDirective !== "" && !hasDirectiveInHandoff
      ? ["", "## Active Directive", "", activeDirective]
      : []),
    "",
    "## Outgoing Lead handoff (lead-handoff.md)",
    "",
    input.handoffText !== null && input.handoffText.trim() !== ""
      ? input.handoffText
      : "(the outgoing Lead left no handoff text — rely on the roster and digest above, then read the ledger and reports)",
  ].join("\n");
}

/**
 * The Machine-Verified Active Peer Roster (v0.0.97, ADR 0047 §1.3): active-only
 * detail for the successor's ground truth. Already-accepted Tasks are closed
 * history — one compact count + latest-tail summary line (at most the 5 most
 * recent accepted task IDs), never O(N) per-task rows. Full per-task lines
 * (fold status, bound agent + live daemon status, the Task worktree path and
 * branch, and the latest Attempt / Verdict / Report — the `taskWorktree*` and
 * `agentTaskIndex` precedents) are rendered strictly for unaccepted Tasks.
 * Since ADR 0053 §3 each active row also carries the epoch's effective Peer
 * disposition — read from the latest `contract_set`, `engineer` when the
 * field predates the Contract or was omitted.
 */
function renderPeerRoster(input: {
  stateDir: string;
  slug: string;
  tasks: readonly TaskView[];
  agents: ReadonlyMap<string, string>;
  live: ReadonlyMap<string, SurfaceAgentSnapshot>;
  events?: readonly LedgerEvent[];
}): string {
  if (input.tasks.length === 0) return "(no tasks in the project's ledger — a clean slate)";
  const acceptedTasks = input.tasks.filter((task) => task.accepted || task.status === "accepted");
  // v0.5.0 (ADR 0054 §5, ticket 05): a clean retirement is closed history too —
  // one collapsed line, never an active row.
  const closedTasks = input.tasks.filter((task) => task.status === "closed");
  const activeTasks = input.tasks.filter((task) => !(task.accepted || task.status === "accepted" || task.status === "closed"));
  const lines: string[] = [];
  if (acceptedTasks.length > 0) {
    lines.push(
      `- accepted tasks (${acceptedTasks.length}): ${acceptedTasks.slice(-5).map((t) => t.task).join(", ")}${acceptedTasks.length > 5 ? ` (latest 5 of ${acceptedTasks.length})` : ""}`,
    );
  }
  if (closedTasks.length > 0) {
    lines.push(
      `- closed tasks (${closedTasks.length}): ${closedTasks.slice(-5).map((t) => t.task).join(", ")}${closedTasks.length > 5 ? ` (latest 5 of ${closedTasks.length})` : ""}`,
    );
  }
  if (activeTasks.length === 0) {
    lines.push("- active unaccepted tasks: none");
    return lines.join("\n");
  }
  for (const task of activeTasks) {
    const agentId = input.agents.get(task.task);
    const liveStatus = agentId === undefined ? null : (input.live.get(agentId)?.status ?? "(not live on the daemon)");
    const latest = task.attempts.at(-1);
    const epochContract = input.events?.findLast(
      (evt): evt is Extract<LedgerEvent, { event: "contract_set" }> => evt.event === "contract_set" && evt.task === task.task,
    );
    const disposition = epochContract?.disposition ?? "engineer";
    lines.push(
      [
        `- task ${task.task}: status ${task.status}`,
        `disposition ${disposition}`,
        agentId === undefined ? "agent (none bound)" : `agent ${agentId} (live: ${liveStatus})`,
        `worktree ${taskWorktreePath(input.stateDir, input.slug, task.task)} (branch ${taskWorktreeBranch(task.task)})`,
        latest === undefined ? "no attempt yet" : `latest attempt #${latest.n} (verdict: ${latest.verdict ?? "none yet"})`,
        `report: ${latest?.report ?? "none"}`,
      ].join(" · "),
    );
  }
  return lines.join("\n");
}

/** How many ledger lines ride the digest — orientation, not a mirror (the ledger stays on disk). */
export const LEDGER_DIGEST_LINES = 15;
export const LEDGER_DIGEST_LINE_MAX_CHARS = 160;
export const LEDGER_DIGEST_MAX_BYTES = 2048;
export const LEDGER_DIGEST_EXCLUDED_EVENTS: ReadonlySet<string> = new Set([
  "meter_written",
  "gate_queued",
  "gate_started",
  "report_written",
  "claim_reported",
  "permit_allowed",
  "ledger_schema",
]);

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === "") return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "…";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const limit = Math.max(0, maxBytes - suffixBytes);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > limit) break;
    out += ch;
    used += chBytes;
  }
  return maxBytes >= suffixBytes ? `${out}${suffix}` : out;
}

/** The Ledger State Digest: the Project's event census plus the most recent meaningful lines. */
export function renderLedgerDigest(events: readonly LedgerEvent[]): string {
  if (events.length === 0) return "(the project's ledger is empty)";
  const counts = new Map<string, number>();
  for (const evt of events) counts.set(evt.event, (counts.get(evt.event) ?? 0) + 1);
  const census = [...counts.entries()].sort().map(([name, count]) => `${name}×${count}`).join(", ");
  const header = `${events.length} ledger line(s) under <projectStateDir>/ledger.jsonl: ${census}`;
  const headerBytes = Buffer.byteLength(header, "utf8");
  if (headerBytes >= LEDGER_DIGEST_MAX_BYTES) {
    return truncateUtf8Bytes(header, LEDGER_DIGEST_MAX_BYTES);
  }
  const meaningful = events.filter((evt) => !LEDGER_DIGEST_EXCLUDED_EVENTS.has(evt.event));
  const source = meaningful.length > 0 ? meaningful : events;
  const tail = source.slice(-LEDGER_DIGEST_LINES).map((evt) => {
    const task = "task" in evt && typeof evt.task === "string" && evt.task.trim() !== "" ? evt.task.trim() : undefined;
    const raw = `seq ${evt.seq}${task ? ` [${task}]` : ""} — ${renderLedgerLine(evt)}`.replace(/\s+/g, " ").trim();
    return raw.length <= LEDGER_DIGEST_LINE_MAX_CHARS
      ? raw
      : `${raw.slice(0, Math.max(0, LEDGER_DIGEST_LINE_MAX_CHARS - 1))}…`;
  });
  const kept: string[] = [];
  let usedBytes = headerBytes;
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const line = tail[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (usedBytes + 1 + lineBytes > LEDGER_DIGEST_MAX_BYTES) break;
    kept.push(line);
    usedBytes += 1 + lineBytes;
  }
  if (kept.length === 0 && tail.length > 0) {
    const remaining = LEDGER_DIGEST_MAX_BYTES - headerBytes - 1;
    if (remaining > 0) kept.push(truncateUtf8Bytes(tail[tail.length - 1]!, remaining));
  }
  kept.reverse();
  return [header, ...kept].join("\n");
}

/**
 * The task → agent binding for the Machine-Verified Active Peer Roster
 * (v0.0.28, ADR 0018 §1): for each unaccepted Task in the Project's current
 * Contract epoch, resolves the bound working Agent in priority order:
 *   1. Live Daemon Worktree / Label Match: any live non-archived daemon agent
 *      (excluding supervisor / lead seats) whose cwd sits at or inside
 *      taskWorktreePath(stateDir, slug, task.task) or whose labels bind
 *      { task: task.task } (and labels.project === undefined || labels.project === slug).
 *   2. Correlation token Registry Match: the latest correlation record in
 *      readCorrelations(stateDir) for { role: "agent", projectSlug: slug, task: task.task }
 *      carrying a non-empty agentId within the current Contract epoch.
 *   3. Ledger Event Match: the latest gate_queued, claim_reported, peer_asked,
 *      meter_written, or repoke_dispatched event in the Task's current Contract
 *      epoch carrying a non-empty agent identifier.
 */
export function agentOfTask(
  events: readonly LedgerEvent[],
  context?: {
    stateDir: string;
    slug: string;
    tasks: readonly TaskView[];
    live: ReadonlyMap<string, SurfaceAgentSnapshot>;
  },
): Map<string, string> {
  const ledgerAgents = new Map<string, string>();
  const latestContractSetByTask = new Map<string, Extract<LedgerEvent, { event: "contract_set" }>>();
  const contractSetCountByTask = new Map<string, number>();
  for (const evt of events) {
    if (evt.event === "contract_set") {
      ledgerAgents.delete(evt.task);
      latestContractSetByTask.set(evt.task, evt);
      contractSetCountByTask.set(evt.task, (contractSetCountByTask.get(evt.task) ?? 0) + 1);
      continue;
    }
    if (evt.event !== "gate_queued" && evt.event !== "claim_reported" && evt.event !== "peer_asked" && evt.event !== "meter_written" && evt.event !== "repoke_dispatched") continue;
    if (typeof evt.agent === "string" && evt.agent !== "") ledgerAgents.set(evt.task, evt.agent);
  }
  if (context === undefined) return ledgerAgents;

  const { stateDir, slug, tasks, live } = context;
  const correlations = readCorrelations(stateDir);
  const livePeers = [...live.values()].filter((agent) => {
    if (agent.archivedAt !== null) return false;
    const seatLabel = agent.labels?.seat;
    if (seatLabel === "supervisor" || seatLabel === "lead") return false;
    const inferredRole = inferRoleFromProviderId(agent.provider);
    if (inferredRole === "supervisor" || inferredRole === "lead") return false;
    return true;
  });

  const index = new Map<string, string>(ledgerAgents);
  for (const task of tasks) {
    if (task.accepted || task.status === "accepted") continue;
    const matchedLive = boundTaskPeers({ stateDir, slug, task: task.task, events, live: livePeers })[0]?.id;
    if (matchedLive !== undefined) {
      index.set(task.task, matchedLive);
      continue;
    }

    const latestContractSet = latestContractSetByTask.get(task.task);
    const contractSetCount = contractSetCountByTask.get(task.task) ?? 0;
    const contractEpochMs = latestContractSet !== undefined ? Date.parse(latestContractSet.ts) : Number.NaN;
    let matchedCorr: string | undefined;
    for (const rec of correlations) {
      if (rec.role !== "agent" || rec.projectSlug !== slug || rec.task !== task.task) continue;
      if (typeof rec.agentId !== "string" || rec.agentId.trim() === "") continue;
      if (latestContractSet !== undefined) {
        const recMs = Date.parse(rec.issuedAt);
        if ((contractSetCount > 1 || rec.issuedAt < latestContractSet.ts) && Number.isFinite(contractEpochMs) && Number.isFinite(recMs)) {
          if (recMs < contractEpochMs) continue;
        }
      }
      matchedCorr = rec.agentId.trim();
    }
    if (matchedCorr !== undefined) {
      index.set(task.task, matchedCorr);
      continue;
    }
  }
  return index;
}

/** The timeline's last assistant text — the handoff-file fallback's source. */
function lastAssistantText(timeline: readonly { type: string; text?: string }[] = [], role: "lead" | "supervisor" = "lead"): string | null {
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const item = timeline[i]!;
    if (item.type === "assistant_message") return validHandoffText(item.text, { role }) ? item.text : null;
  }
  return null;
}

/** The last workspace a task's contract named — the owning-Project resolution, straight from the ledger. */
function contractWorkspaceOf(events: readonly LedgerEvent[], task: string): string | undefined {
  let workspace: string | undefined;
  for (const evt of events) {
    if (evt.event === "contract_set" && evt.task === task) workspace = evt.workspace;
  }
  return workspace;
}


/** One queued batch as the single prompt the Lead receives — every waiting item, in enqueue order. */
function renderMailPrompt(items: readonly LeadMailItem[]): string {
  const lines: string[] = [`# Lead mailbox — ${items.length} item${items.length === 1 ? "" : "s"}`, ""];
  for (const [index, item] of items.entries()) {
    lines.push(`${index + 1}. ${item.kind} from ${item.from}${item.task === undefined ? "" : ` (task ${item.task})`}`);
    lines.push(item.text);
  }
  return lines.join("\n");
}

/** One queued batch as the single prompt the Supervisor receives — every waiting item, in enqueue order. */
export function renderSupervisorMailBatch(items: readonly LeadMailItem[]): string {
  const lines: string[] = [`# Supervisor mailbox — ${items.length} item${items.length === 1 ? "" : "s"}`, ""];
  for (const [index, item] of items.entries()) {
    const projectTag = (item.fromProject === undefined ? "" : ` [${item.fromProject}]`) +
      (item.reportOutcome===undefined ? "" : ` [${item.reportOutcome}${item.dispatchId?" "+item.dispatchId:""}]`);
    lines.push(`${index + 1}. ${item.kind} from ${item.from}${projectTag}${item.task === undefined ? "" : ` (task ${item.task})`}`);
    lines.push(item.text);
  }
  return lines.join("\n");
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
