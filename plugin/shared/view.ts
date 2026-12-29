import { HandoffProgressSchema, LaneRefSchema } from "./handoff.ts";
/**
 * The Factory surface's view vocabulary (v0.0.13, ADR 0009 §2) — the one
 * shape the client renders and the server folds. Plain JSON only: `shared/`
 * may be imported by both bundles, so it names no SDK surface beyond zod and
 * no node built-in. The `version` literal is the snapshot's compatibility
 * contract — a client that sees a version it does not know says so, never
 * guesses. The server-side fold (ledger → view) lives in
 * plugin/server/view.ts; this file is the wire shape alone.
 */
import { z } from "zod";

/** Bump when the shape changes in a way an older client cannot render. */
export const FACTORY_VIEW_VERSION = 5 as const;

/** The five model-bearing roles — mirrors src/lanes.ts (kept by test/lanes.test.ts). */
export const LaneNameSchema = z.enum(["supervisor", "lead", "worker", "watch", "freshEyes"]);
export type LaneName = z.infer<typeof LaneNameSchema>;

export const LanesSchema = z.object({
  supervisor: z.string(),
  lead: z.string(),
  worker: z.string(),
  watch: z.string(),
  freshEyes: z.string(),
});
export type Lanes = z.infer<typeof LanesSchema>;

/** A partial lane table — the batch save's payload (`factory.lanes.setBatch`). */
export const LanesUpdateSchema = z.object({
  supervisor: z.string().optional(),
  lead: z.string().optional(),
  worker: z.string().optional(),
  watch: z.string().optional(),
  freshEyes: z.string().optional(),
});
export type LanesUpdate = z.infer<typeof LanesUpdateSchema>;

/** The five SLP Peer dispositions allowed in `dispositionLanes` (Item #5A). */
export const PeerDispositionSchema = z.enum(["engineer", "designer", "architect", "reviewer", "scout"]);
export type PeerDispositionView = z.infer<typeof PeerDispositionSchema>;

/** Optional per-disposition worker lane overrides (`lanes.json → dispositionLanes`). */
export const DispositionLanesSchema = z.object({
  engineer: z.string().optional(),
  designer: z.string().optional(),
  architect: z.string().optional(),
  reviewer: z.string().optional(),
  scout: z.string().optional(),
});
export type DispositionLanesView = z.infer<typeof DispositionLanesSchema>;

/**
 * One Owner-authored `Lane profile` as the Lane Profiles bar reads it
 * (v0.0.38, ADR 0026 §2) — a named 5-lane preset persisted in
 * `<stateDir>/profiles.json`, always whole (Copy-on-Apply), never a live
 * pointer into a Project's `lanes.json`.
 */
export const QuotaFallbackModeSchema = z.enum(["off", "sticky", "priority"]);
export type QuotaFallbackMode = z.infer<typeof QuotaFallbackModeSchema>;

export const QuotaFallbackRoleSchema = z.enum(["worker", "lead", "supervisor"]);
export type QuotaFallbackRole = z.infer<typeof QuotaFallbackRoleSchema>;

export const QuotaGuardSchema = z.object({
  fiveHourMinPct: z.number().finite().min(0).max(99).optional(),
  weeklyMinPct: z.number().finite().min(0).max(99).optional(),
  bucketMinPct: z.number().finite().min(0).max(99).optional(),
});
export type QuotaGuardView = z.infer<typeof QuotaGuardSchema>;

export const QuotaFallbackStepSchema = z.object({
  id: z.string(),
  lane: z.string(),
  account: z.string().optional(),
  guard: QuotaGuardSchema.optional(),
});
export type QuotaFallbackStepView = z.infer<typeof QuotaFallbackStepSchema>;

export const QuotaHandoffPolicySchema = z.object({
  applyOnSpawnAndHandoff: z.boolean(),
  proactiveHandoff: z.boolean(),
  reactiveFallbackOn429: z.boolean(),
});

export const ProjectQuotaFallbackConfigSchema = z.object({
  version: z.literal(1),
  mode: QuotaFallbackModeSchema,
  returnMinPct: z.number().finite().min(1).max(100),
  policy: QuotaHandoffPolicySchema,
  roles: z.object({
    worker: z.object({ chain: z.array(QuotaFallbackStepSchema) }),
    lead: z.object({ chain: z.array(QuotaFallbackStepSchema) }),
    supervisor: z.object({ chain: z.array(QuotaFallbackStepSchema) }),
  }),
});
export type ProjectQuotaFallbackConfigView = z.infer<typeof ProjectQuotaFallbackConfigSchema>;

export const QuotaStepStatusViewSchema = z.object({
  stepId: z.string(),
  status: z.enum(["ok", "low", "cooldown", "unknown", "always"]),
  fiveHourRemainingPct: z.number().nullable().optional(),
  fiveHourResetsAt: z.string().nullable().optional(),
  weeklyRemainingPct: z.number().nullable().optional(),
  weeklyResetsAt: z.string().nullable().optional(),
  bucketRemainingPct: z.number().nullable().optional(),
  bucketResetsAt: z.string().nullable().optional(),
  bucketLabel: z.string().nullable().optional(),
  cooldownUntil: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
});
export type QuotaStepStatusView = z.infer<typeof QuotaStepStatusViewSchema>;

export const ProjectQuotaFallbackViewSchema = z.object({
  agentSwitchLinked: z.boolean().optional(),
  config: ProjectQuotaFallbackConfigSchema,
  activeStepByRole: z.object({
    worker: z.string().optional(),
    lead: z.string().optional(),
    supervisor: z.string().optional(),
  }),
  stepStatusByRole: z.object({
    worker: z.array(QuotaStepStatusViewSchema),
    lead: z.array(QuotaStepStatusViewSchema),
    supervisor: z.array(QuotaStepStatusViewSchema),
  }),
  allExhaustedByRole: z.object({
    worker: z.boolean(),
    lead: z.boolean(),
    supervisor: z.boolean(),
  }),
  earliestResetAtByRole: z.object({
    worker: z.string().nullable(),
    lead: z.string().nullable(),
    supervisor: z.string().nullable(),
  }),
  lastQuotaRefreshAt: z.string().nullable(),
});
export type ProjectQuotaFallbackView = z.infer<typeof ProjectQuotaFallbackViewSchema>;

export const CodexAccountQuotaViewSchema = z.object({
  status: z.enum(["available", "unavailable", "not_fetched"]),
  fiveHourRemainingPct: z.number().nullable(),
  fiveHourResetsAt: z.string().nullable(),
  weeklyRemainingPct: z.number().nullable(),
  weeklyResetsAt: z.string().nullable(),
  fetchedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type CodexAccountQuotaView = z.infer<typeof CodexAccountQuotaViewSchema>;

export const AgentSwitchViewSchema = z.object({
  profiles: z.array(z.object({
    id: z.string(), alias: z.string(), email: z.string().nullable(),
    plan: z.string().nullable(), expiresAt: z.number(),
  })),
  projects: z.array(z.object({ slug: z.string(), name: z.string(), profileId: z.string().nullable() })),
  skipped: z.number(),
  unavailable: z.boolean(),
});
export type AgentSwitchView = z.infer<typeof AgentSwitchViewSchema>;

export const CodexAccountViewSchema = z.object({
  id: z.string(),
  label: z.string(),
  email: z.string().nullable(),
  plan: z.string().nullable(),
  hasAuth: z.boolean(),
  codexHome: z.string(),
  quota: CodexAccountQuotaViewSchema.nullable(),
});
export type CodexAccountView = z.infer<typeof CodexAccountViewSchema>;

export const LaneProfileViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  lanes: LanesSchema,
  dispositionLanes: DispositionLanesSchema.optional(),
  dispositionFallbackToWorker: z.boolean().optional(),
  quotaFallback: ProjectQuotaFallbackConfigSchema.optional(),
  hasQuotaFallback: z.boolean().optional(),
  updatedAt: z.string(),
});
export type LaneProfileView = z.infer<typeof LaneProfileViewSchema>;

/** The task counts the fold derives — the poll cadence and the headline read them; no Task list rides the view (ADR 0056). */
export const KpisSchema = z.object({
  needsHuman: z.number().int(),
  running: z.number().int(),
  readyToAccept: z.number().int(),
  accepted: z.number().int(),
  totalCostUsd: z.number(),
  totalTokens: z.number().int(),
});
export type Kpis = z.infer<typeof KpisSchema>;

/** One Watch pass as the detail modal reads it (record-only, always shown). */
const WatchAttemptSchema = z.object({
  outcome: z.string(),
  model: z.string(),
  error: z.string().nullable(),
  maxProbability: z.number().nullable(),
  answers: z.record(z.string(), z.number().nullable()).nullable(),
});

/** One Fresh-eyes pass as the detail modal reads it (advisory, green only). */
const EyeAttemptSchema = z.object({
  outcome: z.string(),
  model: z.string(),
  finding: z.string(),
});

/** One rung of the Attempt Ladder (#1 → #2 → #3). */
export const AttemptViewSchema = z.object({
  n: z.number().int(),
  /** The attempt's latest gate verdict; null while the attempt is still open. */
  verdict: z.enum(["red", "green"]).nullable(),
  /** True between claim and report — the run is in flight. */
  reviewState: z.enum(["off", "pending", "incomplete", "clear", "concern", "failed"]).optional(),
  ownerEligible: z.boolean().optional(),
  leadEligible: z.boolean().optional(),
  open: z.boolean(),
  exit: z.number().int().nullable(),
  note: z.string().nullable(),
  sha: z.string().nullable(),
  /** A respawn_dispatched landed since the previous attempt — the ↻ badge. */
  respawned: z.boolean(),
  /** The Peer agent id that produced this attempt, when recorded on the claim or run events. */
  agentId: z.string().nullable().optional(),
  /** The gate log / report file names in the stateDir, when they exist. */
  gateLog: z.string().nullable(),
  report: z.string().nullable(),
  /** The claim's ts — the swimlane segment's start anchor. */
  claimedAt: z.string().nullable(),
  /** The verdict's ts — the swimlane segment's end anchor. */
  verdictAt: z.string().nullable(),
  watch: WatchAttemptSchema.nullable(),
  eye: EyeAttemptSchema.nullable(),
});
export type AttemptView = z.infer<typeof AttemptViewSchema>;

/**
 * A task's verification-line status — the fold's own state machine over the
 * ledger, so filter chips and KPI tiles agree by construction:
 * - `accepted` — an attempt_accepted exists (the task is closed).
 * - `closed` — a task_closed exists (v0.5.0, ADR 0054 §5): retired without
 *   acceptance; terminal beside `accepted` and counted in no open/running/
 *   attention tile.
 * - `needs-human` — the latest state marker is a needs_human (a later gate
 *   verdict or acceptance displaces it: an Owner answer wakes the task).
 * - `running` — an attempt is open, or a spawn landed with no verdict since.
 * - `ready-to-accept` — the latest verdict is green and unaccepted.
 * - `red` — the latest verdict is red and unaccepted.
 * - `waiting` — contracted, never run (no attempt and no spawn yet).
 */
export const TaskStatusSchema = z.enum(["merge-blocked", "accepted", "closed", "needs-human", "running", "ready-to-accept", "red", "waiting"]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskViewSchema = z.object({
  task: z.string(),
  workspace: z.string(),
  description: z.string().nullable(),
  status: TaskStatusSchema,
  ownerEligible: z.boolean().optional(),
  leadEligible: z.boolean().optional(),
  pendingLanding: z.boolean().optional(),
  landingNote: z.string().optional(),
  accepted: z.boolean(),
  acceptedBy: z.string().nullable(),
  /** The clean retirement's own facts (v0.5.0, ADR 0054 §5) — present exactly when `status` is `closed`. */
  closed: z.object({ seq: z.number().int(), at: z.string(), reason: z.string(), by: z.string() }).optional(),
  /** Accepted evidence wins over any later anomalous Attempt. */
  currentAttempt: z.number().optional(),
  verdict: z.enum(["green", "red"]).optional(),
  /** The latest meter/spawn provider string, when a run ever named one. */
  lane: z.string().nullable(),
  /** The latest Peer agent id bound to this task in its current Contract epoch, when known. */
  agentId: z.string().nullable().optional(),
  /** The cost cell's honest states — the Cost read's own law, never a fabricated zero. */
  costState: z.enum(["none", "metered", "subscription", "absent"]),
  costUsd: z.number().nullable(),
  totalTokens: z.number().int().optional(),
  /**
   * The usage rollup's model name for this task (v0.0.87, ADR 0043 §4) — the
   * most recently updated session's model, set even when historical runs
   * landed no `meter_written` line. Unset when the rollup knows nothing.
   */
  usageModel: z.string().nullable().optional(),
  needsHumanReason: z.string().nullable(),
  /** The Peer's SLP disposition from the Contract (ADR 0053 §3); `engineer` when the Contract names none. */
  disposition: z.enum(["engineer", "designer", "architect", "reviewer", "scout"]).optional(),
  /** Choke counts for the Evidence Pills: allowed / denied / git blocks. */
  choke: z.object({ allowed: z.number().int(), denied: z.number().int(), blocked: z.number().int() }),
  attempts: z.array(AttemptViewSchema),
  lastSeq: z.number().int(),
});
export type TaskView = z.infer<typeof TaskViewSchema>;

/** The model chip's resolved lane and the role-specific layer it inherits. */
export const ScopedLaneRefSchema = LaneRefSchema.extend({
  scope: z.enum(["project", "machine"]),
  sharedByProduct: z.boolean().optional(),
});
export type ScopedLaneRef = z.infer<typeof ScopedLaneRefSchema>;
export const SeatAllowedActionSchema = z.enum(["switch-model", "hand-off-now", "replace-now", "cancel", "retry", "view-handover", "adopt", "reopen"]);
export type SeatAllowedAction = z.infer<typeof SeatAllowedActionSchema>;
export const SeatContextSchema = z.object({ state: z.enum(["used", "unknown"]), usedTokens: z.number().nullable(), markTokens: z.number(), label: z.string(), fraction: z.number().nullable() });
const SeatFields = {
  lane: ScopedLaneRefSchema,
  pendingLane: ScopedLaneRefSchema.nullable(),
  markTokens: z.number(),
  handoff: HandoffProgressSchema.nullable(),
  allowedActions: z.array(SeatAllowedActionSchema),
};
export const PanelProfileSchema = z.object({ active: LaneProfileViewSchema.nullable(), list: z.array(LaneProfileViewSchema), modified: z.boolean() });
export type PanelProfile = z.infer<typeof PanelProfileSchema>;

/** One live daemon agent, as the Seat Graph renders it. */
export const AgentViewSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  status: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  thinking: z.string().nullable().optional(),
  /** The labels.seat the agent carries — "supervisor" / "lead" for the standing seats. */
  seat: z.string().nullable(),
  /** The factory task this agent is bound to (a ledger claim/spawn/meter named it), when any. */
  task: z.string().nullable(),
  /** The seat sensor's occupancy and daemon-reported window; null means unknown. */
  contextUsedTokens: z.number().nullable().optional(),
  contextMaxTokens: z.number().nullable().optional(),
  markTokens: z.number().optional(),
  /**
   * The Lead rotation state machine's durable state as `project.json` records
   * it (v0.0.20, ADR 0013 §5) — Lead-only; unset when unrecorded (absent
   * reads as "normal").
   */
  rotationState: z.enum(["normal", "rotation_pending", "handing_over"]).optional(),
  handoffProgress: HandoffProgressSchema.nullable().optional(),
  lane: ScopedLaneRefSchema.optional(),
  pendingLane: ScopedLaneRefSchema.nullable().optional(),
  handoverAvailable: z.boolean().optional(),
  /** How many mail items wait queued in the Project's `mailbox.jsonl` fold — Lead-only. */
  queuedMailCount: z.number().optional(),
  requiresAttention: z.boolean().nullable(),
  /** Why the daemon flags the agent for attention (`permission`, `error`, `finished`, …) — the panel reads `permission` as a stuck seat. */
  attentionReason: z.string().nullable().optional(),
  /** The daemon's last error line for the agent, when it reported one. */
  lastError: z.string().nullable().optional(),
  /** Running background shells/monitors reported by the daemon (>=0.16.0); absent when unreported. */
  backgroundWorkCount: z.number().int().nonnegative().optional(),
  /** Codex account slot id when running on an isolated account pool slot. */
  accountSlot: z.string().nullable().optional(),
  cwd: z.string().nullable(),
});
export type AgentView = z.infer<typeof AgentViewSchema>;

/** One discovered Project (v0.0.14, ADR 0010 §1; v0.0.35, ADR 0024) — the canonical slug and its root, plus optional missingRoot flag. */
export const ProjectViewSchema = z.object({
  slug: z.string(),
  root: z.string(),
  name: z.string().optional(),
  commonDir: z.string().optional(),
  missingRoot: z.boolean().optional(),
  supervisorId: z.string().nullable().optional(),
  leadId: z.string().nullable().optional(),
  /** The Project's Ledger could not be opened for the snapshot (v0.0.89) — its stream renders empty; additive, older clients ignore it. */
  ledgerError: z.string().optional(),
});
export type ProjectView = z.infer<typeof ProjectViewSchema>;
export type ProjectInfo = ProjectView;

/** One thinking option a provider model advertises. */
export const ThinkingOptionViewSchema = z.object({
  id: z.string(),
  label: z.string().nullable().optional(),
});
export type ThinkingOptionView = z.infer<typeof ThinkingOptionViewSchema>;

/** One model entry advertised by a provider. */
export const ProviderModelViewSchema = z.object({
  id: z.string(),
  label: z.string().nullable(),
  thinkingOptions: z.array(ThinkingOptionViewSchema).nullable().optional(),
  defaultThinkingOptionId: z.string().nullable().optional(),
});
export type ProviderModelView = z.infer<typeof ProviderModelViewSchema>;

/** One provider family the lane picker lists. */
export const ProviderViewSchema = z.object({
  provider: z.string(),
  available: z.boolean(),
  models: z.array(ProviderModelViewSchema).nullable(),
});
export type ProviderView = z.infer<typeof ProviderViewSchema>;

/**
 * One companion plugin's lifecycle state as the daemon reports it (v0.0.17,
 * ADR 0012 §2) — `not_installed` is the fold's own default for a catalog
 * entry the daemon's plugin list does not carry (or cannot be asked for).
 */
export const CompanionStatusSchema = z.enum(["not_installed", "running", "disabled", "failed"]);
export type CompanionStatus = z.infer<typeof CompanionStatusSchema>;

/** How a companion was installed — the daemon's install identity kind. */
export const CompanionInstallKindSchema = z.enum(["git", "directory", "npm"]);
export type CompanionInstallKind = z.infer<typeof CompanionInstallKindSchema>;

/** One Companion (or Core) plugin card — the catalog entry joined with live daemon state and on-demand update status (v0.0.25, ADR 0012 §3–§4). */
export const CompanionPluginViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  tagline: z.string(),
  description: z.string(),
  canonicalSource: z.string(),
  sidebarLabel: z.string(),
  sidebarIcon: z.string(),
  capabilities: z.array(z.string()),
  /** Who may install this plugin — public open-source or private invite-only (v0.0.30, ADR 0012 §2). */
  access: z.enum(["public", "private"]),
  status: CompanionStatusSchema,
  enabled: z.boolean(),
  installKind: CompanionInstallKindSchema.nullable(),
  installedSource: z.string().nullable(),
  currentRevision: z.string().nullable(),
  /** Installed semantic version from package.json / npm metadata (v0.0.25, ADR 0012 §3) — null when uninstalled or unknown. */
  version: z.string().nullable(),
  /** Latest remote revision from the last on-demand update check (v0.0.25, ADR 0012 §4) — null when unchecked or local. */
  latestRevision: z.string().nullable(),
  /** How many commits behind the remote head the installed checkout is (v0.0.25) — null when unchecked or local. */
  commitsBehind: z.number().int().nullable(),
  /** Whether a remote update is available (`true`), up to date (`false`), or unchecked/local (`null`) (v0.0.25, ADR 0012 §4). */
  updateAvailable: z.boolean().nullable(),
  error: z.string().nullable(),
});
export type CompanionPluginView = z.infer<typeof CompanionPluginViewSchema>;

/**
 * The `Private vault` status half (v0.0.21, ADR 0014 §4) — the zod mirror of
 * the core's `VaultStatusView` (`plugin/server/core/vault.ts`): the
 * `configured`/`repo`/`branch`/`nodeId`/`hasPassphrase`/`cloneExists`/
 * `lastHydratedAt`/`lastHydrateMode`/`lastPushedAt`/`sharedSecrets`/
 * `hydratedApps`/`error` shape the Private Vault (GitHub) card renders. The
 * gather is a pure filesystem probe the snapshot handler owns; this file is
 * the wire shape alone.
 */
export const ImportMaterializationSchema = z.object({ status: z.enum(["pending", "applied", "refused"]), diagnostics: z.array(z.string()) });

export const ImportStatusSchema = z.object({ materialization: ImportMaterializationSchema.optional(), id: z.string(), target: z.string(), status: z.enum(["staged", "pending", "applied", "conflicted"]), added: z.number().optional(), duplicates: z.number().optional(), conflicts: z.array(z.object({ reason: z.string(), sourceId: z.string().optional(), eventId: z.string().optional() })).optional(), diagnostics: z.array(z.string()) });

export const VaultAppSummarySchema = z.object({
  appKey: z.string(),
  keystore: z.boolean(),
  signing: z.boolean(),
  googleServices: z.boolean(),
  googleServiceInfoPlist: z.boolean(),
  envLocal: z.boolean(),
  repoBasename: z.string().optional(),
  packageName: z.string().optional(),
  bundleId: z.string().optional(),
});
export type VaultAppSummaryView = z.infer<typeof VaultAppSummarySchema>;

export const VaultProjectInspectSchema = z.object({
  projectSlug: z.string(),
  projectRoot: z.string(),
  appKey: z.string(),
  keystorePath: z.string().nullable(),
  keystorePropertiesPath: z.string().nullable(),
  hasKeystorePassword: z.boolean(),
  googleServicesJsonPath: z.string().nullable(),
  googleServiceInfoPlistPath: z.string().nullable(),
  envLocalPath: z.string().nullable(),
  inVault: VaultAppSummarySchema,
  androidKeystoreState: z.enum(["vault", "local_only", "day0_auto"]),
});
export type VaultProjectInspectView = z.infer<typeof VaultProjectInspectSchema>;

export const VaultStatusViewSchema = z.object({
  historyImports: z.array(ImportStatusSchema).optional(),
  configured: z.boolean(),
  repo: z.string().nullable(),
  branch: z.string(),
  nodeId: z.string(),
  hasPassphrase: z.boolean(),
  cloneExists: z.boolean(),
  lastHydratedAt: z.string().nullable(),
  lastHydrateMode: z.enum(["direct", "sync"]).nullable(),
  lastPushedAt: z.string().nullable(),
  sharedSecrets: z.object({
    ascKey: z.boolean(),
    ascCredentials: z.boolean(),
    gplayServiceAccount: z.boolean(),
    eyeConfig: z.boolean(),
  }),
  hydratedApps: z.array(z.string()),
  apps: z.array(VaultAppSummarySchema).optional(),
  ghInstalled: z.boolean(),
  ghAuthenticated: z.boolean(),
  ghUser: z.string().nullable(),
  suggestedRepo: z.string().nullable(),
  error: z.string().nullable(),
});
export type VaultStatusView = z.infer<typeof VaultStatusViewSchema>;

/**
 * One aggregated usage row (v0.0.87, ADR 0043 §4) — the four disjoint
 * additive buckets plus turns/sessions/cost, the shape the Project Token &
 * Model Usage card, the per-task pills, and the CLI table all render.
 */
export const UsageBucketsSchema = z.object({
  turns: z.number().int(),
  sessionCount: z.number().int(),
  inputUncachedTokens: z.number().int(),
  cacheReadTokens: z.number().int(),
  cacheWriteTokens: z.number().int(),
  outputTokens: z.number().int(),
  reasoningTokens: z.number().int(),
  totalTokens: z.number().int(),
  /** Summed session cost — null when no session reported dollars (never a fabricated zero). */
  totalCostUsd: z.number().nullable(),
});
export type UsageBucketsView = z.infer<typeof UsageBucketsSchema>;

/** One `(provider, model)` row of the By Model / Provider breakdown. */
export const ModelUsageRowSchema = z.object({
  provider: z.string(),
  harness: z.string(),
  model: z.string(),
}).extend(UsageBucketsSchema.shape);
export type ModelUsageRowView = z.infer<typeof ModelUsageRowSchema>;

/** One seat row of the By Seat / Role breakdown. */
export const SeatUsageRowSchema = z.object({
  seat: z.enum(["supervisor", "lead", "agent", "watch"]),
  label: z.string(),
  models: z.array(ModelUsageRowSchema).optional(),
}).extend(UsageBucketsSchema.shape);
export type SeatUsageRowView = z.infer<typeof SeatUsageRowSchema>;

/** One task's aggregated usage across all its Attempts and Peer handoffs — `model` is the card badge. */
export const TaskUsageRowSchema = z.object({
  task: z.string(),
  model: z.string().nullable(),
}).extend(UsageBucketsSchema.shape);
export type TaskUsageRowView = z.infer<typeof TaskUsageRowSchema>;

/** The Project Usage half (v0.0.87, ADR 0043 §4) — the rollup fold of `<projectStateDir>/usage.json`. */
export const ProjectUsageViewSchema = z.object({
  updatedAt: z.string(),
  backfilledAt: z.string().nullable().optional(),
  totals: UsageBucketsSchema,
  byModel: z.array(ModelUsageRowSchema),
  bySeat: z.array(SeatUsageRowSchema),
  byTask: z.array(TaskUsageRowSchema),
});
export type ProjectUsageView = z.infer<typeof ProjectUsageViewSchema>;

/** The whole Factory surface snapshot — one RPC answer, one render. */
export const OpenDesignProjectLinkSchema = z.object({
  projectId: z.string(), projectName: z.string(), designSystemId: z.string().nullable().optional(), directionId: z.string().nullable().optional(),
  sourceUpdatedAt: z.number(), syncedAt: z.string(), digest: z.string(), screenCount: z.number(), files: z.array(z.string()),
});
/** Credential-free Helper MCP status displayed to the Owner and coordination seats. */
export const HelperMcpViewSchema = z.object({
  name: z.string(), transport: z.enum(["stdio", "http"]), enabled: z.boolean(),
  targetProviders: z.array(z.enum(["pi", "claude", "codex", "opencode"])),
  vaultSync: z.boolean(),
  sources: z.array(z.enum(["antigravity", "pi", "claude", "vault", "factory"])),
  status: z.enum(["connected", "auth_expired", "missing_env", "unreachable", "disabled"]),
  statusDetail: z.string().optional(), oauthExpiresAt: z.number().optional(),
  authMode: z.enum(["static_token", "factory_oauth", "host_readonly", "none"]).optional(),
  vaultWarning: z.string().optional(),
});

export type HelperMcpConfigUpdate = Partial<Pick<z.infer<typeof HelperMcpViewSchema>, "enabled" | "targetProviders" | "vaultSync">>;

export const ProjectHelperMcpOriginSchema = z.enum(["universal", "stack", "explicit", "repo"]);
export type ProjectHelperMcpOrigin = z.infer<typeof ProjectHelperMcpOriginSchema>;
export const ProjectHelperMcpTrustStateSchema = z.enum(["n/a", "trusted", "approval_required"]);
export type ProjectHelperMcpTrustState = z.infer<typeof ProjectHelperMcpTrustStateSchema>;
export const ProjectHelperMcpStatusSchema = z.enum([
  "connected",
  "auth_expired",
  "missing_env",
  "unreachable",
  "disabled",
  "approval_required",
]);
export type ProjectHelperMcpStatus = z.infer<typeof ProjectHelperMcpStatusSchema>;

export const OsSandboxStatusSchema = z.object({
  supported: z.boolean(),
  kind: z.enum(["sandbox-exec", "bwrap", "unshare", "none"]),
  detail: z.string().optional(),
});
export type OsSandboxStatus = z.infer<typeof OsSandboxStatusSchema>;

export const ProjectHelperMcpReadOnlyAccessSchema = z.enum(["full", "curated", "none"]);
export type ProjectHelperMcpReadOnlyAccess = z.infer<typeof ProjectHelperMcpReadOnlyAccessSchema>;

export const ProjectHelperMcpViewSchema = z.object({
  name: z.string(),
  transport: z.enum(["stdio", "http"]),
  origin: ProjectHelperMcpOriginSchema,
  enabled: z.boolean(),
  machineEnabled: z.boolean(),
  status: ProjectHelperMcpStatusSchema,
  statusDetail: z.string().optional(),
  authMode: z.enum(["static_token", "factory_oauth", "host_readonly", "none"]).optional(),
  trustState: ProjectHelperMcpTrustStateSchema,
  repoSha256: z.string().optional(),
  sourceFile: z.string().optional(),
  readOnlySafe: z.boolean(),
  readOnlyAccess: ProjectHelperMcpReadOnlyAccessSchema.optional(),
  transportMode: z.enum(["codemode", "passthrough"]).optional(),
});
export type ProjectHelperMcpView = z.infer<typeof ProjectHelperMcpViewSchema>;

export const RepoSkillSourceSchema = z.enum(["claude", "agents", "codex", "skills.json"]);
export type RepoSkillSource = z.infer<typeof RepoSkillSourceSchema>;
export const RepoSkillViewSchema = z.object({
  name: z.string(),
  source: RepoSkillSourceSchema,
  relativePath: z.string(),
});
export type RepoSkillView = z.infer<typeof RepoSkillViewSchema>;

export const InstalledSkillViewSchema = z.object({
  name: z.string(), pack: z.string(), packs: z.array(z.string()).optional(), source: z.string(), revision: z.string().nullable(),
  freshness: z.enum(['up_to_date', 'update_available', 'local']),
  harnesses: z.array(z.object({ name: z.string(), healthy: z.boolean(), available: z.boolean() })),
  roles: z.array(z.string()),
  origin: z.enum(["global", "repo"]).optional(),
  repoSource: RepoSkillSourceSchema.optional(),
  repoPath: z.string().optional(),
  repoRelativePath: z.string().optional(),
  overridesGlobal: z.boolean().optional(),
});
export const ProjectSkillPackViewSchema = z.object({
  id: z.string(), label: z.string(), enabled: z.boolean(), autoDetected: z.boolean(),
  kind: z.enum(['builtin', 'source', 'custom']).optional(), installedCount: z.number().optional(), skills: z.array(z.string()).optional(), description: z.string().optional(),
});
export const HostEcosystemItemViewSchema = z.object({
  id: z.string(), name: z.string(), ecosystem: z.string(), path: z.string().nullable(),
  skills: z.array(z.string()), status: z.enum(['linked', 'available']),
  kind: z.enum(['skill', 'pack', 'plugin']), mcpServers: z.array(z.string()),
});
export const SkillHubViewSchema = z.object({
  totalInstalled: z.number(), upToDateCount: z.number(), updateAvailableCount: z.number(),
  localCustomCount: z.number(), symlinkDriftCount: z.number(),
  installedSkills: z.array(InstalledSkillViewSchema),
  projectPacks: z.array(ProjectSkillPackViewSchema),
  skillPacksExplicit: z.boolean().optional(),
  hostCatalog: z.array(HostEcosystemItemViewSchema),
  roleMatrix: z.array(z.object({
    role: z.string(), skills: z.array(z.string()),
  })),
  repoSkills: z.array(RepoSkillViewSchema).optional(),
});
export type SkillHubView = z.infer<typeof SkillHubViewSchema>;

// ---- the Project panel view-model (v0.6.0, ADR 0056 §5) ---------------------------------------------

/**
 * The one primary action a Needs-you item carries (spec story 23) — a target the
 * client maps to a jump or a desktop act, never an Accept. The mutating kinds
 * (`install-prerequisites`, `start-supervisor`, `sync-open-design`) are desktop-only
 * on the client; mobile renders a hint to use Paseo Desktop in their place.
 */
export const SetupProposalActionViewSchema = z.object({
  label: z.string(),
  machineWide: z.boolean().optional(),
  scope: z.enum(["machine-wide", "project-scoped", "product-scoped"]).optional(),
  status: z.enum(["pending", "done", "failed", "skipped"]),
  visibility: z.enum(["PRIVATE"]).optional(),
  visibilityVerified: z.boolean().optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
});
export type SetupProposalActionView = z.infer<typeof SetupProposalActionViewSchema>;

export const SetupProposalPanelViewSchema = z.object({
  id: z.string(),
  actionsHash: z.string(),
  status: z.enum(["pending", "applying", "failed"]),
  reason: z.string(),
  actions: z.array(SetupProposalActionViewSchema),
  warnings: z.array(z.string()),
});
export type SetupProposalPanelView = z.infer<typeof SetupProposalPanelViewSchema>;

export const PanelNeedsYouActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("setup-proposal"), label: z.string() }),
  z.object({ kind: z.literal("handoff-supervisor"), label: z.string() }),
  z.object({ kind: z.literal("retry-integration"), label:z.string() }),
  z.object({ kind: z.literal("retry-handoff"), seat: z.string(), label: z.string() }),
  z.object({ kind: z.literal("open-agent"), agentId: z.string(), label: z.string() }),
  z.object({ kind: z.literal("open-release-lab"), label: z.string() }),
  z.object({ kind: z.literal("open-asset-studio"), label: z.string(), runId: z.string(), tab: z.enum(["brand", "screenshots"]).optional() }),
  z.object({ kind: z.literal("install-prerequisites"), label: z.string() }),
  /** No Supervisor or Lead lives to decide — the way forward is to start the Supervisor. */
  z.object({ kind: z.literal("start-supervisor"), label: z.string() }),
  /** A broken Open Design link is healed by syncing the design again. */
  z.object({ kind: z.literal("sync-open-design"), label: z.string() }),
  z.object({ kind: z.literal("open-design-studio"), label: z.string() }),
  /** Closed · Revivable seat with held reports can be reopened with one click. */
  z.object({ kind: z.literal("reopen-seat"), seat: z.enum(["supervisor", "lead"]), label: z.string() }),
]);
export type PanelNeedsYouAction = z.infer<typeof PanelNeedsYouActionSchema>;

/** The Owner-actionable item kinds, in the order the list shows them. */
export const PANEL_NEEDS_YOU_KINDS = ["setup-proposal", "merge-blocked", "needs-human", "store-release-hole", "attempt-ceiling", "seat-stuck", "no-supervisor", "supervisor-near-mark", "handoff-failed", "handoff-stuck", "prerequisites", "open-design-broken", "design-draft-review"] as const;

export const PanelNeedsYouItemSchema = z.object({
  key: z.string(),
  kind: z.enum(PANEL_NEEDS_YOU_KINDS),
  title: z.string(),
  /** A needs-human question, a gate note, a daemon error line — null when the title says it all. */
  detail: z.string().nullable(),
  /** Always one action — when no seat lives to resolve the item, it is Start Supervisor. */
  action: PanelNeedsYouActionSchema,
  secondaryAction: PanelNeedsYouActionSchema.optional(),
  setupProposal: SetupProposalPanelViewSchema.optional(),
});
export type PanelNeedsYouItem = z.infer<typeof PanelNeedsYouItemSchema>;

/** Colour is for exceptions: `normal` draws no pill, `waiting` is amber, `error` is red. */
export const PanelToneSchema = z.enum(["normal", "waiting", "error"]);
export type PanelTone = z.infer<typeof PanelToneSchema>;

export const PanelSeatRowSchema = z.object({
  ...SeatFields,
  role: z.enum(["supervisor", "lead"]),
  vacant: z.boolean(),
  agentId: z.string().nullable(),
  /** Plain-language status — working, idle, error, waiting for permission. */
  statusLabel: z.string(),
  tone: PanelToneSchema,
  model: z.string().nullable(),
  /** The vacancy sentence (or a daemon error line for a live seat); null otherwise. */
  hint: z.string().nullable(),
  /** The seat context-window reading against its model-dependent handoff mark. */
  context: SeatContextSchema.nullable(),
  /** Running background shells/monitors reported by the daemon (>=0.16.0); absent when vacant or unreported. */
  backgroundWorkCount: z.number().int().nonnegative().optional(),
  /** True when this closed seat has a persisted revivable handle (`Closed · Revivable`). */
  revivable: z.boolean().optional(),
  /** Prior archived agent id held by the revivable seat record, when known. */
  revivableAgentId: z.string().nullable().optional(),
  /** Codex account slot id when running on an isolated account pool slot. */
  accountSlot: z.string().nullable().optional(),
});
export type PanelSeatRow = z.infer<typeof PanelSeatRowSchema>;

/**
 * One Supervisor candidate chat (v0.6.1, ADR 0057 §5) — a live chat in the
 * Project's workspace the panel offers as "Use this chat as Supervisor"
 * (`factory.supervisor.adopt`) while the old Supervisor still lives. Rows
 * appear only then; with the seat vacant, the next candidate session binds
 * itself through the auto-bind door.
 */
export const PanelSupervisorCandidateRowSchema = z.object({
  allowedActions: z.array(SeatAllowedActionSchema),
  agentId: z.string(),
  title: z.string().nullable(),
  statusLabel: z.string(),
  tone: PanelToneSchema,
  model: z.string().nullable(),
});
export type PanelSupervisorCandidateRow = z.infer<typeof PanelSupervisorCandidateRowSchema>;

export const GateQueueAheadEntrySchema = z.object({
  id: z.string(),
  projectSlug: z.string(),
  projectName: z.string(),
  task: z.string(),
  attempt: z.number().int().min(1),
  status: z.enum(["queued", "running"]),
});
export type GateQueueAheadEntryView = z.infer<typeof GateQueueAheadEntrySchema>;

export const GateQueueEntryViewSchema = z.object({
  id: z.string(),
  projectSlug: z.string(),
  projectName: z.string(),
  projectRoot: z.string().nullable(),
  workspaceId: z.string().nullable(),
  task: z.string(),
  attempt: z.number().int().min(1),
  status: z.enum(["queued", "running"]),
  stage: z.string().optional(),
  queuedAt: z.string(),
  startedAt: z.string().nullable(),
  waitMs: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative().nullable(),
  timeoutMs: z.number().int().nonnegative(),
  position: z.number().int().min(1),
  aheadCount: z.number().int().nonnegative(),
  ahead: z.array(GateQueueAheadEntrySchema),
  logPath: z.string().nullable(),
  logExists: z.boolean(),
  mechanical: z.literal("lead_verify").optional(),
  agentId: z.string().nullable().optional(),
});
export type GateQueueEntryView = z.infer<typeof GateQueueEntryViewSchema>;

export const GateQueueViewSchema = z.object({
  paused: z.boolean(),
  pausedAt: z.string().nullable(),
  concurrency: z.number().int().min(1),
  running: z.array(GateQueueEntryViewSchema),
  queued: z.array(GateQueueEntryViewSchema),
});
export type GateQueueView = z.infer<typeof GateQueueViewSchema>;

/** Per-Project Gate queue status pill projected onto `PanelView` and `PanelPeerRow` (ADR 0068). */
export const PanelGateQueueEntrySchema = z.object({
  id: z.string(),
  task: z.string(),
  attempt: z.number().int().min(1),
  status: z.enum(["queued", "running"]),
  position: z.number().int().min(1),
  aheadCount: z.number().int().nonnegative(),
  aheadLabel: z.string().nullable(),
  ahead: z.array(GateQueueAheadEntrySchema).optional(),
  paused: z.boolean(),
  stage: z.string().optional(),
  queuedAt: z.string(),
  startedAt: z.string().nullable(),
  mechanical: z.literal("lead_verify").optional(),
});
export type PanelGateQueueEntry = z.infer<typeof PanelGateQueueEntrySchema>;

export const PanelPeerRowSchema = z.object({
  ...SeatFields,
  role: z.literal("peer"),
  context: SeatContextSchema,
  agentId: z.string(),
  task: z.string(),
  /** `Peer · T-08` — the name the Owner reads. */
  title: z.string(),
  disposition: z.enum(["engineer", "designer", "architect", "reviewer", "scout"]),
  statusLabel: z.string(),
  tone: PanelToneSchema,
  model: z.string().nullable(),
  /** Running background shells/monitors reported by the daemon (>=0.16.0); absent when unreported. */
  backgroundWorkCount: z.number().int().nonnegative().optional(),
  /** Live or queued Gate queue entry for this Peer's Task, when present. */
  gateQueue: PanelGateQueueEntrySchema.nullable().optional(),
  /** True when the Owner manually canceled/paused this Peer's turn (`Pause (user)`). */
  pausedByOwner: z.boolean().optional(),
  /** ISO timestamp when Owner paused this Peer, when paused. */
  pausedAt: z.string().nullable().optional(),
  /** Whether the Owner can resume this paused Peer directly from the panel. */
  canResume: z.boolean().optional(),
  /** Whether the Owner can hand this Peer's worktree + state back to the Lead. */
  canHandBackToLead: z.boolean().optional(),
  /** True when this Peer was archived outside the plugin and holds a revivable handle (`Closed · Revivable`). */
  revivable: z.boolean().optional(),
  /** Whether the Owner can reopen this revivable Peer directly from the panel. */
  canReopen: z.boolean().optional(),
  /** True iff the Peer was mid-turn (`running`/`initializing`) when archived outside the plugin. */
  wasRunningAtArchive: z.boolean().optional(),
  /** Codex account slot id when running on an isolated account pool slot. */
  accountSlot: z.string().nullable().optional(),
});
export type PanelPeerRow = z.infer<typeof PanelPeerRowSchema>;

export const BrandStyleArchetypeSchema = z.enum([
  "playful-gamified",
  "enterprise-precision",
  "expressive-creative",
  "tactile-utility",
  "editorial-calm",
  "bold-social",
  "minimal-modern",
  "custom",
]);
export type BrandStyleArchetypeView = z.infer<typeof BrandStyleArchetypeSchema>;

export const PanelOpenDesignSchema = z.object({
  state: z.enum(["unlinked", "linked", "broken"]),
  projectName: z.string().nullable(),
  syncedAt: z.string().nullable(),
  /** Why a link is broken. */
  detail: z.string().nullable(),
  source: z.enum(["none", "factory-native", "open-design-link"]).optional(),
  status: z.enum(["not-set", "draft", "approved"]).optional(),
  archetype: BrandStyleArchetypeSchema.nullable().optional(),
  archetypeLocked: z.boolean().optional(),
  screenCount: z.number().optional(),
  changedCount: z.number().optional(),
  pinCount: z.number().optional(),
});
export type PanelOpenDesign = z.infer<typeof PanelOpenDesignSchema>;

/** What the onboarding wizard needs to know about a folder that is not yet a Project. */
export const PanelOnboardingSchema = z.object({
  folder: z.string().nullable(),
  gitRepo: z.boolean(),
  hasCommits: z.boolean(),
  existingLead: z.boolean(),
});
export type PanelOnboarding = z.infer<typeof PanelOnboardingSchema>;

/** Cumulative Meter usage for the scoped Project; the panel deliberately omits cost. */
const PanelUsageMetricsSchema = z.object({
  newTokens: z.number(),
  inputUncachedTokens: z.number(),
  cachedTokens: z.number(),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  sessionCount: z.number(),
});
const PanelUsageBreakdownSchema = PanelUsageMetricsSchema.extend({
  sharePercent: z.number(),
  cacheHitPercent: z.number().nullable().optional(),
});
export const PanelUsageModelRowSchema = PanelUsageBreakdownSchema.extend({
  provider: z.string(),
  model: z.string(),
});
export type PanelUsageModelRow = z.infer<typeof PanelUsageModelRowSchema>;
export const PanelUsageSeatRowSchema = PanelUsageBreakdownSchema.extend({
  seat: z.string(),
  label: z.string(),
  models: z.array(PanelUsageModelRowSchema).optional(),
});
export type PanelUsageSeatRow = z.infer<typeof PanelUsageSeatRowSchema>;
export const PanelUsageWindowSchema = PanelUsageMetricsSchema.extend({
  state: z.enum(["recorded", "empty"]),
  cacheHitPercent: z.number().nullable(),
  seats: z.array(PanelUsageSeatRowSchema),
  models: z.array(PanelUsageModelRowSchema),
});
export type PanelUsageWindow = z.infer<typeof PanelUsageWindowSchema>;
export const PanelUsageSchema = PanelUsageWindowSchema.extend({
  windows: z.object({
    all: PanelUsageWindowSchema,
    "7d": PanelUsageWindowSchema,
    "24h": PanelUsageWindowSchema,
  }).optional(),
});
export type PanelUsage = z.infer<typeof PanelUsageSchema>;

export const StoreReleaseHoleSummarySchema = z.object({
  runId: z.string(),
  kind: z.string(),
  phase: z.string(),
  pausedAt: z.string(),
  defaultResolution: z.unknown().optional(),
  resolutionSpec: z.unknown().optional(),
  executionTarget: z.enum(["local", "github-actions"]).optional(),
  rawShots: z.array(z.string()).optional(),
  candidatesFound: z.number().int().nonnegative().optional(),
  locales: z.array(z.string()).optional(),
  studioUrl: z.string().optional(),
  studioCommandHint: z.string().optional(),
  openStudio: z.boolean().optional(),
  recommendedTab: z.enum(["brand", "screenshots"]).optional(),
  note: z.string().optional(),
});
export type StoreReleaseHoleSummary = z.infer<typeof StoreReleaseHoleSummarySchema>;

export const StoreReleaseFailureSummarySchema = z.object({
  failureClass: z.enum(["app-repo", "tool-bug", "account-policy"]),
  platform: z.enum(["android", "ios"]).optional(),
  phase: z.string().optional(),
  code: z.string(),
  message: z.string(),
  upstreamIssuePath: z.string().optional(),
});
export type StoreReleaseFailureSummary = z.infer<typeof StoreReleaseFailureSummarySchema>;

export const StoreReleasePhaseRemoteSchema = z.object({
  status: z.string(),
  ghRunId: z.string().optional(),
  ghRunUrl: z.string().optional(),
  fromPhase: z.string().optional(),
  toPhase: z.string().optional(),
  conclusion: z.string().nullable().optional(),
  dispatchedAt: z.string().optional(),
});
export type StoreReleasePhaseRemote = z.infer<typeof StoreReleasePhaseRemoteSchema>;

export const StoreReleasePhaseSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  state: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  remoteDispatch: StoreReleasePhaseRemoteSchema.nullable().optional(),
});
export type StoreReleasePhaseSummary = z.infer<typeof StoreReleasePhaseSummarySchema>;

export const StoreReleaseRunSummarySchema = z.object({
  id: z.string(),
  playbook: z.string(),
  status: z.string(),
  platforms: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
  error: z.string().nullable(),
  failure: StoreReleaseFailureSummarySchema.nullable(),
  executionTarget: z.enum(["local", "github-actions"]).optional(),
  versionName: z.string().optional(),
  buildNumber: z.number().int().optional(),
  versionCode: z.number().int().optional(),
  phases: z.array(StoreReleasePhaseSummarySchema).optional(),
  stale: z.boolean().optional(),
});
export type StoreReleaseRunSummary = z.infer<typeof StoreReleaseRunSummarySchema>;

export const ProjectActivityKindSchema = z.enum(["store-release", "release", "wave", "directive", "idle"]);
export type ProjectActivityKind = z.infer<typeof ProjectActivityKindSchema>;

export const ProjectActivityViewSchema = z.object({
  kind: ProjectActivityKindSchema,
  headline: z.string(),
  detail: z.string().nullable(),
  tone: PanelToneSchema,
  sinceAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  badgeLabel: z.string().nullable().optional(),
  storeReleaseRun: StoreReleaseRunSummarySchema.nullable().optional(),
  storeReleaseHole: StoreReleaseHoleSummarySchema.nullable().optional(),
});
export type ProjectActivityView = z.infer<typeof ProjectActivityViewSchema>;

export const DocsAlignmentStatusSchema = z.enum([
  "not-aligned",
  "bootstrap",
  "aligned",
  "drifted",
  "running",
  "failed",
]);
export type DocsAlignmentStatusView = z.infer<typeof DocsAlignmentStatusSchema>;

export const DocsAlignmentViewSchema = z.object({
  status: DocsAlignmentStatusSchema,
  mode: z.enum(["bootstrap", "aligned"]).nullable(),
  alignedAt: z.string().nullable(),
  commitSha: z.string().nullable(),
  docsDigest: z.string().nullable(),
  driftReasons: z.array(z.string()),
  warnings: z.array(z.string()),
  notes: z.string().nullable(),
  error: z.string().nullable(),
  bootstrapHint: z.string().nullable(),
  summary: z.string(),
});
export type DocsAlignmentView = z.infer<typeof DocsAlignmentViewSchema>;

/** The workspace panel's whole world: header, Needs you, Seats, Open Design — or the not-a-Project readiness. */
export const PanelViewSchema = z.object({
  usage: PanelUsageSchema.nullable().optional(),
  /** Includes failures whose outgoing agent is gone; seat is the stable recovery key. */
  handoffs: z.array(HandoffProgressSchema.extend({ allowedActions: z.array(SeatAllowedActionSchema) })),
  profile: PanelProfileSchema,
  defaultWorker: z.object({ role: z.literal("worker"), title: z.literal("Default worker"), lane: ScopedLaneRefSchema }).nullable(),
  isProject: z.boolean(),
  name: z.string().nullable(),
  summary: z.string(),
  needsYou: z.array(PanelNeedsYouItemSchema),
  seats: z.object({
    supervisor: PanelSeatRowSchema,
    lead: PanelSeatRowSchema,
    peers: z.array(PanelPeerRowSchema),
    /** The Project's Supervisor candidate chats — non-empty only while a live Supervisor holds the seat (v0.6.1, ADR 0057 §5). */
    supervisorCandidates: z.array(PanelSupervisorCandidateRowSchema),
  }).nullable(),
  openDesign: PanelOpenDesignSchema.nullable(),
  onboarding: PanelOnboardingSchema.nullable(),
  /** Active or queued Gate queue entries belonging to this Project (ADR 0068). */
  gateQueue: z.array(PanelGateQueueEntrySchema).optional(),
  /** Single-focus Project activity projection (ADR 0079). */
  activity: ProjectActivityViewSchema.nullable().optional(),
  /** Multi-repo Product membership context when this Project belongs to a Product (ADR 0085). */
  product: z.lazy(() => ProductPanelContextSchema).nullable().optional(),
  /** Project Docs Alignment & Repo Manifest status (ADR 0100). */
  docsAlignment: DocsAlignmentViewSchema.nullable().optional(),
  /** Per-Project Quota Fallback routing config & live step health. */
  quotaFallback: ProjectQuotaFallbackViewSchema.optional(),
  dispositionLanes: DispositionLanesSchema.optional(),
  dispositionFallbackToWorker: z.boolean().optional(),
});
export type PanelView = z.infer<typeof PanelViewSchema>;

// ---- the seat directory (v0.6.1 W4 spike, ADR 0057 §8/§11) ---------------------------------------

/**
 * One live seat in the all-Projects directory (`factory.seats.directory`) —
 * the read-only composer pill's whole world: which Project, which Paseo
 * workspace, which agent, which role, on which lane, how close to the
 * handoff mark, real progress, permitted actions and bounded quick-switch choices.
 */
export const SeatDirectoryEntrySchema = z.object({
  ...SeatFields,
  context: SeatContextSchema,
  task: z.string().nullable(),
  quickSwitchModels: z.array(LaneRefSchema).max(6),
  /** The owning Project's canonical slug. */
  slug: z.string(),
  /** The Paseo workspace the seat's session lives in — null when the daemon reports none (no pill anchors). */
  workspaceId: z.string().nullable(),
  agentId: z.string(),
  role: z.enum(["supervisor", "lead", "peer"]),
  provider: z.string(),
  model: z.string().nullable(),
  thinking: z.string().nullable(),
  /** The daemon's live context-window reading — null when it reports none, never a fabricated zero. */
  contextUsedTokens: z.number().nullable(),
  /** The role cap clipped to the model context window. */
  markTokens: z.number().int(),
  /** Compatibility status summary of handoff.state, or null. */
  handoffState: z.string().nullable(),
  /** Running background shells/monitors reported by the daemon (>=0.16.0); absent when unreported. */
  backgroundWorkCount: z.number().int().nonnegative().optional(),
});
export type SeatDirectoryEntry = z.infer<typeof SeatDirectoryEntrySchema>;

/**
 * One Project row of the directory — the header button's whole world: the
 * Project's root workspace (where the button lands) and the Needs-you count
 * its label carries, folded by the same panel projection the workspace panel
 * renders.
 */
export const ProjectDirectoryEntrySchema = z.object({
  slug: z.string(),
  /** Owning Project root; every composer pill write explicitly uses this scope. */
  root: z.string(),
  /** The Project's root workspace id — the registration's, else the live Supervisor's or Lead's; null when none is known. */
  workspaceId: z.string().nullable(),
  /** How many Needs-you items the Project's panel view carries. */
  needsYouCount: z.number().int(),
  /** True when any Project seat or open Peer has an in-flight or scheduled handoff. */
  handoffActive: z.boolean().optional(),
  /** Number of non-vacant Project seats or open Peers currently working or starting. */
  activeWorkCount: z.number().int().nonnegative().optional(),
  /** Total leftover background shells/monitors reported across live Project seats and open Peers. */
  backgroundWorkCount: z.number().int().nonnegative().optional(),
  /** Highest-priority Gate queue status for this Project (`running` > `queued`). */
  gateQueueStatus: z.enum(["running", "queued"]).nullable().optional(),
  /** 1-based queue position of the Project's head Gate queue item when active or queued. */
  gateQueuePosition: z.number().int().min(1).nullable().optional(),
  /** True while the machine-wide Gate queue is paused. */
  gateQueuePaused: z.boolean().optional(),
  /** Active Store release state for this Project when running or paused at a Hole (ADR 0079). */
  storeReleaseStatus: z.enum(["running", "paused-hole"]).nullable().optional(),
  /** Compact ambient badge label for active Store release (e.g. `Releasing · Ph 3–6`). */
  storeReleaseBadge: z.string().nullable().optional(),
});
export type ProjectDirectoryEntry = z.infer<typeof ProjectDirectoryEntrySchema>;

export const OverviewProjectSeatSummarySchema = z.object({
  statusLabel: z.string(),
  tone: PanelToneSchema,
  vacant: z.boolean(),
  agentId: z.string().nullable(),
  revivable: z.boolean().optional(),
});
export type OverviewProjectSeatSummary = z.infer<typeof OverviewProjectSeatSummarySchema>;

export const OverviewProjectPeerSummarySchema = z.object({
  agentId: z.string(),
  task: z.string(),
  disposition: z.enum(["engineer", "designer", "architect", "reviewer", "scout"]),
  statusLabel: z.string(),
  tone: PanelToneSchema,
  revivable: z.boolean().optional(),
});
export type OverviewProjectPeerSummary = z.infer<typeof OverviewProjectPeerSummarySchema>;

export const OverviewLatestGateSchema = z.object({
  state: z.enum(["running", "queued", "green", "red"]),
  verdict: z.enum(["green", "red"]).nullable(),
  task: z.string(),
  attempt: z.number().int().min(1),
  ts: z.string(),
  note: z.string().nullable(),
});
export type OverviewLatestGate = z.infer<typeof OverviewLatestGateSchema>;

export const OverviewProjectEntrySchema = z.object({
  slug: z.string(),
  name: z.string(),
  root: z.string(),
  workspaceId: z.string().nullable(),
  needsYouCount: z.number().int().nonnegative(),
  handoffActive: z.boolean(),
  supervisor: OverviewProjectSeatSummarySchema,
  lead: OverviewProjectSeatSummarySchema,
  peers: z.array(OverviewProjectPeerSummarySchema),
  latestGate: OverviewLatestGateSchema.nullable(),
  gateQueueStatus: z.enum(["running", "queued"]).nullable(),
  gateQueuePosition: z.number().int().min(1).nullable(),
  ledgerError: z.string().nullable().optional(),
  activity: ProjectActivityViewSchema.nullable().optional(),
  productSlug: z.string().nullable().optional(),
  productName: z.string().nullable().optional(),
  productRole: z.string().nullable().optional(),
  isProductPrimary: z.boolean().optional(),
});
export type OverviewProjectEntry = z.infer<typeof OverviewProjectEntrySchema>;

export const ProductMemberSummarySchema = z.object({
  slug: z.string(),
  name: z.string(),
  root: z.string(),
  workspaceId: z.string().nullable(),
  role: z.string().nullable(),
  dependsOn: z.array(z.string()),
  contractPaths: z.array(z.string()),
  contractPolicy: z.literal("read-only"),
  isPrimary: z.boolean(),
  lead: OverviewProjectSeatSummarySchema.optional(),
  peerCount: z.number().int().nonnegative().optional(),
});
export type ProductMemberSummary = z.infer<typeof ProductMemberSummarySchema>;

export const ProductSummaryViewSchema = z.object({
  slug: z.string(),
  name: z.string(),
  primaryProject: z.string(),
  topologyRevision: z.number().int().min(1),
  supervisor: OverviewProjectSeatSummarySchema,
  supervisorWorkspaceId: z.string().nullable(),
  members: z.array(ProductMemberSummarySchema),
});
export type ProductSummaryView = z.infer<typeof ProductSummaryViewSchema>;

export const ProductPanelMemberSchema = z.object({
  slug: z.string(),
  name: z.string(),
  role: z.string().nullable(),
  dependsOn: z.array(z.string()),
  isPrimary: z.boolean(),
  contractPaths: z.array(z.string()),
  contractPolicy: z.literal("read-only"),
});
export type ProductPanelMember = z.infer<typeof ProductPanelMemberSchema>;

export const ProductPanelContextSchema = z.object({
  slug: z.string(),
  name: z.string(),
  primaryProject: z.string(),
  isPrimary: z.boolean(),
  role: z.string().nullable(),
  dependsOn: z.array(z.string()),
  topologyRevision: z.number().int().min(1),
  members: z.array(ProductPanelMemberSchema),
});
export type ProductPanelContext = z.infer<typeof ProductPanelContextSchema>;

export const OverviewStoreReleaseEntrySchema = z.object({
  projectSlug: z.string(),
  projectName: z.string(),
  projectRoot: z.string(),
  workspaceId: z.string().nullable(),
  run: StoreReleaseRunSummarySchema,
  activeHole: StoreReleaseHoleSummarySchema.nullable(),
});
export type OverviewStoreReleaseEntry = z.infer<typeof OverviewStoreReleaseEntrySchema>;

export const FactoryOverviewViewSchema = z.object({
  generatedAt: z.string(),
  daemonError: z.string().nullable(),
  gateQueue: GateQueueViewSchema,
  activeStoreReleases: z.array(OverviewStoreReleaseEntrySchema).optional(),
  projects: z.array(OverviewProjectEntrySchema),
  products: z.array(ProductSummaryViewSchema).optional(),
});
export type FactoryOverviewView = z.infer<typeof FactoryOverviewViewSchema>;

export const FactoryViewSchema = z.object({
  /** The Project panel's view-model, projected server-side — the client only renders it (v0.6.0, ADR 0056). */
  panel: PanelViewSchema,
  skillHub: SkillHubViewSchema.optional(),
  version: z.literal(FACTORY_VIEW_VERSION),
  stateDir: z.string(),
  generatedAt: z.string(),
  lanes: LanesSchema,
  /**
   * The machine-only Lane table (v0.0.38, ADR 0026 §3) — what
   * `Reset to Machine Default` re-inherits and the client's reset gate plans
   * live-seat transitions against (`planLiveSeatTransitions(view.lanes,
   * view.machineLanes, …)`). Additive field on a v3 view: an older client
   * ignores the extra JSON key, so the version stays (the vault field's own
   * precedent). Equals `lanes` on the unscoped machine view.
   */
  /** The machine-only Lane table (v0.0.38, ADR 0026 §3) ... */
  machineLanes: LanesSchema,
  /** Effective optional per-disposition worker lane overrides (Item #5A). */
  dispositionLanes: DispositionLanesSchema.optional(),
  /** Machine-only optional per-disposition worker lane overrides (Item #5A). */
  machineDispositionLanes: DispositionLanesSchema.optional(),
  /** Whether a cooldown/429 on an overridden disposition lane borrows Default worker (default true). */
  dispositionFallbackToWorker: z.boolean().optional(),
  /** Machine-only 429 fallback toggle for disposition overrides (default true). */
  machineDispositionFallbackToWorker: z.boolean().optional(),
  kpis: KpisSchema,
  agents: z.array(AgentViewSchema),
  providers: z.array(ProviderViewSchema),
  /** True while the first provider listing is still in flight and no cached list exists — `providers: []` then means "not loaded yet", not "none". Omitted otherwise. */
  providersLoading: z.boolean().optional(),
  supervisor: AgentViewSchema.nullable(),
  /** The Project's standing Lead agent (v0.0.14, ADR 0010 §2) — null when the seat is vacant. */
  lead: AgentViewSchema.nullable(),
  /** The daemon half's health: null when every daemon read answered. */
  daemonError: z.string().nullable(),
  /** The snapshot's active Project scope — null on the unscoped global view (v0.0.14). */
  project: ProjectViewSchema.nullable(),
  /** The Core plugin (`paseo-factory`) joined with the daemon's plugin list and update check cache (v0.0.25, ADR 0012 §2). */
  corePlugin: CompanionPluginViewSchema,
  /** The companion catalog joined with the daemon's plugin list (v0.0.17, ADR 0012 §2). */
  companions: z.array(CompanionPluginViewSchema),
  /** Host-level companion tools & skill packs (`factory-skills-pack`) inspected per snapshot (ADR 0036 §5). */
  companionTools: z.array(CompanionPluginViewSchema).optional(),
  /** Machine-wide Codex account pool slots for quota fallback routing. */
  codexAccounts: z.array(CodexAccountViewSchema).optional(),
  agentSwitch: AgentSwitchViewSchema.optional(),
  helperMcps: z.array(HelperMcpViewSchema).optional(),
  projectHelperMcps: z.array(ProjectHelperMcpViewSchema).optional(),
  projectHelperMcpsExplicit: z.boolean().optional(),
  osSandbox: OsSandboxStatusSchema.optional(),
  repoSkills: z.array(RepoSkillViewSchema).optional(),
  /** ISO timestamp of the last on-demand plugin update check for this daemon home — null when not yet checked (v0.0.25, ADR 0012 §4). */
  pluginsCheckedAt: z.string().nullable(),
  /**
   * The `Private vault` status half (v0.0.21, ADR 0014 §4) — the card's whole
   * world, gathered per snapshot. An additive field on a v3 view: an older
   * client ignores the extra JSON key, so the version stays (the companions
   * field's own precedent).
   */
  vault: VaultStatusViewSchema,
  /**
   * The Owner-authored `Lane profile` library (v0.0.38, ADR 0026 §2/§5) —
   * every profile in `<stateDir>/profiles.json`, name-then-id order. Additive
   * fields on a v3 view: an older client ignores the extra JSON keys, so the
   * version stays (the companions/vault field's own precedent).
   */
  profiles: z.array(LaneProfileViewSchema),
  /**
   * The scope's active `Lane profile` — the recorded `activeProfileByScope`
   * entry when the profile still lives, else a profile whose 6 lanes match
   * `lanes` — null when neither names one.
   */
  activeProfileId: z.string().nullable(),
  /** True when the recorded active profile's lanes differ from `lanes` — the "Modified from <Profile>" state. */
  activeProfileModified: z.boolean(),
  /** True when the scoped Project's own `<projectStateDir>/lanes.json` names at least one lane (v0.0.38, ADR 0026 §2). */
  hasProjectLaneOverride: z.boolean(),
  /**
   * The Project Token Usage half (v0.0.87, ADR 0043 §4) — the scoped
   * Project's rollup fold, null on the unscoped global view or when no
   * session was recorded. Additive optional field on a v3 view: an older
   * client ignores the extra JSON key, so the version stays (the vault
   * field's own precedent).
   */
  projectUsage: ProjectUsageViewSchema.nullable().optional(),
  /** Daemon-wide GateQueue max concurrent Gate executions (ADR 0068, default 1). */
  gateQueueConcurrency: z.number().int().min(1).optional(),
  /** Registered Multi-Repo Products on this daemon (ADR 0085). */
  products: z.array(ProductSummaryViewSchema).optional(),
  /** Owning Product for the currently scoped Project, when any (ADR 0085). */
  activeProduct: ProductSummaryViewSchema.nullable().optional(),
});
export type FactoryView = z.infer<typeof FactoryViewSchema>;

export const ReleaseModeSchema = z.enum(["off", "on-request", "auto"]);
export type ReleaseMode = z.infer<typeof ReleaseModeSchema>;

export const ReleaseOriginSchema = z.object({
  remoteUrl: z.string(),
  slug: z.string().nullable(),
  visibility: z.enum(["private", "public"]).nullable(),
  defaultBranch: z.string().nullable(),
});
export type ReleaseOriginView = z.infer<typeof ReleaseOriginSchema>;

export const LastReleaseSchema = z.object({
  version: z.string(),
  tag: z.string(),
  commit: z.string(),
  branch: z.string(),
  url: z.string().nullable(),
  mode: ReleaseModeSchema,
  ts: z.string(),
});
export type LastReleaseView = z.infer<typeof LastReleaseSchema>;

export const ReleaseSettingsViewSchema = z.object({
  project: z.string(),
  projectRoot: z.string(),
  mode: ReleaseModeSchema,
  branch: z.string().nullable(),
  resolvedBranch: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  branchCandidates: z.array(z.string()),
  updatedAt: z.string().nullable(),
  pendingRequest: z.object({
    version: z.string().optional(),
    requestedAt: z.string(),
  }).nullable(),
  origin: ReleaseOriginSchema.nullable(),
  gh: z.object({
    installed: z.boolean(),
    authenticated: z.boolean(),
    user: z.string().nullable(),
  }),
  lastRelease: LastReleaseSchema.nullable(),
});
export type ReleaseSettingsView = z.infer<typeof ReleaseSettingsViewSchema>;

export const GitHubPublishPreflightViewSchema = z.object({
  project: z.string(),
  projectRoot: z.string(),
  originPresent: z.boolean(),
  gh: z.object({
    installed: z.boolean(),
    authenticated: z.boolean(),
    user: z.string().nullable(),
  }),
  owners: z.array(z.string()),
  defaultOwner: z.string().nullable(),
  defaultName: z.string(),
  sensitiveFiles: z.array(z.string()),
  hasUncommittedChanges: z.boolean(),
  commitHistoryNotScannedNote: z.string(),
});
export type GitHubPublishPreflightView = z.infer<typeof GitHubPublishPreflightViewSchema>;

export const StoreReleaseModeSchema = z.enum(["off", "on-request", "auto-staging"]);
export type StoreReleaseMode = z.infer<typeof StoreReleaseModeSchema>;

export const StoreExecutionTargetSchema = z.enum(["local", "github-actions"]);
export type StoreExecutionTarget = z.infer<typeof StoreExecutionTargetSchema>;

export const StoreReleasePlatformSchema = z.enum(["android", "ios", "expo"]);
export type StoreReleasePlatform = z.infer<typeof StoreReleasePlatformSchema>;

export const StoreAssetsStatusSchema = z.enum(["not-set", "draft", "approved"]);
export type StoreAssetsStatus = z.infer<typeof StoreAssetsStatusSchema>;

export const StoreReleaseVaultReadinessSchema = z.object({
  ascKey: z.boolean(),
  appleTeamId: z.boolean(),
  gplayJson: z.boolean(),
  androidKeystore: z.enum(["vault", "local_only", "day0_auto"]).optional(),
  appKey: z.string().optional(),
});
export type StoreReleaseVaultReadiness = z.infer<typeof StoreReleaseVaultReadinessSchema>;

export const StoreReleaseRunnerStatusSchema = z.object({
  installed: z.boolean(),
  enabled: z.boolean(),
  status: CompanionStatusSchema,
  path: z.string().nullable(),
  binPath: z.string().nullable(),
});
export type StoreReleaseRunnerStatus = z.infer<typeof StoreReleaseRunnerStatusSchema>;

export const StoreReleaseViewSchema = z.object({
  project: z.string(),
  projectRoot: z.string(),
  mode: StoreReleaseModeSchema,
  executionTarget: StoreExecutionTargetSchema.optional(),
  remoteDispatchRepo: z.string().nullable().optional(),
  updatedAt: z.string().nullable(),
  pendingRequest: z.object({
    target: z.enum(["assets", "staging", "production"]),
    platforms: z.array(z.enum(["android", "ios"])).optional(),
    executionTarget: StoreExecutionTargetSchema.optional(),
    resumeRunId: z.string().optional(),
    requestedAt: z.string(),
  }).nullable(),
  vault: StoreReleaseVaultReadinessSchema,
  platforms: z.array(StoreReleasePlatformSchema),
  isMobile: z.boolean(),
  assetsStatus: StoreAssetsStatusSchema.optional(),
  runner: StoreReleaseRunnerStatusSchema,
  lastRun: StoreReleaseRunSummarySchema.nullable(),
  activeHole: StoreReleaseHoleSummarySchema.nullable(),
});
export type StoreReleaseView = z.infer<typeof StoreReleaseViewSchema>;
